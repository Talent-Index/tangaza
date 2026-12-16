"use client";

import { useEffect, useRef, useState } from "react";
import { Card } from "@/components/ui";
import { formatAvax, type FundsGate as FundsGateState } from "@/lib/funds";
import { avaxLabel, MIN_ACTION_WEI } from "@/lib/gas";
import { IS_MAINNET } from "@/lib/rpc";

const FAUCET_URL = "https://core.app/tools/testnet-faucet/";
const CHAIN_LABEL = IS_MAINNET ? "Avalanche" : "Fuji";

/**
 * The smallest top-up the in-app faucet will ever send, mirrored from lib/faucet.ts.
 *
 * That module is "server-only" and cannot be imported into a client component, so the
 * drip size cannot be read directly. It is derived there as twice the funds-gate floor
 * and FAUCET_DRIP_AVAX can raise it but, by construction, never lower it past the gate
 * — which makes the expression below a floor rather than the exact figure a given
 * deployment sends.
 *
 * Mirroring the floor is the safe direction, and that is the only reason it is
 * acceptable to mirror at all. The single thing this number decides is whether the card
 * is allowed to promise that a free top-up will unblock the reader. Understating the
 * drip understates the promise: the card names the shortfall instead of reassuring,
 * while the drip still lands and the gate's own polling still lifts the notice when it
 * does. Overstating it is the failure this guards against, and no env var can produce
 * it.
 */
const FAUCET_DRIP_FLOOR_WEI = MIN_ACTION_WEI * 2n;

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
 * to the address automatically, and the card just narrates that. When no drip is
 * coming — or when a drip could not be enough for this particular screen — it falls
 * back to saying the three things that matter: how much is needed, exactly which
 * address to fund, and where the faucet is — then keeps checking on its own so the
 * moment AVAX lands, the notice disappears and the button wakes up without a reload.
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

  /**
   * Is a free top-up even the answer for this reader?
   *
   * The faucet sends one fixed drip, once, sized against the submit floor. If this
   * balance plus that drip still falls short of what the screen in front of them is
   * about to reserve, there is no sequence of faucet events that unblocks them, and
   * every sentence below that leans on the faucet becomes a false promise.
   *
   * That is the normal case on /org, which gates on minApproveWei(1) — more than twice
   * the floor the drip is sized against. An approver holding nothing was shown "setting
   * you up", or "today's top-ups from this internet connection are used up… try again
   * in a few hours", waited, got a drip, and was still short, with the card still
   * telling them the wait was the fix. So this suppresses both the reassurance card and
   * the per-IP/global cap copy, and sends them straight to the real shortfall and how
   * to cover it.
   *
   * It stays true for the reader the faucet does clear — a member on /submit, whose
   * requirement is that same floor — which is why the cap copy is worth keeping rather
   * than deleting: for them, waiting a few hours or moving to mobile data really does
   * end with a working Send button.
   */
  const faucetCanClear = funds.totalWei + FAUCET_DRIP_FLOOR_WEI >= funds.requiredWei;

  // While the balance is still under the faucet's floor a drip is the whole story;
  // once it lands and the screen needs more than a drip, fall through to the card
  // that names the real number.
  if (
    faucetCanClear &&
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
        {faucetCanClear && faucet.state === "later" ? (
          <>
            We top accounts up for free, but today&apos;s top-ups from this internet
            connection are used up — everyone signing in on the same WiFi shares that
            count. Try again in a few hours, or on mobile data, and it will go through.
            To send this now, {fundByHand}.
          </>
        ) : faucetCanClear && faucet.state === "busy" ? (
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
