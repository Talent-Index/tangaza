"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useProfiles } from "thirdweb/react";
import { ORG_ID } from "./chain";
import { client, isConfigured } from "./client";
import { advocateName } from "./format";
import { credentialNameFromProfiles } from "./identity";
import {
  loadAdvocateHistory,
  loadOrgLedger,
  type AdvocateHistoryEntry,
  type OrgLedger,
} from "./events";
import { useChainTick } from "./live";
import type { SigningAccount } from "./org-action";
import { OUTREACH_ACTIONS, signOutreachAction, type OutreachAuth } from "./outreach-action";
import {
  getAdvocate,
  getCredits,
  getOrg,
  getOutstandingKES,
  getContractOwner,
  getMyCommunities,
  resolveOrgAccess,
  type AdvocateState,
  type Community,
  type CreditState,
  type OrgAccess,
  type OrgState,
} from "./reads";
import type {
  CampaignFunnel,
  EngagementType,
  GoalType,
  PendingActivity,
  PendingStatus,
} from "./types";

/**
 * Small async-state helper so every panel gets identical loading/error/refresh.
 *
 * `pollMs` is what makes the demo feel live: the org approves on their laptop and the
 * advocate's progress ring ticks up on their phone a few seconds later, with nobody
 * touching reload. Polling pauses while the tab is hidden so a projector left on the
 * overview page doesn't hammer the RPC all afternoon.
 *
 * Previous data is held across a refetch (only `loading` flips), so panels never flash
 * a skeleton or jump the layout mid-demo.
 *
 * On top of the poll, every hook listens to the shared chain watcher: the moment the
 * contract emits any event — a submission, an approval, a claim — `useChainTick`
 * bumps and the data refetches immediately. Polling is the fallback; events are why
 * the org dashboard updates without anyone reloading it.
 */
function useAsync<T>(
  load: () => Promise<T>,
  deps: unknown[],
  enabled = true,
  pollMs = 0,
  /**
   * Data the server already loaded for this render. It is what the first paint shows
   * (so the HTML a crawler gets has the content), and the usual fetch then refreshes
   * it in place without a spinner.
   */
  initial: T | null = null
) {
  const [data, setData] = useState<T | null>(initial);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(enabled && initial === null);
  const [nonce, setNonce] = useState(0);
  const chainTick = useChainTick();

  const refresh = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    if (!enabled || pollMs <= 0) return;

    const tick = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      setNonce((n) => n + 1);
    };

    const id = setInterval(tick, pollMs);
    // Catch up immediately when the tab comes back rather than waiting a full period.
    document.addEventListener("visibilitychange", tick);

    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [enabled, pollMs]);

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    // `loading` means "no data yet". Every poll tick and chain tick re-runs this
    // effect, and flipping `loading` on each one made every list on the page collapse
    // into a spinner every few seconds. Now: spinner only until the first result
    // (including the common case where `enabled` turns on once the address arrives);
    // every refetch after that updates in place, silently.
    setLoading(data === null);

    load()
      .then((result) => {
        if (cancelled) return;
        setData(result);
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce, chainTick, enabled]);

  return { data, error, loading, refresh };
}

// Fuji produces a block roughly every 2s. These periods keep the demo feeling live
// without turning the dashboard into an RPC stress test.
const POLL_FAST = 20_000; // advocate-facing on-chain state. Instant updates come from the chain tick; this is only the safety net, and 6s was rate-limiting the public RPC
const POLL_ORG = 10_000; // org totals
const POLL_LEDGER = 20_000; // full event replay — the expensive one
const POLL_QUEUE = 5_000; // local JSON, essentially free

export interface ApplicationSummary {
  id: string;
  name: string;
  emissionCapKes: number;
  approverAddress: string;
  pledge: string;
  status: "draft" | "signed" | "registered" | "rejected";
  orgId?: string;
  registeredTx?: string;
  signedAt?: string;
  locationType?: "online" | "physical" | "both";
  address?: string;
  socialX?: string;
  socialTiktok?: string;
  socialInstagram?: string;
}

/** What a business told us at registration that's safe to show: where and how to find it. */
export interface BusinessDetails {
  locationType?: "online" | "physical" | "both";
  address?: string;
  socialX?: string;
  socialTiktok?: string;
  socialInstagram?: string;
}

export function useBusinessDetails(orgId: bigint = ORG_ID) {
  return useAsync<BusinessDetails>(
    async () => {
      const res = await fetch(`/api/org?orgId=${orgId}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`Could not load business details (${res.status})`);
      return ((await res.json()) as { contact?: BusinessDetails }).contact ?? {};
    },
    [String(orgId)],
    true
  );
}

/**
 * How long a signed owner credential is re-used before this hook signs again.
 *
 * The server throws out anything older than SIGNATURE_WINDOW_MS (5 minutes,
 * lib/verify.ts), so the credential has to be refreshed; three minutes leaves two
 * spare for a slow request and the drift of a laptop clock, and still means an
 * external owner wallet is asked to sign roughly once while the operator reads the
 * queue rather than on every poll tick.
 */
const OWNER_CREDENTIAL_REUSE_MS = 3 * 60 * 1000;

/**
 * The platform's queue of business applications, signed for by the owner's wallet.
 *
 * The unscoped GET is behind `requireOwner` (app/api/applications/route.ts) because it
 * answers with every applicant's email, street address, budget and pledge. This hook is
 * the only caller of that form, so without a credential /admin shows "Could not load
 * applications (401)" where the queue used to be — which is why `account` is the signer
 * itself and not merely an address: signing is the whole point.
 *
 * `enabled` is false until an account exists, so a visitor who has not signed in yet
 * never fires a request that can only be refused, and /admin keeps showing its sign-in
 * card instead of an error.
 *
 * The signature is cached across refetches. This hook polls, and `useAsync` also
 * refetches on every chain tick, so signing per request would have asked a browser
 * wallet to approve a message every ten seconds — an operator watching the queue would
 * have spent the afternoon dismissing prompts. A refusal from the server clears the
 * cache rather than re-sending a credential the server has already rejected, so a
 * second attempt signs fresh.
 */
export function useApplications(account?: SigningAccount) {
  const credential = useRef<OutreachAuth | null>(null);
  const address = account?.address;

  return useAsync<ApplicationSummary[]>(
    async () => {
      const signer = account!;
      const cached = credential.current;
      if (
        !cached ||
        cached.address !== signer.address ||
        Date.now() - cached.ts > OWNER_CREDENTIAL_REUSE_MS
      ) {
        credential.current = await signOutreachAction(signer, OUTREACH_ACTIONS.read);
      }
      const auth = credential.current!;

      // A GET carries the credential in the query string. It stays read-only and still
      // ages out inside the signature window, so a URL that leaks out of someone's
      // history is a stale signature rather than a key to the applicant list.
      const query = new URLSearchParams({
        address: auth.address,
        ts: String(auth.ts),
        signature: auth.signature,
      });
      const res = await fetch(`/api/applications?${query}`, { cache: "no-store" });
      if (!res.ok) {
        credential.current = null;
        // The route explains a refusal — an account that is not the owner is told to
        // add itself to OUTREACH_ADMINS, which is far more use to the operator than a
        // bare status code.
        const reason = ((await res.json().catch(() => null)) as { error?: string } | null)?.error;
        throw new Error(reason ?? `Could not load applications (${res.status})`);
      }
      return ((await res.json()) as { applications: ApplicationSummary[] }).applications;
    },
    [address],
    Boolean(account),
    POLL_ORG
  );
}

/**
 * This wallet's own business applications, newest first.
 *
 * The business portal needs it to tell an applicant whose org isn't on-chain yet why
 * their queue is empty — previously they were shown the pilot org's dashboard instead,
 * which reads as "your pledge did nothing" at best and somebody else's business at worst.
 *
 * Polled, because registration can land while they're looking at the page.
 */
export function useMyApplications(address?: string) {
  return useAsync<ApplicationSummary[]>(
    async () => {
      const res = await fetch(`/api/applications?approver=${address}`, {
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`Could not load your application (${res.status})`);
      return ((await res.json()) as { applications: ApplicationSummary[] }).applications;
    },
    [address],
    Boolean(address),
    POLL_ORG
  );
}

/** The contract owner — the only account allowed to register orgs on-chain. */
export function useContractOwner() {
  return useAsync<string>(() => getContractOwner(), [], isConfigured);
}

/** What the connected account may do, resolved from the chain — see resolveOrgAccess. */
export function useOrgAccess(address?: string) {
  return useAsync<OrgAccess>(
    () => resolveOrgAccess(address!, ORG_ID),
    [address],
    isConfigured && Boolean(address)
  );
}

/** Every business this advocate has on-chain standing with. */
export function useMyCommunities(address?: string) {
  return useAsync<Community[]>(
    () => getMyCommunities(address!),
    [address],
    isConfigured && Boolean(address),
    POLL_FAST
  );
}

export function useOrg(orgId: bigint = ORG_ID) {
  return useAsync<OrgState>(() => getOrg(orgId), [String(orgId)], isConfigured, POLL_ORG);
}

export function useOutstanding(orgId: bigint = ORG_ID) {
  return useAsync<bigint>(
    () => getOutstandingKES(orgId),
    [String(orgId)],
    isConfigured,
    POLL_ORG
  );
}

export function useAdvocate(address?: string, orgId: bigint = ORG_ID) {
  return useAsync<AdvocateState>(
    () => getAdvocate(orgId, address!),
    [address, String(orgId)],
    isConfigured && Boolean(address),
    POLL_FAST
  );
}

export function useCredits(address?: string) {
  return useAsync<CreditState[]>(
    () => getCredits(address!),
    [address],
    isConfigured && Boolean(address),
    POLL_FAST
  );
}

export function useOrgLedger(orgId: bigint = ORG_ID) {
  return useAsync<OrgLedger>(
    () => loadOrgLedger(orgId),
    [String(orgId)],
    isConfigured,
    POLL_LEDGER
  );
}

/**
 * The engagements this business has chosen to reward.
 *
 * Not polled: an org edits these from a settings screen every few weeks, not every few
 * seconds, and the submit form re-mounts often enough to stay current.
 *
 * `initial` is the list the server already loaded for this business (the public
 * campaign page passes it), shown on first render and refreshed in place.
 *
 * `orgId` is required and may be undefined, which is not the same thing as absent.
 * This used to default to ORG_ID, and a default parameter binds on an explicitly
 * passed `undefined` too — so callers saying "I do not know the business yet, do not
 * fetch" (Submit while a campaign link is still loading, the campaign page before its
 * org arrives) silently got the app's default org instead, and the `orgId !== undefined`
 * guard below could never be false. On Submit that meant org 1's action list rendered
 * under a gym campaign, with the first action auto-selected. Making the argument
 * mandatory keeps the guard honest: no caller gets the default by accident, and every
 * one of them already passes the org it means.
 */
export function useEngagementTypes(
  orgId: bigint | undefined,
  initial?: EngagementType[]
) {
  return useAsync<EngagementType[]>(
    async () => {
      const res = await fetch(`/api/engagement-types?orgId=${orgId}`, {
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`Could not load engagements (${res.status})`);
      const json = (await res.json()) as { types: EngagementType[] };
      return json.types;
    },
    [String(orgId)],
    orgId !== undefined,
    0,
    initial ?? null
  );
}

export interface RewardTier {
  id: string;
  level: number;
  name: string;
  perk: string;
  icon: string;
  thresholdWeight: number;
  amount?: number;
  currency?: string;
  rewardKind?: string;
  engagementTypeId?: string;
  targetCount?: number;
}

export interface LevelStanding {
  approvedWeight: number;
  currentLevel?: number;
  currentLevelName?: string;
  currentPerk?: string;
  nextLevel?: number;
  nextLevelName?: string;
  nextPerk?: string;
  weightToNext?: number;
}

/** The ladder a business offers, and where this person stands on it. */
export function useTiers(address?: string, orgId: bigint = ORG_ID) {
  return useAsync<{
    tiers: RewardTier[];
    standing?: LevelStanding;
    /** Approved count per engagement type — what per-activity goals are measured in. */
    activityProgress?: Record<string, number>;
  }>(
    async () => {
      const qs = address ? `?orgId=${orgId}&address=${address}` : `?orgId=${orgId}`;
      const res = await fetch(`/api/tiers${qs}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`Could not load levels (${res.status})`);
      return (await res.json()) as {
        tiers: RewardTier[];
        standing?: LevelStanding;
        activityProgress?: Record<string, number>;
      };
    },
    [address, String(orgId)],
    true,
    POLL_ORG
  );
}

export interface Campaign {
  id: string;
  orgId: string;
  slug: string;
  title: string;
  blurb?: string;
  coverUrl?: string;
  startsAt: string;
  endsAt?: string;
  active: boolean;
  engagementTypeIds: string[];
  participantCount: number;
  /** What the business wants to achieve; all optional so goal-less campaigns work as before. */
  goalType?: GoalType;
  goalTarget?: number;
  /** What is counted ("sign-ups"); absent means "approved actions". */
  goalLabel?: string;
  offerName?: string;
  offerUrl?: string;
  /** Submissions under the campaign with status approved — what "progress" counts. */
  approvedCount: number;
  /** Submissions under the campaign still awaiting approval. */
  pendingCount: number;
  /** "referral" when created from the Referrals page. */
  kind: "campaign" | "referral";
  /** What one person earns; all optional. See describeCampaignReward. */
  rewardKind?: string;
  rewardAmount?: number;
  rewardCurrency?: string;
  rewardNote?: string;
  /** Approved actions one person needs to earn it. */
  rewardThreshold?: number;
  rewardRepeats: boolean;
  /** Set only on records from the Fuji testnet pilot (lib/testnet-archive.ts). */
  network?: "testnet";
  /** Testnet record of a campaign that was started again on mainnet under the same slug. */
  continuesOnMainnet?: boolean;
}

export interface CampaignWithOrg extends Campaign {
  orgName: string;
  /** Set when the business has uploaded a logo. Missing means no mark. */
  orgLogoUrl?: string;
}

/** Every live campaign across every business — the advocate's discovery feed. */
export function useAllCampaigns() {
  return useAsync<CampaignWithOrg[]>(
    async () => {
      const res = await fetch("/api/campaigns?all=true", { cache: "no-store" });
      if (!res.ok) throw new Error(`Could not load campaigns (${res.status})`);
      return ((await res.json()) as { campaigns: CampaignWithOrg[] }).campaigns;
    },
    [],
    true,
    POLL_ORG
  );
}

/** The campaigns this person has joined — the businesses whose rewards concern them. */
export function useJoinedCampaigns(address?: string) {
  return useAsync<CampaignWithOrg[]>(
    async () => {
      const res = await fetch(`/api/campaigns?joinedBy=${address}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`Could not load your campaigns (${res.status})`);
      return ((await res.json()) as { campaigns: CampaignWithOrg[] }).campaigns;
    },
    [address],
    Boolean(address),
    POLL_ORG
  );
}

/** Live, not-yet-started, and previous campaigns for the home and the campaigns page. */
export function useDiscoverCampaigns(initial?: CampaignWithOrg[]) {
  return useAsync<CampaignWithOrg[]>(
    async () => {
      const res = await fetch("/api/campaigns?discover=true", { cache: "no-store" });
      if (!res.ok) throw new Error(`Could not load campaigns (${res.status})`);
      return ((await res.json()) as { campaigns: CampaignWithOrg[] }).campaigns;
    },
    [],
    true,
    POLL_ORG,
    initial ?? null
  );
}

export function useCampaigns(orgId: bigint = ORG_ID) {
  return useAsync<Campaign[]>(
    async () => {
      const res = await fetch(`/api/campaigns?orgId=${orgId}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`Could not load campaigns (${res.status})`);
      return ((await res.json()) as { campaigns: Campaign[] }).campaigns;
    },
    [String(orgId)],
    true
  );
}

/** Can campaigns store goals yet? null until known; false means the DB lacks the columns. */
export function useGoalsAvailable() {
  const r = useAsync<boolean>(
    async () => {
      const res = await fetch("/api/campaigns?capabilities=goals", { cache: "no-store" });
      if (!res.ok) return false;
      return Boolean(((await res.json()) as { goalsAvailable?: boolean }).goalsAvailable);
    },
    [],
    true
  );
  return r.data ?? null;
}

/** Can campaigns store rewards yet? null until known; false means the DB lacks the columns. */
export function useRewardsAvailable() {
  const r = useAsync<boolean>(
    async () => {
      const res = await fetch("/api/campaigns?capabilities=goals", { cache: "no-store" });
      if (!res.ok) return false;
      return Boolean(((await res.json()) as { rewardsAvailable?: boolean }).rewardsAvailable);
    },
    [],
    true
  );
  return r.data ?? null;
}

/** Share → join → submit → approve counts for one campaign (business side, read-only). */
export function useCampaignFunnel(campaignId: string | undefined, orgId: bigint = ORG_ID) {
  return useAsync<CampaignFunnel | null>(
    async () => {
      const res = await fetch(`/api/campaigns?funnel=${campaignId}&orgId=${orgId}`, {
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`Could not load the funnel (${res.status})`);
      return ((await res.json()) as { funnel: CampaignFunnel }).funnel;
    },
    [campaignId, String(orgId)],
    Boolean(campaignId)
  );
}

/** One campaign by its shareable slug, plus whether this person has joined. */
export function useCampaign(slug: string, address?: string, initial?: CampaignWithOrg) {
  // `checkedFor` is the account the `joined` answer belongs to. The server's copy has
  // none, and an answer fetched before sign-in is for nobody, so a caller can tell
  // "not joined" from "not asked yet for this person".
  return useAsync<{ campaign: CampaignWithOrg; joined: boolean; checkedFor?: string } | null>(
    async () => {
      const qs = address ? `?slug=${slug}&address=${address}` : `?slug=${slug}`;
      const res = await fetch(`/api/campaigns${qs}`, { cache: "no-store" });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`Could not load campaign (${res.status})`);
      const json = (await res.json()) as { campaign: CampaignWithOrg; joined: boolean };
      return { ...json, checkedFor: address };
    },
    [slug, address],
    Boolean(slug),
    0,
    // The server cannot know who is looking, so it starts as not joined; the fetch
    // that follows fills in the real answer for a signed-in visitor.
    initial ? { campaign: initial, joined: false } : null
  );
}

export interface DirectoryEntry {
  advocate: string;
  displayName?: string;
  xUsername?: string;
  xLinkStatus?: "claimed" | "verified";
  approvedWeight: number;
  approvedCount: number;
  pendingCount: number;
  rejectedCount: number;
  lastSubmittedAt?: string;
  lastApprovedAt?: string;
  firstSeenAt?: string;
  lastTxHash?: string;
}

/** The business's client list. */
export function useDirectory(orgId: bigint = ORG_ID) {
  return useAsync<DirectoryEntry[]>(
    async () => {
      const res = await fetch(`/api/directory?orgId=${orgId}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`Could not load clients (${res.status})`);
      return ((await res.json()) as { directory: DirectoryEntry[] }).directory;
    },
    [String(orgId)],
    true,
    POLL_ORG
  );
}

/**
 * One wallet's on-chain story: submissions it recorded, approvals, credits minted,
 * credits burned — every entry a real transaction it can show from any wallet app.
 */
export function useOnChainHistory(address?: string, orgId: bigint = ORG_ID) {
  return useAsync<AdvocateHistoryEntry[]>(
    () => loadAdvocateHistory(address!, orgId),
    [address, String(orgId)],
    isConfigured && Boolean(address),
    POLL_LEDGER
  );
}

/** The off-chain queue. Separate from chain state on purpose. */
export function usePendingActivities(filter: {
  orgId?: string;
  advocate?: string;
  status?: PendingStatus;
}) {
  const params = new URLSearchParams();
  if (filter.orgId) params.set("orgId", filter.orgId);
  if (filter.advocate) params.set("advocate", filter.advocate);
  if (filter.status) params.set("status", filter.status);
  const qs = params.toString();

  return useAsync<PendingActivity[]>(
    async () => {
      const res = await fetch(`/api/activities?${qs}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`Queue unavailable (${res.status})`);
      const json = (await res.json()) as { activities: PendingActivity[] };
      return json.activities;
    },
    [qs],
    true,
    POLL_QUEUE
  );
}

/**
 * Name exposed by the connected login (email local-part / provider name).
 * Never a wallet nickname — those are not credentials.
 */
export function useCredentialName() {
  const { data: profiles } = useProfiles({ client });
  return useMemo(() => credentialNameFromProfiles(profiles), [profiles]);
}

/** Signed-in email from thirdweb, if the login provider exposed one. */
export function useCredentialEmail() {
  const { data: profiles } = useProfiles({ client });
  return useMemo(
    () => profiles?.find((p) => p.details?.email)?.details?.email?.trim() || undefined,
    [profiles]
  );
}

/**
 * The signed-in advocate's own name, from the social account they logged in with.
 *
 * thirdweb's Profile usually carries `details.email` (plus id/phone/address) — there
 * is often no display name, so this falls back to a pretty email local-part
 * ("dan@…" → "Dan"), not "Daniel Mwihoti". It also only ever works for the
 * *connected* wallet: there is no way to ask thirdweb who somebody else's address
 * belongs to. Other people's names come from `useAdvocateLabels` below.
 */
export function useDisplayName(address?: string) {
  const credential = useCredentialName();
  const me = useAdvocateProfile(address);

  // A name they typed beats a handle they linked, beats whatever the social login
  // happened to expose, beats a pseudonym derived from the wallet address.
  if (me.data?.displayName) return me.data.displayName;
  if (me.data?.xUsername) return `@${me.data.xUsername}`;
  if (credential) return credential;

  return address ? advocateName(address) : "";
}

export interface AdvocateProfile {
  address: string;
  displayName?: string;
  xUsername?: string;
  xLinkStatus?: "claimed" | "verified";
}

/** Whatever the advocate has told us about themselves. */
export function useAdvocateProfile(address?: string, orgId: bigint = ORG_ID) {
  return useAsync<AdvocateProfile | null>(
    async () => {
      const res = await fetch(`/api/me?orgId=${orgId}&address=${address}`, {
        cache: "no-store",
      });
      if (!res.ok) return null;
      const json = (await res.json()) as { profile: AdvocateProfile };
      return json.profile;
    },
    [address, String(orgId)],
    Boolean(address)
  );
}

/**
 * address -> display name, for everyone who has ever submitted through the app.
 *
 * The submit form stores the advocate's own name alongside their submission, so the
 * org's leaderboard can show real people instead of address-derived pseudonyms.
 * Seeded demo advocates never submitted anything, so they keep their pseudonyms —
 * which is fine, they aren't real.
 */
export function useAdvocateLabels(orgId: bigint = ORG_ID) {
  const all = usePendingActivities({ orgId: String(orgId) });

  return useMemo(() => {
    const labels = new Map<string, string>();
    for (const activity of all.data ?? []) {
      // The name they go by now beats whatever label travelled with the submission.
      const label = activity.advocateCurrentName ?? activity.advocateLabel;
      if (label) labels.set(activity.advocate.toLowerCase(), label);
    }
    return labels;
  }, [all.data]);
}

export interface RewardDue {
  advocate: string;
  displayName?: string;
  approved: number;
  pending: number;
  earned: number;
  given: number;
  owed: number;
  toNext?: number;
  lastGivenAt?: string;
}

export interface CampaignRewardLedger {
  campaign: Campaign;
  people: RewardDue[];
  earned: number;
  given: number;
  owed: number;
}

/** Per campaign: who has earned its reward, what was handed over, what is still owed. */
export function useRewardLedger(orgId: bigint = ORG_ID) {
  return useAsync<{ ledger: CampaignRewardLedger[]; rewardsAvailable: boolean }>(
    async () => {
      const res = await fetch(`/api/org/rewards?orgId=${orgId}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`Could not load rewards (${res.status})`);
      return (await res.json()) as { ledger: CampaignRewardLedger[]; rewardsAvailable: boolean };
    },
    [String(orgId)],
    true,
    POLL_ORG
  );
}

export interface ReferrerRow extends RewardDue {
  clicks: number;
  friendsJoined: number;
}

export interface ReferralBoard {
  campaign: Campaign;
  referrers: ReferrerRow[];
  owed: number;
}

/** Every referral this business created, and who did what under each. */
export function useReferralBoards(orgId: bigint = ORG_ID) {
  return useAsync<ReferralBoard[]>(
    async () => {
      const res = await fetch(`/api/org/referrals?orgId=${orgId}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`Could not load referrals (${res.status})`);
      return ((await res.json()) as { referrals: ReferralBoard[] }).referrals;
    },
    [String(orgId)],
    true,
    POLL_ORG
  );
}
