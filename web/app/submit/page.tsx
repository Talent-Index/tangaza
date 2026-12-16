"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";
import { prepareContractCall } from "thirdweb";
import { useActiveAccount } from "thirdweb/react";
import { ReferralShareGuide } from "@/components/customer/CampaignShareCard";
import { CustomerShell } from "@/components/customer/Shell";
import { SignIn } from "@/components/customer/SignIn";
import { useToast } from "@/components/toast";
import { Button, Card, EmptyState, ErrorNote, Spinner, TxReceipt } from "@/components/ui";
import { ORG_ID } from "@/lib/chain";
import {
  useAdvocateProfile,
  useCampaign,
  useCredentialName,
  useEngagementTypes,
} from "@/lib/hooks";
import { contract } from "@/lib/client";
import { SUBMIT_GAS } from "@/lib/gas";
import { isProofSalt, newProofSalt, proofHashOf } from "@/lib/proof";
import { awaitAccountDeployed, awaitSubmissionOnChain, findSubmissionOnChain } from "@/lib/recover-submission";
import { FundsNotice } from "@/components/FundsGate";
import { ProofImageField } from "@/components/ProofImageField";
import { useFundsGate } from "@/lib/funds";
import { useTwoPhaseSend } from "@/lib/send-two-phase";
import { isDeploymentStall, isWarmingUp, waitForAccountReady } from "@/lib/warmup";
import { proofHint, type EngagementType } from "@/lib/types";

/* ------------------------------------------------------------------ screen 3 */

export default function SubmitPage() {
  return (
    <CustomerShell>
      {/*
       * The form renders for everyone. Connection is asked for at the moment it is
       * needed — pressing Send — not as a toll at the door. Filling in what you did
       * requires no wallet; recording it on Avalanche does.
       */}
      <Suspense fallback={null}>
        <SubmitForm />
      </Suspense>
    </CustomerShell>
  );
}

/**
 * The form is built from whatever the business decided to reward — it reads
 * /api/engagement-types rather than a list baked into the app. That is the whole point
 * of engagement types: a new one appears here the moment the org adds it, and the proof
 * field changes shape to match what that engagement actually asks for.
 */
function SubmitForm() {
  const account = useActiveAccount();
  const address = account?.address;
  const router = useRouter();
  /**
   * Arriving from a shared campaign link changes whose form this is: the submission —
   * the on-chain write included — targets the campaign's business, not the app's
   * default org. A FitTribe campaign submission belongs to FitTribe.
   */
  const params = useSearchParams();
  const campaignSlug = params.get("c");
  const orgParam = params.get("org");
  const campaignCtx = useCampaign(campaignSlug ?? "", address);
  const campaign = campaignSlug ? campaignCtx.data?.campaign : undefined;
  const orgId = campaign
    ? BigInt(campaign.orgId)
    : orgParam && /^\d+$/.test(orgParam)
      ? BigInt(orgParam)
      : ORG_ID;
  // Stored profile name wins; otherwise the login credential (email → "Dan").
  // Never the wallet nickname — that used to travel with submissions and then
  // stuck on the business queue as if the person had chosen "Wafula".
  const me = useAdvocateProfile(address, orgId);
  const credentialName = useCredentialName();
  const chosenName = me.data?.displayName ?? credentialName;
  const engagements = useEngagementTypes(
    campaignSlug && !campaign ? undefined : orgId
  );

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [proof, setProof] = useState("");
  const [note, setNote] = useState("");
  // Two phases, reported separately: "signing" while the wallet prompt may be open
  // (nothing sent), "confirming" once the signed op is with the bundler (a write is
  // now genuinely happening). See lib/send-two-phase.ts.
  const { send: sendTx, signing, confirming, phase, isPending: sending } = useTwoPhaseSend();
  // Skin in the game: submitting needs a funded wallet, and the gate's default floor
  // (MIN_ACTION_AVAX) is now the cost of exactly this transaction — SUBMIT_GAS held at
  // the fee cap lib/gas.ts assumes for mainnet, plus margin. So no per-action
  // requirement is passed here: the generic floor and the submit floor are the same
  // number. Approving does pass its own, because an approval's cost grows with the
  // engagement's weight. See lib/funds.ts and lib/gas.ts.
  const funds = useFundsGate();
  const [submitting, setSubmitting] = useState(false);
  // True while the userOp is out of our hands but not yet confirmed. The button stays
  // locked through this — re-sending while the first op is in flight is exactly what
  // produces AA25 "another deployment operation is already being processed".
  const [waitingChain, setWaitingChain] = useState(false);
  // True while we're waiting on the sign-in warmup to finish deploying this account.
  // Separate from waitingChain because the honest thing to say is different: nothing
  // of theirs is in flight yet, we're just not starting a race we'd lose.
  const [settingUp, setSettingUp] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null); // the submission tx hash
  /**
   * The random value that makes this submission's proof hash its own — see lib/proof.ts
   * for why referrals used to share one.
   *
   * It is kept here, outside submit() and across presses, because the hash is the
   * identity every recovery path looks a transaction up by: the AA10 branch re-sends
   * the same prepared call, the timeout branch hunts the chain for (orgId, advocate,
   * proofHash) for four minutes, and the error copy there tells the member to press
   * Send again with the same proof and promises we will find a late transaction rather
   * than double-file it.
   * Re-minting the salt on any of those paths would hand the search a hash the first
   * attempt never signed, so it could only come back empty and we would file the
   * submission twice.
   *
   * A ref alone is not enough to keep that promise, which is why the salt is written
   * into the sessionStorage draft below as well. The mount it was minted in does not
   * survive a reload, a backgrounded tab the browser evicts, or the full-page redirect
   * a social login performs — and the timeout copy explicitly invites the member to
   * come back and press Send again. With the salt gone and the proof restored, the
   * next press would hash to something no transaction of theirs has ever carried, find
   * nothing on-chain, and file the referral a second time: two ActivitySubmitted events,
   * two queue rows, two approvals, two lots of gas, for one piece of work. So the salt
   * outlives the page, not merely the press.
   *
   * What it must not outlive is the submission it was minted for. A salt reused by a
   * different submission rebuilds the very collision it exists to remove: for an
   * engagement carrying no proof URL — a referral — referral #2 would hash to exactly
   * referral #1's fingerprint, the lookup would answer with #1's log, and one on-chain
   * event would again stand for two pieces of work.
   *
   * So the salt is held against what it was minted for, rather than thrown away the
   * moment the form changes. Discarding on edit was the first attempt at this and it
   * broke the promise above from the other side: a member who picked a different
   * engagement and then picked the original one back had no salt for a submission that
   * may well be on-chain, and the next press filed it twice. Keying the salt by
   * (engagement, proof) makes both directions right — coming back to an attempt finds
   * its salt, and moving to a different one cannot borrow it.
   *
   * The note is deliberately not part of the key. It is not in the hash, so a member who
   * tidies their description between a timed-out press and the retry the error copy asks
   * them for is still retrying the same submission.
   */
  const SALT_KEYS_KEPT = 8;
  const proofSaltsRef = useRef<Map<string, string>>(new Map());
  const saltKeyFor = (typeId: string | null, proofUrl?: string) =>
    `${typeId ?? ""}|${proofUrl ?? ""}`;
  // Pressing Send while disconnected opens the connect dialog and remembers the
  // intent, so the submission continues by itself the moment a wallet is connected.
  const [showConnect, setShowConnect] = useState(false);
  const [pendingSubmit, setPendingSubmit] = useState(false);
  const { success, error: toastError } = useToast();

  /**
   * Social sign-in is a full-page redirect (see lib/client.ts), so a form filled
   * before "Continue with X" must survive leaving the page. The draft lives in
   * sessionStorage keyed by URL — restored after the round trip (post-hydration, so
   * the server and first client render agree), cleared once the submission lands. The
   * proof salt travels with it rather than in the ref alone, because a draft that comes
   * back without its salts is how one referral gets filed twice (see proofSaltsRef above).
   */
  const draftKey = `submit-draft:${campaignSlug ?? orgId.toString()}`;
  /**
   * Writing the draft is its own function because submit() has to call it the instant it
   * mints the salt, rather than wait for the effect below. The effect only fires when
   * selectedId, proof, note or done change, and none of them change when a salt is
   * minted — so a member whose first Send times out and who then reloads before touching
   * the form again would come back to a draft with no salt in it, which is precisely the
   * double-file this persistence exists to prevent.
   */
  const saveDraft = () => {
    try {
      // Youngest last in a Map's insertion order, so the tail is what a member is most
      // likely to come back to. Bounded because this is sessionStorage and an unbounded
      // list of 32-hex strings is a slow leak nobody would ever look for.
      const salts = [...proofSaltsRef.current.entries()].slice(-SALT_KEYS_KEPT);
      sessionStorage.setItem(draftKey, JSON.stringify({ selectedId, proof, note, salts }));
    } catch {
      /* storage full or blocked — the draft is a courtesy */
    }
  };
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(draftKey);
      if (!raw) return;
      const d = JSON.parse(raw) as {
        selectedId?: string;
        proof?: string;
        note?: string;
        salts?: unknown;
      };
      if (d.selectedId) setSelectedId(d.selectedId);
      if (d.proof) setProof(d.proof);
      if (d.note) setNote(d.note);
      // Each value is guarded by isProofSalt because it goes straight into a keccak hash
      // and then into the submissions row: anything that is not 32 hex characters we
      // minted is not a salt, and silently hashing it would produce a fingerprint the
      // server cannot reproduce. A draft written before this change carries no `salts`
      // at all, so the next press mints one — the same first-press behaviour as any
      // other new form.
      if (Array.isArray(d.salts)) {
        for (const pair of d.salts) {
          if (!Array.isArray(pair) || pair.length !== 2) continue;
          const [k, v] = pair as [unknown, unknown];
          if (typeof k === "string" && isProofSalt(v)) proofSaltsRef.current.set(k, v);
        }
      }
    } catch {
      /* a malformed draft is not worth an error — start blank */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    try {
      if (done || (!proof && !note)) sessionStorage.removeItem(draftKey);
      else saveDraft();
    } catch {
      /* storage full or blocked — the draft is a courtesy */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey, selectedId, proof, note, done]);

  /**
   * Choosing a different engagement starts a different submission, so the proof field is
   * emptied — that evidence belonged to the old one. The salt is not touched: it is held
   * against the (engagement, proof) pair it was minted for, so it neither follows the
   * member to the new engagement nor is lost if they come back to this one.
   *
   * Re-picking the engagement already selected leaves everything alone. A radio only
   * reports becoming checked, so this costs nothing, and it stops a stray re-render
   * clearing proof the member has already attached.
   */
  const chooseEngagement = (id: string) => {
    if (id === selectedId) return;
    setSelectedId(id);
    setProof("");
  };

  /**
   * New evidence is a different submission, and it gets a different salt — but by being
   * a different key, not by destroying the old one. A member who replaces a photo and
   * then restores the original link is back on the first attempt, and its salt is still
   * there to find whatever that attempt put on-chain.
   */
  const changeProof = (next: string) => setProof(next);

  // Inside a campaign, only the engagements that campaign counts are offered.
  const allTypes = engagements.data ?? [];
  const types =
    campaign && campaign.engagementTypeIds.length > 0
      ? allTypes.filter((t) => campaign.engagementTypeIds.includes(t.id))
      : allTypes;
  const selected = types.find((t) => t.id === selectedId) ?? null;

  // Preselect the first engagement once they arrive, without clobbering a real choice.
  useEffect(() => {
    if (!selectedId && types.length > 0) setSelectedId(types[0].id);
  }, [types, selectedId]);

  // referral_code no longer asks for a typed code — tracking is the /s/ share link.
  const needsProof = selected
    ? selected.proofKind !== "none" && selected.proofKind !== "referral_code"
    : true;
  const isReferral = selected?.proofKind === "referral_code";
  // The note is required everywhere — it is what the approver reads. For a referral
  // it is just the person's name, so the floor drops to a name's length.
  const minNote = isReferral ? 2 : 10;
  /**
   * Only picking an engagement gates the button. Missing proof or description used
   * to keep it silently disabled, and "the button does nothing" is indistinguishable
   * from broken — people filled the proof, skipped the note, and gave up. Now the
   * click runs submit(), which names exactly what is missing.
   */
  const canSubmit = Boolean(selected);

  /**
   * Resumes a Send that was interrupted by the connect dialog. Waits for the funds
   * gate to answer first: if the freshly connected wallet is under the gate's floor
   * the honest next step is the funding notice, not a transaction that the gate
   * exists to prevent.
   */
  useEffect(() => {
    if (!pendingSubmit || !account) return;
    if (funds.loading) return;
    setShowConnect(false);
    setPendingSubmit(false);
    if (!funds.ok) return;
    void submit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingSubmit, account, funds.loading, funds.ok]);

  async function submit(e?: React.FormEvent) {
    e?.preventDefault();
    if (!selected) return;

    // Checked before the wallet signs anything: a transaction must never go
    // on-chain for a submission the API would then refuse.
    if (needsProof && proof.trim().length === 0) {
      setError(`Paste your proof first — ${proofBlurb(selected).toLowerCase()}`);
      return;
    }
    if (note.trim().length < minNote) {
      setError(
        isReferral
          ? "Add the name of the person you referred."
          : "Describe what you did — the business approves from that description."
      );
      return;
    }

    // Not connected yet: this click's job is the connection. The submission itself
    // resumes automatically once a wallet is in place — see the effect below.
    if (!account) {
      setPendingSubmit(true);
      setShowConnect(true);
      return;
    }
    const address = account.address;

    setError(null);
    setSubmitting(true);

    try {
      /**
       * Your wallet writes the submission to Avalanche before anything else happens.
       *
       * This is a real transaction from your own wallet — it pays a tiny gas fee in
       * AVAX — and msg.sender inside the contract is you. The server then verifies
       * the receipt instead of trusting the request. The proof itself stays
       * off-chain; the chain records its fingerprint.
       */
      const proofUrl = proof.trim() || undefined;
      /**
       * A salt already in hand means this press is not the first for this submission:
       * either an earlier press in this mount minted it, or it came back with the draft
       * after a reload or a social-login redirect. That distinction is what decides
       * whether the chain is worth searching below, so it is captured before the mint.
       */
      const saltKey = saltKeyFor(selected.id, proofUrl);
      const carriedSalt = proofSaltsRef.current.get(saltKey) ?? null;
      const proofSalt = carriedSalt ?? newProofSalt();
      proofSaltsRef.current.set(saltKey, proofSalt);
      // Persisted now, not on the next render: if this send times out and the member
      // reloads, the salt has to still be with the draft or the retry hashes to
      // something the first attempt never signed. See saveDraft above.
      if (!carriedSalt) saveDraft();
      const proofHash = proofHashOf(proofUrl, proofSalt);
      const onChain = {
        orgId,
        advocate: address,
        proofHash,
        // Narrows the match for rows written before the salt existed, whose hash is the
        // bare proof URL and therefore not unique — a referral carries no URL at all.
        activityType: selected.chainCategory,
      };

      /**
       * A previous attempt may have made it on-chain after the client gave up: the
       * first tx from a smart account also deploys the account, and that op often
       * outlives the SDK's 120s wait. Check before sending a duplicate.
       *
       * Only worth asking when the salt was already in hand, though. The hash commits
       * to that salt, so on a genuine first press — a freshly minted salt that has
       * never been signed, let alone broadcast — no ActivitySubmitted log on Avalanche
       * can possibly carry it, and the lookup is eighteen sequential eth_getLogs
       * round trips (100-block windows, all the public mainnet RPC allows) spent behind
       * a silent "Preparing…" label to return null with certainty. Every first-time
       * member used to pay that wait. Skipping it reorders no recovery: the AA10 branch
       * and the timeout branch below run their own lookups, and by the time they do the
       * salt has been sent, so a matching log can genuinely exist.
       *
       * What makes this a check for *this* submission rather than any submission is
       * the salt. The lookup matches on (orgId, advocate, proofHash), so while every
       * referral hashed to keccak256("") it answered with whichever referral happened
       * to be in the window — and we skipped a send that had never happened.
       */
      let txHash = carriedSalt ? await findSubmissionOnChain(onChain).catch(() => null) : null;

      const call = () =>
        prepareContractCall({
          contract,
          method: "submitActivity",
          params: [orgId, selected.chainCategory, proofHash],
          /**
           * Explicit, not estimated: eth_estimateGas against a first-transaction smart
           * account has returned balance-derived garbage (trillions), which the txpool
           * then rejects as "exceeds block gas limit", and every new account's first
           * submit died on this.
           *
           * The number itself is SUBMIT_GAS rather than the round 300k it used to be,
           * because on mainnet a gas limit is no longer free. The EVM reserves
           * gasLimit × maxFeePerGas out of the wallet before it will accept the
           * transaction and refunds the rest, so at the 25 gwei cap lib/gas.ts assumes
           * the old 300k limit tied up 0.0075 AVAX of balance for an inner call measured
           * at 32,982 gas (the userOp wrapper around it is what the remaining headroom
           * is for) — while the funds gate, sized against a different number entirely,
           * waved through any wallet holding 0.001. One constant now sets both. See
           * lib/gas.ts.
           */
          gas: SUBMIT_GAS,
        });

      /**
       * Never race our own sign-in warmup.
       *
       * While the warmup's deployment op is in flight, thirdweb reports this account
       * as already deployed and then parks any second transaction on an in-memory
       * lock — for exactly 60 seconds, after which it throws "Account deployment is
       * taking too long" without ever having sent anything. Waiting for the warmup
       * costs the same wall clock, says so on the button, and leaves the account
       * existing, which makes this send a light op that lands in seconds.
       */
      if (!txHash && isWarmingUp(address)) {
        setSettingUp(true);
        try {
          await waitForAccountReady(address);
        } finally {
          setSettingUp(false);
        }
      }

      if (!txHash) {
        try {
          const receipt = await sendTx(call());
          txHash = receipt.transactionHash;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/AA10|already constructed/i.test(msg) || isDeploymentStall(msg)) {
            /**
             * Either a deployment op for this account is already in the bundler
             * mempool and this op's initCode conflicts with it (AA10), or thirdweb
             * timed out on a deployment it was tracking in memory and sent nothing at
             * all. Both clear the same way: once the account has code, a retry is a
             * light op with no initCode, so wait for that and send again.
             */
            setWaitingChain(true);
            try {
              const deployed = await awaitAccountDeployed(address);
              if (deployed) {
                const retry = await sendTx(call());
                txHash = retry.transactionHash;
              } else {
                throw new Error(
                  "Your account is still being set up on Avalanche and the network is slow. " +
                    "Leave this page open and press Send again in a minute — we'll pick up " +
                    "anything that already went through."
                );
              }
            } finally {
              setWaitingChain(false);
            }
          } else if (/Timeout waiting for userOp|AA25|already being processed/i.test(msg)) {
            /**
             * The op is out of our hands but very likely still in flight — a timed-out
             * userOp usually mines after the SDK gives up, and AA25 means the bundler
             * is literally telling us it still holds one. So do what the Builders Hub
             * guidance says: do not offer Send again until the first op has resolved.
             * Keep the button locked and watch the chain until the submission appears
             * or we're confident it was dropped.
             */
            setWaitingChain(true);
            try {
              txHash = await awaitSubmissionOnChain(onChain, 4 * 60_000, 6_000);
            } finally {
              setWaitingChain(false);
            }
            if (!txHash) {
              throw new Error(
                "Avalanche didn't confirm your submission — the network dropped it. " +
                  "Press Send again with the same proof; if it did land late, we'll " +
                  "find it rather than double-file it."
              );
            }
          } else {
            throw err;
          }
        }
      }

      const res = await fetch("/api/activities", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgId: String(orgId),
          advocate: address,
          advocateLabel: chosenName,
          engagementTypeId: selected.id,
          proofUrl,
          // Stored with the row so the server can rebuild this exact hash when it
          // verifies the receipt now and the approval receipt later. Without it the
          // row is unverifiable, because the proof URL alone no longer reproduces
          // what the chain holds.
          proofSalt,
          note: note.trim() || undefined,
          campaignId: campaign?.id,
          submitTx: txHash,
        }),
      });

      const json = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(json.error ?? "Could not submit");

      // Filed: nothing is left to recover under this fingerprint. In practice the form
      // is finished the moment setDone runs below — it swaps in the receipt and the page
      // navigates away — so what actually gives referral #2 its own fingerprint is the
      // next mount finding no salt in the draft, which the effect above sees to by
      // clearing the draft once `done` is set. This line is the belt to that braces:
      // whatever else happens in this mount, a salt already on-chain is not reused.
      proofSaltsRef.current.delete(saltKey);
      setDone(txHash);
      success("Activity submitted — waiting for approval");
      setTimeout(() => router.push("/"), 3200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not submit";
      setError(msg);
      toastError(msg);
    } finally {
      setSubmitting(false);
    }
  }

  if (done) {
    return (
      <div className="animate-pop grid place-items-center py-24 text-center">
        <div className="mb-5 grid size-16 place-items-center rounded-full bg-jade-500/15 text-3xl">
          ✓
        </div>
        <p className="text-xl font-bold">Recorded on Avalanche</p>
        <p className="mt-2 max-w-xs text-sm text-mist-500">
          Your wallet wrote this submission on-chain. The business reviews it next —
          it counts the moment they approve.
        </p>
        <div className="mt-5">
          <TxReceipt hash={done} label="Your submission" />
        </div>
      </div>
    );
  }

  /**
   * A campaign link's form cannot be built until the campaign has loaded, because the
   * engagement fetch above is deliberately held back until we know which business to
   * ask about. While it is held back that hook reports no data, no error and not
   * loading — and the page below used to read that as an empty list and tell the
   * member the business "hasn't set up what it rewards". It said so for the whole
   * round trip on every arrival from a share link, and said it permanently when the
   * campaign fetch failed or the slug was dead, which sends people away from a live
   * campaign blaming a business that did nothing wrong. So the campaign's own three
   * states are answered first, and each of them says what actually happened.
   */
  if (campaignSlug && !campaign) {
    if (campaignCtx.loading) {
      return (
        <div className="grid place-items-center py-24">
          <Spinner className="size-6" />
        </div>
      );
    }
    if (campaignCtx.error) {
      return (
        <CouldntLoad
          title="Couldn't load this campaign"
          message={campaignCtx.error}
          onRetry={campaignCtx.refresh}
        />
      );
    }
    // No error and no campaign means the API answered 404: the slug is wrong, or the
    // campaign was taken down after the link was shared.
    return (
      <EmptyState
        icon="🔗"
        title="This campaign link isn't live"
        body="The link may be old, or the business has ended this campaign. Ask them for their current link."
        action={
          <Button href="/" variant="ghost">
            Go to your activity
          </Button>
        }
      />
    );
  }

  if (engagements.loading && types.length === 0) {
    return (
      <div className="grid place-items-center py-24">
        <Spinner className="size-6" />
      </div>
    );
  }

  if (engagements.error) {
    return (
      <CouldntLoad
        title="Couldn't load what this business rewards"
        message={engagements.error}
        onRetry={engagements.refresh}
      />
    );
  }

  if (types.length === 0) {
    return (
      <EmptyState
        icon="🗒️"
        title="Nothing to submit yet"
        body="This business hasn't set up what it rewards. Check back once they have."
      />
    );
  }

  return (
    <form onSubmit={submit} className="animate-rise mx-auto w-full max-w-2xl space-y-6 md:max-w-none">
      <div className="md:max-w-2xl">
        {campaign ? (
          <p className="mb-1 text-xs font-semibold uppercase tracking-[0.14em] text-crimson-400">
            {campaign.title}
          </p>
        ) : null}
        <h1 className="text-2xl font-black md:text-3xl">Submit an activity</h1>
        <p className="mt-1 text-sm text-mist-500">
          Show us what you did. The business approves it, and it counts toward your next
          reward.
        </p>
      </div>

      <fieldset>
        <legend className="mb-2 text-xs font-semibold uppercase tracking-[0.14em] text-mist-500">
          What did you do?
        </legend>
        <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
          {types.map((type) => (
            <EngagementOption
              key={type.id}
              type={type}
              active={type.id === selectedId}
              onSelect={() => chooseEngagement(type.id)}
            />
          ))}
        </div>
      </fieldset>

      <div className="space-y-6 md:max-w-xl">
      {isReferral ? (
        <ReferralShareGuide campaignSlug={campaignSlug} address={address} />
      ) : null}

      {needsProof && selected ? (
        <div className="space-y-2">
          <label
            htmlFor="proof"
            className="block text-xs font-semibold uppercase tracking-[0.14em] text-mist-500"
          >
            {selected.proofKind === "screenshot" ? "Photo proof" : "Link to your proof"}
          </label>
          {selected.proofKind === "screenshot" ? (
            <ProofImageField value={proof} onChange={changeProof} />
          ) : (
            <input
              id="proof"
              type="text"
              inputMode="url"
              required
              value={proof}
              onChange={(e) => changeProof(e.target.value)}
              placeholder={proofHint(selected.proofKind)}
              className="w-full rounded-xl border border-ink-700 bg-ink-850 px-4 py-3 text-sm outline-none placeholder:text-mist-500 focus:border-crimson-500"
            />
          )}
          <p className="text-xs text-mist-500">{proofBlurb(selected)}</p>
        </div>
      ) : null}

      <div className="space-y-2">
        <label
          htmlFor="note"
          className="block text-xs font-semibold uppercase tracking-[0.14em] text-mist-500"
        >
          {isReferral ? (
            <>
              Who did you refer?{" "}
              <span className="normal-case text-mist-500">(their name)</span>
            </>
          ) : (
            "What did you do?"
          )}
        </label>
        <textarea
          id="note"
          rows={3}
          required
          minLength={minNote}
          maxLength={280}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder={noteHint(selected)}
          className="w-full resize-none rounded-xl border border-ink-700 bg-ink-850 px-4 py-3 text-sm outline-none placeholder:text-mist-500 focus:border-crimson-500"
        />
        <p className="text-xs text-mist-500">
          {isReferral
            ? "The business checks this against who actually arrived through your link."
            : "This is what the business reads next to your proof when deciding — say what you did, where, and who it reached."}
        </p>
      </div>

      {error ? <ErrorNote>{error}</ErrorNote> : null}

      {/* Meaningless before a wallet exists to fund — connection comes first. */}
      {account ? <FundsNotice funds={funds} /> : null}

      <Button
        type="submit"
        disabled={
          submitting ||
          sending ||
          !canSubmit ||
          (Boolean(account) && !funds.loading && !funds.ok)
        }
        className="w-full md:w-auto md:min-w-56"
      >
        {settingUp
          ? "Setting up your account…"
          : waitingChain
            ? "Waiting for Avalanche to confirm…"
            : signing
              ? "Confirm in your wallet…"
              : confirming
                ? // Truthful now: this label only appears after the signature exists
                  // and the op is with the bundler.
                  "Recording on Avalanche…"
                : phase === "sending"
                  ? "Sending…"
                  : submitting
                    ? "Preparing…"
                    : account
                      ? "Send for approval"
                      : "Connect wallet & send"}
      </Button>

      {!account ? (
        <p className="text-center text-xs text-mist-500">
          You&rsquo;ll be asked to connect Core or MetaMask (or a social login) — then
          your wallet signs, and the submission is recorded on Avalanche.
        </p>
      ) : null}

      {showConnect && !account ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Connect a wallet"
          className="fixed inset-0 z-50 grid place-items-center bg-black/70 p-4"
        >
          <div className="w-full max-w-sm animate-pop rounded-2xl border border-ink-700 bg-ink-900 p-6">
            <div className="mb-5 flex items-start justify-between gap-3">
              <div>
                <p className="font-semibold">Connect to record this</p>
                <p className="mt-1 text-xs leading-relaxed text-mist-500">
                  Your own wallet signs the submission on Avalanche — that&rsquo;s what
                  makes it yours. Once connected, we&rsquo;ll continue right where you
                  left off.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close"
                onClick={() => {
                  setShowConnect(false);
                  setPendingSubmit(false);
                }}
                className="shrink-0 text-mist-500 transition hover:text-mist-300"
              >
                ✕
              </button>
            </div>
            <SignIn />
          </div>
        </div>
      ) : null}

      {settingUp ? (
        <p className="text-center text-xs text-mist-500">
          Your account is being created on Avalanche — this happens once, on your first
          activity. We&rsquo;ll send your submission the moment it&rsquo;s ready.
        </p>
      ) : signing ? (
        <p className="text-center text-xs text-mist-500">
          Approve the request in your wallet. Nothing is written to Avalanche until you
          sign — once you do, this becomes your own transaction, and gas is covered.
        </p>
      ) : confirming ? (
        <p className="text-center text-xs text-mist-500">
          Signed. Your transaction is with Avalanche now — usually a few seconds.
        </p>
      ) : waitingChain ? (
        <p className="text-center text-xs text-mist-500">
          Your account&rsquo;s first transaction includes setting the account up
          on-chain, which can take a couple of minutes. Leave this page open —
          we&rsquo;ll pick it up the moment it lands.
        </p>
      ) : null}

      <Card className="bg-ink-850/60">
        <p className="text-xs leading-relaxed text-mist-500">
          Your proof stays with the business. Only their approval is written to Avalanche —
          that&rsquo;s what makes your reward real and impossible to quietly take back.
        </p>
      </Card>
      </div>
    </form>
  );
}

function EngagementOption({
  type,
  active,
  onSelect,
}: {
  type: EngagementType;
  active: boolean;
  onSelect: () => void;
}) {
  return (
    <label
      className={`flex min-w-0 cursor-pointer flex-col gap-3 rounded-xl border p-4 transition sm:flex-row sm:items-center ${
        active
          ? "border-crimson-500 bg-crimson-500/10"
          : "border-ink-700 bg-ink-850 hover:border-ink-600"
      }`}
    >
      <input
        type="radio"
        name="engagementType"
        value={type.id}
        checked={active}
        onChange={onSelect}
        className="sr-only"
      />
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-ink-700 text-lg">
          {type.icon}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block break-words text-sm font-semibold leading-snug">{type.label}</span>
          {type.blurb ? (
            <span className="mt-1 block break-words text-xs leading-relaxed text-mist-500">
              {type.blurb}
            </span>
          ) : null}
        </span>
      </div>
      <div className="flex shrink-0 items-center justify-between gap-3 sm:flex-col sm:justify-center sm:gap-2">
        <span className="rounded-full border border-ink-600 px-2.5 py-0.5 text-[11px] tabular-nums text-mist-400">
          +{type.weight}
        </span>
        <span
          className={`size-5 shrink-0 rounded-full border-2 ${
            active ? "border-crimson-500 bg-crimson-500" : "border-ink-500"
          }`}
          aria-hidden
        />
      </div>
    </label>
  );
}

/**
 * A load that failed, said as a load that failed, with the one action that can fix it.
 * The alternative the page used to offer — an empty state describing the business as
 * having set nothing up — blamed the business for our network and left the member with
 * nothing to press.
 */
function CouldntLoad({
  title,
  message,
  onRetry,
}: {
  title: string;
  message: string;
  onRetry: () => void;
}) {
  return (
    <div className="mx-auto max-w-md space-y-4 py-24 text-center">
      <p className="text-sm font-semibold text-mist-100">{title}</p>
      <p className="text-sm text-mist-500">{message}</p>
      <p className="text-sm text-mist-500">
        Check your connection and try again — this is our side, not theirs.
      </p>
      <Button type="button" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

function noteHint(type: EngagementType | null) {
  switch (type?.proofKind) {
    case "x_link":
      return "e.g. Posted about the Founding 20 launch, tagged the studio — 40 likes so far";
    case "social_link":
      return "e.g. Reel of Tuesday's class with the studio tagged in the caption";
    case "screenshot":
      return "e.g. WhatsApp status about the open day, kept up the full 24 hours";
    case "referral_code":
      return "e.g. Signed up Wanjiku from my campus club with my share link";
    default:
      return "e.g. Brought 12 people from my campus club to the open day";
  }
}

function proofBlurb(type: EngagementType) {
  switch (type.proofKind) {
    case "x_link":
      return "Paste the link to your post on X.";
    case "social_link":
      return "Paste the link to your Instagram, TikTok or Facebook post.";
    case "screenshot":
      return "Snap or upload a photo — a receipt, the items you bought, or your visit.";
    case "referral_code":
      return "Share your /s/ campaign link with them — tracking is automatic.";
    default:
      return "A post link, a photo, a screenshot — whatever shows it happened.";
  }
}
