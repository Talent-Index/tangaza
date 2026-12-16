"use client";

import { OrgShell, useOrgAccessContext } from "@/components/org/Shell";
import { LiabilityChart } from "@/components/org/LiabilityChart";
import { CampaignLiability } from "@/components/org/CampaignLiability";
import {
  Card,
  ConfigWarning,
  ErrorNote,
  FlatStat,
  Pill,
  SectionTitle,
  Spinner,
  StatRow,
} from "@/components/ui";
import { isConfigured } from "@/lib/client";
import { kes, kesLabel } from "@/lib/format";
import { useOrg, useOrgLedger } from "@/lib/hooks";

/* ------------------------------------------------------------------ screen 8 */

export default function OrgLiabilityPage() {
  return (
    <OrgShell>
      <Liability />
    </OrgShell>
  );
}

function Liability() {
  const { orgId, orgName } = useOrgAccessContext();
  const org = useOrg(orgId);
  const ledger = useOrgLedger(orgId);

  if (!isConfigured) return <ConfigWarning />;
  if (org.error) return <ErrorNote>{org.error}</ErrorNote>;

  if (!org.data) {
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
  const headroom = cap - issued;

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-black">Liability</h1>
        <p className="mt-1 text-sm text-mist-500">
          What {orgName || org.data.name} owes the people who took part — tracked against what
          each campaign promised, plus the on-chain budget that can never move.
        </p>
      </div>

      <section>
        <SectionTitle>By campaign</SectionTitle>
        <CampaignLiability orgId={orgId} />
      </section>

      <div className="border-t border-ink-700" />

      <div>
        <h2 className="text-lg font-bold">On-chain reward budget</h2>
        <p className="mt-1 text-sm text-mist-500">
          The KES credits minted on Avalanche for approved activity, against the target
          you set at registration.
        </p>
      </div>

      {/* The on-chain figures: budget, committed, settled. */}
      <div className="flex flex-wrap items-start justify-between gap-6">
        <div>
          <p className="font-mono text-xs font-medium uppercase tracking-[0.14em] text-mist-500">
            Outstanding on-chain liability
          </p>
          {/* Proportional figures, not tabular — this is a display number. */}
          <p className="mt-2 text-6xl font-black leading-none text-mist-100">
            {kesLabel(outstanding)}
          </p>
          <p className="mt-3 text-sm text-mist-500">
            {kes(issued)} committed − {kes(redeemed)} already paid out
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          <Pill tone={headroom > 0 ? "good" : "bad"}>
            {headroom > 0 ? `${kesLabel(headroom)} still available` : "Target reached"}
          </Pill>
          {ledger.data?.exhausted ? (
            <Pill tone="warn">Target reached — new rewards have stopped</Pill>
          ) : null}
        </div>
      </div>

      <StatRow cols={3}>
        <FlatStat
          label="Most you'll ever give"
          value={kesLabel(cap)}
          hint="Set once on-chain. Can never be raised."
        />
        <FlatStat
          label="Committed"
          value={kesLabel(issued)}
          hint="Rewards given to ambassadors"
          tone="crimson"
        />
        <FlatStat
          label="Settled"
          value={kesLabel(redeemed)}
          hint="Claimed and delivered"
          tone="jade"
        />
      </StatRow>

      <section>
        <SectionTitle
          action={ledger.data?.partial ? <Pill tone="warn">Recent activity only</Pill> : null}
        >
          Liability over time
        </SectionTitle>
        <Card>
          {ledger.loading && !ledger.data ? (
            <div className="grid place-items-center py-24">
              <Spinner className="size-6" />
            </div>
          ) : ledger.error ? (
            <ErrorNote>{ledger.error}</ErrorNote>
          ) : (
            <>
              {/*
                A truncated event scan does not draw a shorter line, it draws a lower one.
                When the indexed path is down, lib/events.ts falls back to walking blocks
                and reaches back only ~28 hours; this curve is a running total accumulated
                from zero over whatever events that walk returned, so it opens near zero
                outstanding and renders a business that owes hundreds of thousands as
                owing nothing. An owner reading that would conclude their liability had
                been settled. The stat above it is read from the contract's own
                issuedKES/redeemedKES and stays correct, which is what this note points at.
              */}
              {ledger.data?.partial ? (
                <p className="mb-4 rounded-xl border border-amber-glow/40 bg-amber-glow/5 px-3 py-2 text-sm text-mist-400">
                  <span className="font-semibold text-amber-glow">
                    Showing about the last day only.
                  </span>{" "}
                  Avalanche&apos;s history service is not answering, so this chart was
                  rebuilt by reading recent blocks and it starts counting from zero
                  part-way through your campaign — the line is lower than your real
                  liability. The outstanding figure above comes straight from the contract
                  and is correct. The full curve comes back on its own.
                </p>
              ) : null}
              <LiabilityChart points={ledger.data?.points ?? []} capKES={cap} />
            </>
          )}
        </Card>
      </section>

      <section className="grid gap-8 border-t border-ink-700 pt-6 md:grid-cols-2">
        <div>
          <h2 className="font-semibold">Why this can only shrink</h2>
          <p className="mt-2 text-sm leading-relaxed text-mist-400">
            A reward exists only because you approved a real activity, and it is worth a
            fixed {kesLabel(500)}. When an ambassador claims it, the reward is burned and{" "}
            <span className="text-mist-200">settled</span> goes up by the same amount — so
            outstanding falls. Nothing in the contract can mint a reward without an
            approval, and nothing can un-burn a claimed one.
          </p>
        </div>

        <div>
          <h2 className="font-semibold">Why the cap can never move</h2>
          <p className="mt-2 text-sm leading-relaxed text-mist-400">
            <span className="text-mist-200">{kesLabel(cap)}</span> was written when{" "}
            {orgName || org.data.name} registered. The contract exposes no function that writes it
            again — not for the owner, not for you. At the cap, approvals still record
            advocacy on-chain, but no new reward is minted.
          </p>
        </div>
      </section>
    </div>
  );
}
