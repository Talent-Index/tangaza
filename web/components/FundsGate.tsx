"use client";

import { useEffect, useRef, useState } from "react";
import { Card } from "@/components/ui";
import { formatAvax, type FundsGate as FundsGateState } from "@/lib/funds";
import { avaxLabel, MIN_ACTION_WEI } from "@/lib/gas";
import { IS_MAINNET } from "@/lib/rpc";

const FAUCET_URL = "https://core.app/tools/testnet-faucet/";
const CHAIN_LABEL = IS_MAINNET ? "Avalanche" : "Fuji";

type AutoFaucet =
  | { state: "requesting" }
  | { state: "dripped"; amountAvax: string }
  | { state: "later" }
  | { state: "busy" }
  | { state: "manual" };

/**
 * Asks the in-app faucet to top up the acting address, once, the moment the gate
 * shows. "requesting" is the initial state on purpose: most people will never see
 * the manual instructions, so the first paint says "we're setting you up", and only
 * a refusal (faucet off, dry, already funded once) downgrades to the Core-faucet
 * card. The gate's own 6-second polling notices the drip landing; refresh() just
 * shortens the wait.
 *
 * "later" and "busy" exist because a daily cap is not the same answer as "no drip is
 * coming" — and the faucet's two caps are not the same answer as each other, which is
 * why lib/faucet.ts reports them as different reasons. "later" is the per-IP cap:
 * everyone signing up on one gym's WiFi shares an IP, so a member can be refused for a
 * reason that waiting or moving to mobile data really does fix. "busy" is the global
 * cap: the day's entire budget is spent, so nothing about this reader's connection is
 * the problem and no change of network can help. Collapsing either into the exchange
 * instructions sends someone who only had to wait off to buy AVAX; collapsing "busy"
 * into "later" tells them to go and find another network for a problem that was never
 * theirs.
 */
function useAutoFaucet(funds: FundsGateState): AutoFaucet {
  const [result, setResult] = useState<AutoFaucet>({ state: "requesting" });
  const askedFor = useRef<string | null>(null);

  const address = funds.entries[0]?.address;
  // Ask against the faucet's own floor, not this screen's requirement. An approver
  // gating on a twenty-entry batch needs far more than a drip, and asking anyway
  // would narrate "setting you up" at a funded wallet before refusing it as
  // already-funded a second later.
  const shouldAsk = !funds.loading && funds.totalWei < MIN_ACTION_WEI && Boolean(address);

  useEffect(() => {
    if (!shouldAsk || !address || askedFor.current === address) return;
    askedFor.current = address;

    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/faucet", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ address }),
        });
        const data = (await res.json()) as {
          ok?: boolean;
          amountAvax?: string;
          reason?: string;
        };
        if (cancelled) return;
        if (data.ok) {
          setResult({ state: "dripped", amountAvax: data.amountAvax ?? "" });
          funds.refresh();
        } else if (data.reason === "rate-limited") {
          setResult({ state: "later" });
        } else if (data.reason === "faucet-busy") {
          setResult({ state: "busy" });
        } else {
          // unavailable / already-funded / already-dripped, and anything a future
          // version of the route invents: no drip is coming, so show the manual card
          // rather than promising a wait that will not end.
          setResult({ state: "manual" });
        }
      } catch {
        if (!cancelled) setResult({ state: "manual" });
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldAsk, address]);

  return result;
}

/**
 * What someone who cannot pay for the transaction in front of them sees instead of a
 * dead button.
 *
 * First it tries to make the problem disappear: the in-app faucet drips a little AVAX
 * to the address automatically, and the card just narrates that. Only when no drip is
 * coming does it fall back to saying the three things that matter: how much is
 * needed, exactly which address to fund, and where the faucet is — then keeps
 * checking on its own so the moment AVAX lands, the notice disappears and the button
 * wakes up without a reload.
 *
 * The amount comes from the gate rather than from a constant, because the gate was
 * handed this screen's actual cost. An approval queue asks for more than a submission
 * does, and naming the floor at an approver would send them to fund a wallet that
 * still could not approve.
 */
export function FundsNotice({ funds }: { funds: FundsGateState }) {
  const faucet = useAutoFaucet(funds);
  const requiredAvax = avaxLabel(funds.requiredWei);

  if (funds.loading || funds.ok) return null;

  // While the balance is still under the faucet's floor a drip is the whole story;
  // once it lands and the screen needs more than a drip, fall through to the card
  // that names the real number.
  if (
    funds.totalWei < MIN_ACTION_WEI &&
    (faucet.state === "requesting" || faucet.state === "dripped")
  ) {
    return (
      <Card className="space-y-2">
        <p className="text-sm font-semibold">
          <span className="mr-2 inline-block h-2 w-2 animate-pulse rounded-full bg-crimson-300 align-middle" />
          {faucet.state === "dripped" ? "Almost there…" : "Setting up your account…"}
        </p>
        <p className="text-xs leading-relaxed text-mist-500">
          {faucet.state === "dripped"
            ? `You've been topped up with ${faucet.amountAvax || "a little"} AVAX, on us, to
               cover transaction fees. This page updates itself in a moment.`
            : `We're sending you a little AVAX, on us, to cover transaction fees —
               nothing to do on your side, this takes a few seconds.`}
        </p>
      </Card>
    );
  }

  const addressPhrase = funds.entries.length > 1 ? "either address below" : "this address";

  // The one instruction every branch of the card below ends on, written once because it
  // has to hold for both audiences. FundsNotice is rendered on /submit, where the reader
  // is a member, and on /org, where the reader is the person running the campaign — so
  // it cannot say "ask whoever runs the campaign" flatly, which on /org tells a
  // front-desk approver to go and ask themselves.
  const fundByHand = IS_MAINNET ? (
    <>
      add AVAX (Avalanche C-Chain) to {addressPhrase} from an exchange or another
      wallet, or ask whoever set this campaign up to do it if that is not you
    </>
  ) : (
    <>
      grab free testnet AVAX from the{" "}
      <a
        href={FAUCET_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="text-crimson-300 underline underline-offset-4 hover:text-crimson-400"
      >
        Core faucet
      </a>{" "}
      (pick <span className="text-mist-300">Avalanche Fuji C-Chain</span>) and send it
      to {addressPhrase}
    </>
  );

  return (
    <Card className="space-y-3 border-amber-500/30 bg-amber-500/5">
      <p className="text-sm font-semibold">
        You need {requiredAvax} AVAX on {CHAIN_LABEL} to do this
      </p>
      <p className="text-xs leading-relaxed text-mist-500">
        Avalanche sets this much aside before it will accept the transaction you are
        about to sign, and refunds whatever the transaction does not use. The fee
        itself is a small part of that, so most of this stays in your wallet for the
        next one.{" "}
        {faucet.state === "later" ? (
          <>
            We top accounts up for free, but today&apos;s top-ups from this internet
            connection are used up — everyone signing in on the same WiFi shares that
            count. Try again in a few hours, or on mobile data, and it will go through.
            To send this now, {fundByHand}.
          </>
        ) : faucet.state === "busy" ? (
          <>
            We top accounts up for free, but the whole day&apos;s free top-ups are gone.
            That is across everyone, not just this connection, so switching networks
            will not help — they reset tomorrow. To send this now, {fundByHand}.
          </>
        ) : (
          <>You can {fundByHand}.</>
        )}{" "}
        This page re-checks by itself.
      </p>
      <ul className="space-y-2">
        {funds.entries.map((entry) => (
          <li
            key={entry.address}
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-ink-700 bg-ink-850 px-3 py-2"
          >
            <span className="min-w-0">
              <span className="block text-[11px] uppercase tracking-[0.12em] text-mist-500">
                {entry.label}
              </span>
              <code className="tabular block truncate text-xs text-mist-300">
                {entry.address}
              </code>
            </span>
            <span className="tabular shrink-0 text-xs text-mist-400">
              {formatAvax(entry.wei)} AVAX
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}
