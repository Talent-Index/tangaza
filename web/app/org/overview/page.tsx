"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useActiveAccount } from "thirdweb/react";
import { OrgShell, useIsApprover, useOrgAccessContext } from "@/components/org/Shell";
import { GoalProgress } from "@/components/goal/GoalProgress";
import { useToast } from "@/components/toast";
import { Button, ConfigWarning, ErrorNote, Pill, Spinner } from "@/components/ui";
import { isConfigured } from "@/lib/client";
import { advocateName, kes, kesLabel, shortAddress, timeAgo } from "@/lib/format";
import { isCampaignLive } from "@/lib/campaigns";
import {
  useAdvocateLabels,
  useCampaigns,
  useOrg,
  useOrgLedger,
  useRewardLedger,
  type Campaign,
} from "@/lib/hooks";
import { currencySymbol, describeRewardRule, goalMeta } from "@/lib/types";
import { FundingOverviewLink } from "@/components/payments/FundingScreen";
import { ORG_ACTIONS, signOrgAction } from "@/lib/org-action";

/* ------------------------------------------------------------------ screen 7 */

export default function OrgOverviewPage() {
  return (
    <OrgShell>
      <Overview />
    </OrgShell>
  );
}

/** The business name, editable in place by the approver (off-chain display override). */
function EditableOrgName({
  orgId,
  fallback,
  canEdit,
  account,
  onSaved,
}: {
  orgId: string;
  fallback: string;
  canEdit: boolean;
  account: { address: string; signMessage: (a: { message: string }) => Promise<string> } | null;
  onSaved: () => void;
}) {
  const [name, setName] = useState<string>(fallback);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const { success, error: toastError } = useToast();

  // The shell owns the display name (so Account & settings, Campaigns, etc. agree);
  // mirror it here and tell the shell to refetch after a rename.
  useEffect(() => setName(fallback), [fallback]);

  async function save() {
    const next = draft.trim();
    if (!next || next === name) {
      setEditing(false);
      return;
    }
    setSaving(true);
    try {
      if (!account) throw new Error("Connect your approver wallet first");
      const auth = await signOrgAction(account, orgId, ORG_ACTIONS.orgRename);
      const res = await fetch("/api/org", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orgId, name: next, ...auth }),
      });
      const json = (await res.json()) as { error?: string; displayName?: string };
      if (!res.ok) throw new Error(json.error ?? "Could not rename");
      setName(json.displayName ?? next);
      setEditing(false);
      onSaved();
      success("Business name updated");
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Could not rename");
    } finally {
      setSaving(false);
    }
  }

  if (editing) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <input
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") save();
            if (e.key === "Escape") setEditing(false);
          }}
          className="rounded-lg border border-ink-700 bg-ink-850 px-3 py-1.5 text-2xl font-black outline-none focus:border-crimson-500"
        />
        <Button type="button" onClick={save} disabled={saving}>
          {saving ? "…" : "Save"}
        </Button>
        <button
          type="button"
          onClick={() => setEditing(false)}
          className="text-xs text-mist-500 underline underline-offset-4 hover:text-mist-300"
        >
          Cancel
        </button>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2">
      <p className="truncate text-base font-bold">{name}</p>
      {canEdit ? (
        <button
          type="button"
          onClick={() => {
            setDraft(name);
            setEditing(true);
          }}
          aria-label="Edit business name"
          className="shrink-0 text-sm text-mist-500 transition hover:text-crimson-300"
        >
          ✎
        </button>
      ) : null}
    </div>
  );
}

/**
 * What a count of rewards is worth in money, when the campaign's reward has an amount in
 * a currency. A discount is a percentage off a sale rather than a sum the business hands
 * over, so it has no cash value here — the same rule the liability table applies, so the
 * two pages cannot disagree about what a campaign costs.
 */
function rewardValue(
  campaign: Campaign,
  count: number
): { currency: string; amount: number } | null {
  if (campaign.rewardAmount == null || campaign.rewardKind === "discount" || !count) return null;
  return { currency: campaign.rewardCurrency ?? "KES", amount: campaign.rewardAmount * count };
}

function sumByCurrency(items: Array<{ currency: string; amount: number } | null>) {
  const out = new Map<string, number>();
  for (const v of items) if (v) out.set(v.currency, (out.get(v.currency) ?? 0) + v.amount);
  return [...out.entries()];
}

const money = (currency: string, amount: number) =>
  `${currencySymbol(currency)}${amount.toLocaleString("en-GB")}`.trim();

/** "KSh 4,500 + $20" — campaigns may each price their reward in their own currency. */
const moneyList = (totals: Array<[string, number]>) =>
  totals.map(([currency, amount]) => money(currency, amount)).join(" + ");

function Overview() {
  const { orgId, orgName, refreshOrgName } = useOrgAccessContext();
  const isApprover = useIsApprover();
  const account = useActiveAccount();
  const org = useOrg(orgId);
  const ledger = useOrgLedger(orgId);
  const labels = useAdvocateLabels(orgId);
  const campaigns = useCampaigns(orgId);
  const rewards = useRewardLedger(orgId);

  // Real name if they ever submitted through the app; pseudonym otherwise.
  const nameOf = (address: string) =>
    labels.get(address.toLowerCase()) ?? advocateName(address);

  if (!isConfigured) return <ConfigWarning />;

  // useOrg keeps the previous answer across a failed refetch on purpose (lib/hooks.ts), and
  // lib/funds.ts holds the last balance through a transient RPC failure for the same reason:
  // the public Avalanche RPC rate-limits without warning, and one 429 mid-review used to
  // replace a populated dashboard with a bare error string. Only show the error on its own
  // when there is nothing to show instead; otherwise keep the numbers and mark them stale.
  if (!org.data) {
    if (org.error) return <ErrorNote>{org.error}</ErrorNote>;
    return (
      <div className="grid place-items-center py-32">
        <Spinner className="size-6" />
      </div>
    );
  }

  const cap = Number(org.data.emissionCapKES);
  const issued = Number(org.data.issuedKES);
  const redeemed = Number(org.data.redeemedKES);
  const outstanding = issued - redeemed;
  const activities = Number(org.data.approvedActivities);
  const advocates = ledger.data?.leaderboard.length ?? 0;

  const started = activities > 0;
  const capPct = cap > 0 ? Math.min(100, (issued / cap) * 100) : 0;
  const recent = ledger.data?.recent ?? [];
  const top = ledger.data?.leaderboard ?? [];

  // The money tiles are the reward the business chose, not the contract's credit ledger.
  // issuedKES only moves when one ambassador crosses a twenty-approval milestone, and then
  // by a fixed KES 500 — in a two-week pilot where fifty members each bring a friend nobody
  // gets near that, so the tiles used to read KES 0 while the gym had already handed over a
  // dozen free weeks. The reward ledger knows what each campaign promised, who earned it,
  // what was handed over and what is still owed.
  const rewardRows = rewards.data?.ledger.filter((l) => l.campaign.rewardKind) ?? [];
  const pricedRows = rewardRows.filter((l) => rewardValue(l.campaign, 1));
  const inKindRows = rewardRows.filter((l) => !rewardValue(l.campaign, 1));
  const givenValue = sumByCurrency(rewardRows.map((l) => rewardValue(l.campaign, l.given)));
  const owedValue = sumByCurrency(rewardRows.map((l) => rewardValue(l.campaign, l.owed)));
  const earnedValue = sumByCurrency(rewardRows.map((l) => rewardValue(l.campaign, l.earned)));
  const givenCount = rewardRows.reduce((n, l) => n + l.given, 0);
  const owedCount = rewardRows.reduce((n, l) => n + l.owed, 0);

  // A T-shirt or a free week has no cash figure, so it contributes nothing to the sums
  // above. Count those separately: a business running one cash campaign and one shirt
  // campaign used to see only the cash, and the shirts it had actually handed over — a
  // real cost, and a real promise when owed — disappeared from the page entirely.
  const givenInKind = inKindRows.reduce((n, l) => n + l.given, 0);
  const owedInKind = inKindRows.reduce((n, l) => n + l.owed, 0);

  // Only approvals under a campaign whose reward has a cash amount belong in the divisor;
  // folding in approvals from a campaign that pays a T-shirt would make cash campaigns look
  // cheaper than they are. The divisor is per currency as well: with a KES campaign and a
  // USD campaign running together, dividing the KES total by every priced approval in both
  // understated each figure by the share of approvals belonging to the other currency.
  const approvedByCurrency = new Map<string, number>();
  for (const l of pricedRows) {
    const currency = l.campaign.rewardCurrency ?? "KES";
    approvedByCurrency.set(
      currency,
      (approvedByCurrency.get(currency) ?? 0) + l.campaign.approvedCount
    );
  }
  const pricedApproved = pricedRows.reduce((n, l) => n + l.campaign.approvedCount, 0);
  const costPerActivity = earnedValue.flatMap(([currency, amount]): Array<[string, number]> => {
    const approved = approvedByCurrency.get(currency) ?? 0;
    return approved > 0 ? [[currency, Math.round(amount / approved)]] : [];
  });

  // A campaign with no reward set and a campaign whose reward costs nothing both print
  // KES 0, and they mean opposite things — so count the campaigns that have approvals but
  // no priced reward and say which case this is instead of showing a zero. These come off
  // the reward ledger rather than the campaigns read: the ledger already carries every
  // campaign, and deriving them from a second fetch meant a failed /api/campaigns read
  // quietly turned "two campaigns pay a T-shirt" into "no reward set yet".
  const earningRows = (rewards.data?.ledger ?? []).filter((l) => l.campaign.approvedCount > 0);
  const unconfigured = earningRows.filter((l) => !l.campaign.rewardKind).length;
  const inKind = earningRows.filter((l) => l.campaign.rewardKind && !rewardValue(l.campaign, 1)).length;

  // A priced reward nobody has reached yet is not an unpriced reward, and the two used to
  // print the same sentence. rewardValue returns null at a count of zero, so a campaign
  // paying KES 2,000 at five approvals shows no earned value for its first four — the
  // normal state of a pilot's first fortnight — and the owner who had configured the
  // reward was told they had not. Name the rule that has not been met instead.
  const awaitingRule =
    pricedRows.length === 1
      ? describeRewardRule(pricedRows[0].campaign.rewardThreshold, pricedRows[0].campaign.rewardRepeats)
      : null;

  // A failed rewards read must not read as "you have given nothing": say it is unavailable.
  const rewardsBroken = Boolean(rewards.error) && !rewards.data;
  const rewardsLoading = rewards.loading && !rewards.data;
  // A refetch that fails over numbers already on screen is the other half of the same
  // problem: the three money tiles would keep rendering a figure that is now minutes old
  // with nothing saying so, while the panels below each carry a stale note.
  const rewardsStale = rewards.data ? rewards.error : null;

  const costHint = rewardsLoading
    ? "Reward figures are still loading."
    : rewardsBroken
      ? "The reward figures could not be read just now."
      : costPerActivity.length
        ? approvedByCurrency.size === 1
          ? `Across ${kes(pricedApproved)} approved action${pricedApproved === 1 ? "" : "s"} on campaigns with a reward amount.`
          : "Each figure is that currency's reward total over the approved actions on its own campaigns."
        : pricedApproved > 0
          ? awaitingRule
            ? `Your reward pays ${awaitingRule}, so a cost appears once someone gets there.`
            : "Your rewards have amounts set; a cost appears once someone reaches a campaign's threshold."
          : "Put an amount on a campaign's reward to see this.";

  // Each ambassador's reward in money, from the campaigns they earned under. The old column
  // multiplied on-chain credits by KES 500, so it printed KES 0 next to someone the gym had
  // already paid.
  const earnedByAdvocate = new Map<string, Map<string, number>>();
  for (const row of rewardRows) {
    for (const person of row.people) {
      const value = rewardValue(row.campaign, person.earned);
      if (!value) continue;
      const key = person.advocate.toLowerCase();
      const totals = earnedByAdvocate.get(key) ?? new Map<string, number>();
      totals.set(value.currency, (totals.get(value.currency) ?? 0) + value.amount);
      earnedByAdvocate.set(key, totals);
    }
  }
  const earnedBy = (address: string) => [...(earnedByAdvocate.get(address.toLowerCase()) ?? [])];

  const gridBg = {
    backgroundImage:
      "linear-gradient(color-mix(in srgb, var(--color-ink-600) 22%, transparent) 1px, transparent 1px), linear-gradient(90deg, color-mix(in srgb, var(--color-ink-600) 22%, transparent) 1px, transparent 1px)",
    backgroundSize: "28px 28px",
  } as React.CSSProperties;

  return (
    <div className="space-y-8">
      {/* Workspace band */}
      <section className="relative isolate -mt-6 pb-10 pt-8 sm:-mt-8 sm:pt-12">
        <div
          aria-hidden
          className="absolute inset-y-0 left-1/2 -z-10 w-screen -translate-x-1/2 border-b border-ink-700 bg-ink-800/50"
          style={gridBg}
        />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="font-mono text-[11px] font-semibold uppercase tracking-[0.2em] text-crimson-500">
            Business workspace
          </p>
          <Pill tone={org.data.active ? "good" : "warn"}>
            {org.data.active ? "Accepting approvals" : "Paused"}
          </Pill>
        </div>
        {org.error ? (
          <StaleNote>
            These figures are the last ones that came back. The newest read failed ({org.error}) —
            it retries every few seconds.
          </StaleNote>
        ) : null}
        <div className="mt-3">
          <EditableOrgName
            orgId={String(orgId)}
            fallback={orgName || org.data.name}
            canEdit={isApprover}
            account={account ?? null}
            onSaved={refreshOrgName}
          />
        </div>

        <GoalCard campaigns={campaigns.data} loading={campaigns.loading} />

        <h1 className="poster mt-10 max-w-3xl text-4xl sm:text-5xl">
          See who brought you customers.
        </h1>
        <p className="mt-3 max-w-xl text-sm leading-relaxed text-mist-400 sm:text-base">
          Approved customers, rewards you have given, and what you still owe. Set a target.
          When you hit it, you decide the reward.
        </p>
        <div className="mt-6">
          <FundingOverviewLink orgId={String(orgId)} />
        </div>

        <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <OverviewStat
            label="Approved activities"
            value={started ? kes(activities) : "No approved activity yet"}
            hint={
              !started
                ? "Verified actions appear here."
                : !ledger.data
                  ? ledger.error
                    ? "Ambassador count unavailable right now."
                    : "Counting ambassadors…"
                  : // A truncated replay only saw the most recent stretch of blocks, so an
                    // ambassador whose only approvals are older than that is missing from the
                    // count. "At least" keeps the figure true instead of quietly shrinking the
                    // business's team.
                    `${ledger.data.partial ? "At least " : ""}${advocates} ambassador${advocates === 1 ? "" : "s"} taking part`
            }
          />
          <OverviewStat
            label="Rewards given"
            value={
              rewardsBroken
                ? "Unavailable right now"
                : rewardsLoading
                  ? "…"
                  : givenValue.length
                    ? givenInKind > 0
                      ? `${moneyList(givenValue)} + ${givenInKind} in kind`
                      : moneyList(givenValue)
                    : givenCount > 0
                      ? `${givenCount} reward${givenCount === 1 ? "" : "s"} handed over`
                      : unconfigured > 0 && rewardRows.length === 0
                        ? "No reward set yet"
                        : "Nothing given yet"
            }
            hint={
              unconfigured > 0
                ? `${unconfigured} campaign${unconfigured === 1 ? " has" : "s have"} approvals but no reward set.`
                : "What you have marked as handed over."
            }
          />
          <OverviewStat
            label="Outstanding liability"
            value={
              rewardsBroken
                ? "Unavailable right now"
                : rewardsLoading
                  ? "…"
                  : owedValue.length
                    ? owedInKind > 0
                      ? `${moneyList(owedValue)} + ${owedInKind} in kind`
                      : moneyList(owedValue)
                    : owedCount > 0
                      ? `${owedCount} reward${owedCount === 1 ? "" : "s"} owed`
                      : "No liability yet"
            }
            hint="Earned by your ambassadors, not yet handed over."
          />
          <OverviewStat
            label="Cost per activity"
            value={
              rewardsBroken
                ? "Unavailable right now"
                : rewardsLoading
                  ? "…"
                  : costPerActivity.length
                    ? moneyList(costPerActivity)
                    : !started
                      ? "Available after approval"
                      : pricedApproved > 0
                        ? "Nothing earned yet"
                        : inKind > 0
                          ? "Reward has no cash amount"
                          : "No reward set yet"
            }
            hint={costHint}
          />
        </div>
        {rewardsStale ? (
          <StaleNote>
            The reward figures above are the last ones that came back. The newest read failed
            ({rewardsStale}) — it retries every few seconds, so a reward you have just marked as
            handed over may not be counted in them yet.
          </StaleNote>
        ) : null}
      </section>

      {/* Budget + what happens next */}
      <section className="grid gap-5 lg:grid-cols-[1.15fr_1fr]">
        <div className="rounded-2xl border border-ink-700 bg-ink-850 p-6 sm:p-7">
          <div className="flex items-start justify-between gap-3">
            <p className="font-mono text-[11px] font-semibold uppercase tracking-[0.18em] text-gold-text">
              Your target
            </p>
          </div>
          <h2 className="mt-3 text-xl font-bold tracking-tight sm:text-2xl">
            Set a target. When you hit it, you decide the reward.
          </h2>
          <p className="mt-3 text-sm leading-relaxed text-mist-400 sm:text-base">
            {started
              ? "The bar below tracks the milestone credits the contract has minted against your cap — not the reward you chose. What you have given and what you still owe are the tiles above, in full on the liability page."
              : "Until a campaign begins, there is nothing to give yet."}
          </p>
          {/*
           * This bar is the on-chain credit cap, not the reward tiles above it. Credits mint
           * at a fixed KES 500 when one ambassador reaches a milestone, so calling it
           * "rewards given" invited the owner to read it as the perks they handed over and
           * then wonder why the two disagreed. /org/liability explains the credit model.
           */}
          <div className="mt-6 flex items-center justify-between text-sm font-semibold">
            <span>Milestone credits issued</span>
            <span className="tabular text-mist-400">
              {cap > 0 ? `${kesLabel(cap)} cap` : "Not set"}
            </span>
          </div>
          <div className="mt-2 h-2.5 overflow-hidden rounded-full bg-ink-700/70">
            <div className="h-full rounded-full bg-crimson-500 transition-all" style={{ width: `${capPct}%` }} />
          </div>
          <p className="mt-2 text-xs text-mist-500">
            {kesLabel(issued)} issued · {kesLabel(outstanding)} unclaimed · separate from the
            reward you give yourself
          </p>
          <div className="mt-6 flex flex-wrap items-center gap-3">
            <Button href={started ? "/org/liability" : "/org/campaigns"}>
              {started ? "View liability" : "Create a campaign"}
            </Button>
            {/* Optional, quiet — but findable: credits, receipts and what campaigns cost. */}
            <Link
              href="/org/billing"
              className="text-sm font-medium text-mist-400 underline underline-offset-4 transition hover:text-mist-100"
            >
              Billing &amp; pricing →
            </Link>
          </div>
        </div>

        <div className="rounded-2xl border border-ink-700 bg-ink-850 p-6 sm:p-7">
          <p className="font-mono text-[11px] font-semibold uppercase tracking-[0.18em] text-crimson-500">
            A practical start
          </p>
          <h2 className="mt-3 text-xl font-bold tracking-tight sm:text-2xl">What happens next</h2>
          <ol className="mt-5 space-y-4 text-sm leading-relaxed text-mist-400">
            {[
              ["Create a campaign.", "Pick one action your team can recognise.", "/org/campaigns"],
              ["Invite ambassadors.", "Share it with regulars, guests, or your community.", "/org/campaigns"],
              ["Review approvals.", "Reward valid activity within your guardrails.", "/org"],
            ].map(([bold, rest, href], i) => (
              <li key={bold} className="flex items-start gap-3">
                <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-full bg-mist-100 text-xs font-bold text-ink-950">
                  {i + 1}
                </span>
                <span>
                  <Link href={href} className="font-semibold text-mist-100 hover:text-crimson-500">
                    {bold}
                  </Link>{" "}
                  {rest}
                </span>
              </li>
            ))}
          </ol>
        </div>
      </section>

      {/* Top advocates + recent activity */}
      <section className="grid gap-5 lg:grid-cols-2">
        <Panel title="Top ambassadors" icon="👥">
          {/*
           * The leaderboard is replayed from chain events, which can fail on its own while
           * the contract reads above still succeed. Saying "no one yet" in that state tells
           * a business its ambassadors are gone, so name the failure instead.
           */}
          {ledger.error && !ledger.data ? (
            <ErrorNote>{ledger.error}</ErrorNote>
          ) : ledger.loading && !ledger.data ? (
            <div className="grid place-items-center py-10">
              <Spinner />
            </div>
          ) : top.length === 0 ? (
            <DashedEmpty>Your most active ambassadors will appear after you approve someone.</DashedEmpty>
          ) : (
            <ul className="divide-y divide-ink-700">
              {top.slice(0, 5).map((row, i) => (
                <li key={row.address} className="flex items-center gap-3 py-3 text-sm">
                  <span className="grid size-6 place-items-center rounded-full bg-ink-700 text-[11px] text-mist-400">
                    {i + 1}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{nameOf(row.address)}</span>
                    <span className="block text-[11px] text-mist-500">{shortAddress(row.address)}</span>
                  </span>
                  <span className="tabular text-mist-400">{row.activities}</span>
                  <span className="tabular w-24 text-right font-semibold">
                    {moneyList(earnedBy(row.address)) || "—"}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {/*
           * The replay walks back from the newest block and stops at a lookback cap, because
           * the public Avalanche RPC only answers 100 blocks of eth_getLogs at a time and
           * scanning to the deploy block would take thousands of sequential calls. When it
           * stopped early these counts start part way through the campaign, which ranks an
           * ambassador who did all their work in month one below a newcomer — say so rather
           * than presenting a half-read history as the whole of it.
           */}
          {ledger.data?.partial ? (
            <StaleNote>
              Only the most recent stretch of chain history could be read, so these totals count
              from part way through your campaigns and earlier approvals are missing. The
              approvals page has every submission.
            </StaleNote>
          ) : null}
          {ledger.error && ledger.data ? (
            <StaleNote>
              This list is the last one that loaded; the newest read failed. It retries on its
              own.
            </StaleNote>
          ) : null}
        </Panel>

        <Panel title="Recent verified activity" icon="✓">
          {/*
           * Three states used to print the same sentence: still loading, failed to load, and
           * genuinely nothing approved. A business that reads "no verified activity yet"
           * while the event replay is merely slow or rate-limited concludes the product lost
           * its records, so each state now says what is actually true.
           */}
          {ledger.error && !ledger.data ? (
            <ErrorNote>{ledger.error}</ErrorNote>
          ) : ledger.loading && !ledger.data ? (
            <div className="grid place-items-center py-10">
              <Spinner />
            </div>
          ) : recent.length === 0 ? (
            <DashedEmpty>
              No verified activity yet. Approval records will appear here when your team
              reviews them.
            </DashedEmpty>
          ) : (
            <ul className="max-h-72 space-y-3 overflow-y-auto">
              {recent.map((event, i) => (
                <li key={i} className="flex items-start gap-3 text-sm">
                  <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-crimson-500" />
                  <span className="min-w-0 flex-1">
                    <span className="font-medium">{nameOf(event.advocate)}</span>{" "}
                    <span className="text-mist-500">
                      {event.kind === "approved"
                        ? "had an activity approved"
                        : event.kind === "earned"
                          ? `earned ${kesLabel(event.valueKES ?? 0)}`
                          : event.kind === "redeemed"
                            ? `claimed ${kesLabel(event.valueKES ?? 0)}`
                            : "reached the target"}
                    </span>
                    <span className="block text-[11px] text-mist-500">{timeAgo(event.timestamp)}</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
          {ledger.error && ledger.data ? (
            <StaleNote>
              This feed is the last one that loaded; the newest read failed. It retries on its
              own.
            </StaleNote>
          ) : null}
        </Panel>
      </section>
    </div>
  );
}

/**
 * The first thing on the page: what the business is trying to achieve and how far along
 * it is. Progress is approved actions under the campaign — not sales or revenue.
 */
function GoalCard({ campaigns, loading }: { campaigns: Campaign[] | null; loading: boolean }) {
  const shell = "mt-6 min-w-0 rounded-2xl border p-5 sm:p-6";
  const label =
    "font-mono text-[11px] font-semibold uppercase tracking-[0.18em] text-crimson-500";

  if (!campaigns) {
    return (
      <div className={`${shell} border-ink-700 bg-ink-850`}>
        <p className={label}>Your goal</p>
        <div className="mt-4 grid place-items-center py-2">
          {loading ? <Spinner /> : <p className="text-sm text-mist-500">Goals are unavailable right now.</p>}
        </div>
      </div>
    );
  }

  const live = campaigns.filter(isCampaignLive);
  const withGoal = live.filter((c) => c.goalTarget);
  const current = withGoal[0];

  if (!current) {
    const plain = live[0];
    return (
      <div className={`${shell} border-ink-700 bg-ink-850`}>
        <p className={label}>Your goal</p>
        <h2 className="mt-3 text-xl font-bold tracking-tight sm:text-2xl">Set your first goal</h2>
        <p className="mt-2 max-w-xl text-sm leading-relaxed text-mist-400">
          {plain
            ? `“${plain.title}” is running without a goal. Add one — launch a product, fill an event, grow a community — and watch approved actions add up toward it.`
            : "Tell us what you want to achieve — launch a product, fill an event, grow a community, get more bookings — and we’ll track the approved actions that get you there."}
        </p>
        <div className="mt-5">
          <Button href="/org/campaigns" className="w-full sm:w-auto">
            {plain ? "Add a goal" : "Set your first goal"}
          </Button>
        </div>
      </div>
    );
  }

  const more = withGoal.length - 1;
  const waiting = withGoal.reduce((n, c) => n + c.pendingCount, 0);
  return (
    <div className={`${shell} border-crimson-500/30 bg-crimson-500/5`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className={label}>Your goal</p>
        {current.goalType ? (
          <span className="text-xs text-mist-500">{goalMeta(current.goalType)?.label}</span>
        ) : null}
      </div>
      <h2 className="mt-3 break-words text-xl font-bold tracking-tight sm:text-2xl">{current.title}</h2>
      <GoalProgress campaign={current} showPending className="mt-4 max-w-xl" />
      <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:items-center">
        <Button href="/org/campaigns" className="w-full sm:w-auto">
          View campaign
        </Button>
        {waiting > 0 ? (
          <Button href="/org" variant="ghost" className="w-full sm:w-auto">
            Approve {waiting} waiting
          </Button>
        ) : null}
        {more > 0 ? (
          <span className="text-xs text-mist-500">
            +{more} more campaign{more === 1 ? "" : "s"} with a goal
          </span>
        ) : null}
      </div>
    </div>
  );
}

function OverviewStat({
  label,
  value,
  hint,
}: {
  label: string;
  value: React.ReactNode;
  hint: string;
}) {
  return (
    <div className="min-w-0 rounded-xl border border-ink-700 bg-ink-850 p-5 shadow-sm">
      <p className="font-mono text-[10px] font-medium uppercase tracking-[0.16em] text-mist-500">
        {label}
      </p>
      <p className="mt-4 text-lg font-bold leading-snug">{value}</p>
      <p className="mt-1.5 text-xs text-mist-500">{hint}</p>
    </div>
  );
}

function Panel({
  title,
  icon,
  children,
}: {
  title: string;
  icon: string;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-2xl border border-ink-700 bg-ink-850 p-6">
      <div className="flex items-center justify-between gap-3">
        <h2 className="font-bold">{title}</h2>
        <span className="text-teal-500" aria-hidden>
          {icon}
        </span>
      </div>
      <div className="mt-4">{children}</div>
    </div>
  );
}

/**
 * Numbers that are real but a moment old. Quieter than ErrorNote on purpose: the figures
 * beside it are still the business's own, and a red box over a working dashboard reads as
 * "your data is wrong" when the truth is only "we could not refresh just now".
 */
function StaleNote({ children }: { children: React.ReactNode }) {
  return (
    <p className="mt-3 rounded-lg border border-amber-glow/40 bg-amber-glow/5 px-3 py-2 text-xs leading-relaxed text-amber-glow">
      {children}
    </p>
  );
}

function DashedEmpty({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed border-ink-600 px-5 py-5 text-sm leading-relaxed text-mist-500">
      {children}
    </div>
  );
}
