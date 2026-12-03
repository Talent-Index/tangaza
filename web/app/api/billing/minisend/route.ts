import { NextRequest, NextResponse } from "next/server";
import { matchBillingMinisend, noteMinisendProblem } from "@/lib/billing-match";
import { verifyWebhook, type CheckoutEvent } from "@/lib/minisend";

/**
 * MiniSend webhook — register this URL under Dashboard → Webhooks:
 *   https://www.ubutangaza.biz/api/billing/minisend
 *
 * Every delivery is HMAC-signed with MINISEND_WEBHOOK_SECRET over the RAW body, so the
 * body is read as text and verified before it is parsed. A bad signature is a 401 and
 * nothing else happens; MiniSend retries 4xx/5xx on a backoff, which is exactly what we
 * want for a transient DB error (5xx) and harmless for a forgery (401).
 *
 * Only `checkout.completed` grants anything, and only through the strict matcher in
 * lib/billing-match.ts. `checkout.failed` and the settlement failures mean a payer's
 * money may have arrived without a payout, so they leave a review row. Everything else
 * that is validly signed is acknowledged with 200 — MiniSend sends its other product
 * lines' events to the same URL, and a 4xx would only make it retry them for a day.
 */

/** The payer's money arrived (or may have) but MiniSend could not finish. */
const PROBLEM_EVENTS = new Set(["checkout.failed", "settlement.forward_failed", "settlement.swap_failed"]);
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const raw = await req.text();
  const v2 = req.headers.get("x-minisend-signature-v2");
  const reason = verifyWebhook(raw, { v2, v1: req.headers.get("x-minisend-signature") });
  if (reason) {
    return NextResponse.json({ error: reason }, { status: reason.includes("not set") ? 503 : 401 });
  }

  let body: CheckoutEvent;
  try {
    body = JSON.parse(raw) as CheckoutEvent;
  } catch {
    return NextResponse.json({ error: "Body must be JSON" }, { status: 400 });
  }
  // Signed, but not a checkout-session event we can act on (a dashboard test event,
  // another product line): acknowledge so it is not retried.
  if (typeof body.event !== "string" || typeof body.session_id !== "string" || !body.session_id) {
    return NextResponse.json({ ok: true, ignored: String(body.event ?? "unknown") });
  }

  // Checkout and settlement events always carry the timestamped V2 signature; one that
  // verified on the timestamp-less V1 header alone is not something MiniSend sends, so
  // it must not be able to grant or flag anything.
  const actionable = body.event === "checkout.completed" || PROBLEM_EVENTS.has(body.event);
  if (actionable && !v2) {
    return NextResponse.json({ error: "timestamped signature required" }, { status: 401 });
  }

  try {
    if (body.event === "checkout.completed") {
      const matched = await matchBillingMinisend(body);
      return NextResponse.json({ ok: true, matched });
    }
    if (PROBLEM_EVENTS.has(body.event)) {
      await noteMinisendProblem(body);
      return NextResponse.json({ ok: true, flagged: body.event });
    }
    return NextResponse.json({ ok: true, ignored: body.event });
  } catch (err) {
    // 5xx on purpose: MiniSend retries, and the payment is real either way.
    console.error("[billing/minisend]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not process" },
      { status: 500 }
    );
  }
}
