import { NextRequest, NextResponse } from "next/server";
import { getBillingStatus, payInstructions } from "@/lib/billing";
import {
  recheckMinisendIntent,
  runOnchainMatch,
  sweepMinisendSessions,
  withPaymentReview,
  type ScanResult,
} from "@/lib/billing-match";

/**
 * Run the on-chain payment watcher (and, per business, the MiniSend status check).
 *
 *   POST { orgId } – the "I've paid / check again" button: scan (throttled to one scan
 *                    per 30s per instance, so pressing it eagerly is harmless), ask
 *                    MiniSend about this business's open sessions in case a webhook was
 *                    missed (which can only FLAG a session for review — credit comes
 *                    from the signed webhook alone), then return fresh billing status.
 *                    The three steps fail independently: a dead RPC must not hide a
 *                    payment that already landed.
 *   GET            – the cron backstop (vercel.json, daily). If CRON_SECRET is set,
 *                    the Authorization header must carry it — Vercel sends
 *                    `Bearer <CRON_SECRET>` on scheduled invocations. The MiniSend
 *                    sweep only runs when the secret is set: it fans out to MiniSend,
 *                    which an open endpoint must not let strangers trigger.
 *
 * The M-Pesa side needs no recheck: Daraja pushes to /api/mpesa/confirmation.
 */
export const dynamic = "force-dynamic";
/** The cron run does a log scan plus up to 20 MiniSend status calls. */
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  let body: { orgId?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body must be JSON" }, { status: 400 });
  }
  if (!body.orgId || !/^\d+$/.test(String(body.orgId))) {
    return NextResponse.json({ error: "orgId is required" }, { status: 400 });
  }
  try {
    let scan: ScanResult | null = null;
    try {
      scan = await runOnchainMatch();
    } catch (err) {
      console.error("[billing/recheck] on-chain scan", err);
    }
    try {
      await recheckMinisendIntent(String(body.orgId));
    } catch (err) {
      console.error("[billing/recheck] MiniSend status", err);
    }
    const billing = await withPaymentReview(
      await getBillingStatus(String(body.orgId)),
      String(body.orgId)
    );
    return NextResponse.json({ billing, instructions: payInstructions(), scan });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not check" },
      { status: 500 }
    );
  }
}

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET?.trim();
  if (secret && req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  // The backstop for a webhook MiniSend gave up on: flag finished sessions whose intent
  // is still open. Runs beside the on-chain scan; both always run to the end, and the
  // response waits for both, so one failing cannot cut the other short.
  const sweep: Promise<number> = secret
    ? sweepMinisendSessions().catch((err) => {
        console.error("[billing/recheck] MiniSend sweep", err);
        return 0;
      })
    : Promise.resolve(0);
  const scanned = runOnchainMatch(true).then(
    (scan) => ({ scan, error: null as string | null }),
    (err) => ({ scan: null, error: err instanceof Error ? err.message : "Scan failed" })
  );
  const [{ scan, error }, minisendFlagged] = await Promise.all([scanned, sweep]);
  if (error) return NextResponse.json({ error, minisendFlagged }, { status: 500 });
  return NextResponse.json({ scan, minisendFlagged });
}
