"use client";

import { useCallback, useEffect, useState } from "react";
import { useActiveAccount } from "thirdweb/react";
import { useToast } from "@/components/toast";
import { Button, ErrorNote, Spinner } from "@/components/ui";
import { CONTACT } from "@/lib/contact";
import { ORG_ACTIONS, signOrgAction } from "@/lib/org-action";

/**
 * Campaign-credit checkout. The first 2 campaigns are free; after that a campaign
 * costs a credit, bought against a reference code minted by the server (/api/billing).
 * Nothing here knows a price — every number is served.
 *
 * Two ways to pay, chosen by the server (billing.rails):
 *   MiniSend — the intent carries a hosted checkout link; the business pays by M-Pesa
 *   or USDC on MiniSend's page and the webhook unlocks this panel. The link outlives
 *   nothing: MiniSend sessions last 30 minutes, so an expired one is re-minted by the
 *   same signed POST that opened the checkout.
 *   Manual — exact amount + reference, so the panel's whole job is to make those two
 *   things impossible to get wrong: the amount is the headline, the code is one tap to
 *   copy, and "I've paid" opens WhatsApp with both prefilled.
 */

export interface BillingView {
  businessCode: string;
  campaignsCreated: number;
  credits: number;
  freeRemaining: number;
  nextPriceKes: number | null;
  nextPriceUsd: number | null;
  paymentRequired: boolean;
  pendingIntent: IntentView | null;
  receipts: IntentView[];
  /** Which payment rails the server has switched on. */
  rails: { minisend: boolean };
  /** A payment for one of this business's checkouts was seen and is being confirmed. */
  paymentReview?: { code: string };
}

export interface IntentView {
  code: string;
  credits: number;
  amountKes: number;
  /** The USD price the hosted checkout charges; null until a price is known. */
  amountUsd: number | null;
  status: string;
  matchedRef: string | null;
  expiresAt: string;
  createdAt: string;
  /** MiniSend hosted checkout, only while its 30-minute session is still live. */
  checkoutUrl: string | null;
  checkoutExpiresAt: string | null;
}

const fmtWhen = (iso: string) =>
  new Date(iso).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

export function useBilling(orgId: bigint) {
  const [data, setData] = useState<{ billing: BillingView; instructions: string | null } | null>(
    null
  );
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`/api/billing?orgId=${orgId}`, { cache: "no-store" });
      if (res.ok) setData((await res.json()) as { billing: BillingView; instructions: string | null });
    } catch {
      /* transient — the next refresh retries */
    } finally {
      setLoading(false);
    }
  }, [orgId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { data, loading, refresh };
}

/** One line of billing truth next to "Create campaign". */
export function BillingBadge({ billing }: { billing: BillingView | undefined }) {
  if (!billing) return null;
  const text =
    billing.freeRemaining > 0
      ? `${billing.freeRemaining} free campaign${billing.freeRemaining === 1 ? "" : "s"} left`
      : billing.credits > 0
        ? `${billing.credits} campaign credit${billing.credits === 1 ? "" : "s"}`
        : billing.nextPriceKes !== null
          ? `Next campaign: KES ${billing.nextPriceKes.toLocaleString("en-GB")}`
          : null;
  if (!text) return null;
  return (
    <span className="rounded-full border border-ink-600 px-3 py-1.5 text-xs text-mist-400">
      {text}
    </span>
  );
}

export function CheckoutPanel({
  orgId,
  billing,
  instructions,
  onRefresh,
  onReady,
  onCancel,
  mode = "gate",
}: {
  orgId: bigint;
  billing: BillingView;
  instructions: string | null;
  onRefresh: () => Promise<void> | void;
  /** Called when a credit is available — the caller reopens campaign creation. */
  onReady?: () => void;
  onCancel?: () => void;
  /**
   * "gate" = shown because creation is blocked (collapses to "create your campaign"
   * the moment a credit lands). "page" = the /org/billing session: always shows the
   * full picture, and lets a business buy a credit ahead of needing it.
   */
  mode?: "gate" | "page";
}) {
  const account = useActiveAccount();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const { success, error: toastError } = useToast();
  const intent = billing.pendingIntent;
  // "A payment was seen" outlives the 24h checkout it was made on, so it hangs off the
  // business, not the open intent. The payer can dismiss it: the flag can also be
  // raised by someone else's stray payment on their link, and must not lock them out.
  const [reviewDismissed, setReviewDismissed] = useState(false);
  const reviewCode = reviewDismissed ? null : (billing.paymentReview?.code ?? null);

  // An error belongs to the checkout it happened on.
  useEffect(() => {
    setError(null);
  }, [intent?.code]);

  // While a checkout is open, watch for the payment landing (webhook or concierge).
  useEffect(() => {
    if (!intent) return;
    const t = setInterval(() => void onRefresh(), 20_000);
    return () => clearInterval(t);
  }, [intent, onRefresh]);

  // Back from MiniSend (?session_id=…&status=…): the URL status is a hint, not proof,
  // so ask the server to check the session rather than trusting the query string.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!new URLSearchParams(window.location.search).has("session_id")) return;
    void recheck();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on arrival
  }, []);

  async function start() {
    if (!account) return;
    setError(null);
    setStarting(true);
    try {
      const auth = await signOrgAction(account, orgId, ORG_ACTIONS.billingIntent);
      const res = await fetch("/api/billing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orgId: String(orgId), ...auth }),
      });
      const json = (await res.json()) as { error?: string; intent?: IntentView };
      if (!res.ok) throw new Error(json.error ?? "Could not open a checkout");
      await onRefresh();
      // The checkout opened but MiniSend gave no link (down or slow): say so, or the
      // "fresh link" button looks like it did nothing.
      if (billing.rails.minisend && json.intent && !json.intent.checkoutUrl) {
        throw new Error(
          "The payment link isn't available right now. You can pay manually with the details shown, or try again in a few minutes."
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not open a checkout";
      setError(msg);
      toastError(msg);
    } finally {
      setStarting(false);
    }
  }

  async function copyCode() {
    if (!intent) return;
    try {
      await navigator.clipboard?.writeText(intent.code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* the code is shown for manual copy */
    }
  }

  /**
   * "Check again": kick the on-chain watcher and the MiniSend status check, then pull
   * fresh status. For MiniSend this cannot unlock anything by itself — credit comes only
   * from MiniSend's signed notification — but it picks up one that has landed since, and
   * a finished session with no notification gets flagged for us to confirm.
   */
  async function recheck() {
    try {
      await fetch("/api/billing/recheck", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orgId: String(orgId) }),
      });
    } catch {
      /* the plain refresh below still runs */
    }
    await onRefresh();
  }

  // Gate mode, payment confirmed while the panel was open: straight back to creation.
  if (mode === "gate" && !billing.paymentRequired) {
    return (
      <div className="card min-w-0 space-y-4 p-4 sm:p-5">
        <p className="font-mono text-[11px] font-medium uppercase tracking-[0.14em] text-mist-500">
          Payment received
        </p>
        <h2 className="text-lg font-bold sm:text-xl">You have a campaign credit ✓</h2>
        <Button type="button" onClick={onReady}>
          Create your campaign →
        </Button>
      </div>
    );
  }

  const supportLink = (
    <a href={`mailto:${CONTACT.email}`} className="underline underline-offset-2">
      {CONTACT.email}
    </a>
  );

  const paidMsg = intent
    ? `Hi! I've paid KES ${intent.amountKes} for a Tangaza campaign credit — reference ${intent.code}.`
    : "";

  return (
    <div className="card min-w-0 space-y-5 p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-mono text-[11px] font-medium uppercase tracking-[0.14em] text-mist-500">
            Campaign {billing.campaignsCreated + 1}
          </p>
          <h2 className="mt-1 text-lg font-bold leading-snug sm:text-xl">
            {reviewCode
              ? "We're confirming your payment"
              : intent
                ? "Pay to unlock your next campaign"
                : billing.paymentRequired
                ? "Your next campaign needs a credit"
                : "Campaign credits"}
          </h2>
          <p className="mt-1 text-sm text-mist-400">
            Your first 2 campaigns were free. From here each campaign costs a one-off
            credit — no subscription, and your live campaigns and rewards are never
            touched.
          </p>
        </div>
        {onCancel ? (
          <button
            type="button"
            onClick={onCancel}
            className="min-h-10 shrink-0 px-2 text-sm text-mist-500 transition hover:text-mist-200"
          >
            Close
          </button>
        ) : null}
      </div>

      {reviewCode ? (
        <div role="status" aria-live="polite" className="rounded-xl border border-ink-700 bg-ink-900/40 p-4">
          <p className="text-sm font-semibold">We&rsquo;ve seen a payment for this checkout</p>
          <p className="mt-2 text-xs leading-relaxed text-mist-500">
            We&rsquo;re confirming it now, so please don&rsquo;t pay again. This unlocks as soon
            as it&rsquo;s confirmed. Your reference is{" "}
            <code className="font-bold text-crimson-300">{reviewCode}</code> — quote it if you
            write to us at {supportLink}.
          </p>
          <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            <Button type="button" variant="ghost" onClick={() => void recheck()}>
              Check again
            </Button>
            <Button type="button" variant="ghost" onClick={() => setReviewDismissed(true)}>
              I haven&rsquo;t paid — show payment options
            </Button>
          </div>
        </div>
      ) : intent ? (
        <>
          {intent.checkoutUrl ? (
            <div className="rounded-xl border border-crimson-500/30 bg-crimson-500/5 p-4">
              <p className="text-sm text-mist-400">One campaign credit</p>
              <p className="mt-1 text-3xl font-black tabular-nums">
                USD {(intent.amountUsd ?? 0).toFixed(2)}
                <span className="ml-2 text-base font-semibold text-mist-400">
                  ≈ KES {intent.amountKes.toLocaleString("en-GB")}
                </span>
              </p>
              <p className="mt-3 text-xs leading-relaxed text-mist-500">
                Pay by M-Pesa or USDC on the next screen — the M-Pesa amount is set there at
                today&rsquo;s rate. Your reference is{" "}
                <code className="font-bold text-crimson-300">{intent.code}</code>. This link
                is good until {fmtWhen(intent.checkoutExpiresAt ?? intent.expiresAt)}.
              </p>
              <a
                href={intent.checkoutUrl}
                className="mt-4 inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-full bg-crimson-500 px-5 py-3 text-sm font-semibold text-white transition hover:bg-crimson-400 sm:w-auto sm:px-6"
              >
                Pay now →
              </a>
            </div>
          ) : (
            <div className="rounded-xl border border-crimson-500/30 bg-crimson-500/5 p-4">
              <p className="text-sm text-mist-400">Pay exactly</p>
              <p className="mt-1 text-3xl font-black tabular-nums">
                KES {intent.amountKes.toLocaleString("en-GB")}
              </p>
              <p className="mt-3 text-sm text-mist-400">Reference</p>
              <div className="mt-1 flex items-center gap-2">
                <code className="rounded-lg bg-ink-850 px-3 py-2 text-base font-bold tracking-wider text-crimson-300">
                  {intent.code}
                </code>
                <Button type="button" variant="ghost" onClick={copyCode}>
                  {copied ? "Copied ✓" : "Copy"}
                </Button>
              </div>
              <p className="mt-3 text-xs leading-relaxed text-mist-500">
                {billing.rails.minisend
                  ? "The payment link isn't available right now — get a fresh one below, or pay manually. "
                  : ""}
                {instructions ??
                  (CONTACT.whatsapp ? (
                    "We'll send the M-Pesa payment details on WhatsApp — tap “I’ve paid / get details” below."
                  ) : (
                    <>Email {supportLink} with your reference and we&rsquo;ll send the M-Pesa payment details.</>
                  ))}{" "}
                The exact amount matters: it's how your payment finds you. Valid until{" "}
                {fmtWhen(intent.expiresAt)}.
              </p>
            </div>
          )}

          {error ? <ErrorNote>{error}</ErrorNote> : null}
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            {billing.rails.minisend && !intent.checkoutUrl ? (
              <Button type="button" onClick={start} disabled={starting || !account}>
                {starting ? <Spinner className="size-4" /> : "Get a fresh payment link"}
              </Button>
            ) : null}
            {CONTACT.whatsapp ? (
              <a
                href={`${CONTACT.whatsapp}?text=${encodeURIComponent(paidMsg)}`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-full bg-crimson-500 px-5 py-3 text-sm font-semibold text-white transition hover:bg-crimson-400 sm:w-auto sm:px-6"
              >
                I&rsquo;ve paid / get details
              </a>
            ) : null}
            <Button type="button" variant="ghost" onClick={() => void recheck()}>
              Check again
            </Button>
          </div>
          <p className="text-xs text-mist-500">
            {intent.checkoutUrl ? (
              <>
                Once you&rsquo;ve paid, this unlocks itself — usually within a minute. If it
                hasn&rsquo;t after a few minutes, write to {supportLink} with your reference;
                please don&rsquo;t pay twice.
              </>
            ) : (
              "Once the payment lands it’s matched to your reference or exact amount and this unlocks itself — usually within minutes."
            )}
          </p>
        </>
      ) : billing.nextPriceKes !== null ? (
        <>
          <div className="rounded-xl border border-ink-700 bg-ink-900/40 p-4">
            <p className="text-3xl font-black tabular-nums">
              KES {billing.nextPriceKes.toLocaleString("en-GB")}
            </p>
            <p className="mt-1 text-sm text-mist-400">
              One campaign credit · {billing.rails.minisend ? "M-Pesa or USDC" : "paid by M-Pesa"} ·
              you get a receipt here
            </p>
          </div>
          {error ? <ErrorNote>{error}</ErrorNote> : null}
          <Button type="button" onClick={start} disabled={starting || !account}>
            {starting ? <Spinner className="size-4" /> : "Get a campaign credit"}
          </Button>
          <p className="text-xs text-mist-500">
            This signs with your approver account and reserves an exact amount + reference
            for 24 hours. Nothing is charged until you pay.
          </p>
        </>
      ) : (
        <p className="rounded-xl border border-ink-700 bg-ink-900/40 px-3 py-2.5 text-sm text-mist-400">
          Your next campaign is free — nothing to pay. Credits only come into it once
          your free campaigns are used.
        </p>
      )}

      {billing.receipts.length > 0 ? (
        <div>
          <p className="mb-2 font-mono text-[11px] font-medium uppercase tracking-[0.14em] text-mist-500">
            Your payments
          </p>
          <ul className="space-y-1">
            {billing.receipts.map((r) => (
              <li key={r.code} className="flex justify-between gap-3 text-xs text-mist-400">
                <span className="truncate">
                  {r.code} · KES {r.amountKes.toLocaleString("en-GB")}
                </span>
                <span className="tabular shrink-0 text-mist-500">
                  {r.matchedRef ?? "confirmed"}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
