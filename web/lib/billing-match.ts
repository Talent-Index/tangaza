import "server-only";
import { createPublicClient, http, isAddress, parseAbiItem } from "viem";
import { confirmPaymentIntent } from "./billing";
import { sql } from "./db";
import { getCheckoutSession, minisendEnabled, type CheckoutEvent } from "./minisend";
import { RPC_URL } from "./rpc";
import { VIEM_CHAIN } from "./viem-chain";

/**
 * Automatic payment matching — billing Phase 2 (M-Pesa, on-chain) and 3 (MiniSend).
 *
 * Attribution was designed for this moment: every open checkout owns a reference code
 * AND a unique amount, so an incoming payment can be matched with no memo at all.
 * Matching is deliberately strict — reference first, then EXACT amount; anything else
 * (wrong amount, overpayment, a stranger's transfer) is recorded as an unmatched
 * payment for a human to resolve in /admin/billing, never guessed at. Money that can't
 * be attributed with certainty must not quietly become somebody's credit.
 *
 * MiniSend is the one rail that attributes by construction: each hosted checkout is a
 * session we created for one intent, so its signed webhook matches by session id, and
 * the same strictness applies to the amount it reports.
 *
 * Both tables are created by db/022_billing_match.sql and lazily here, matching the
 * project's migrations-by-hand convention.
 */

let ready: Promise<void> | null = null;
function ensureTables(): Promise<void> {
  ready ??= (async () => {
    await sql`
      create table if not exists unmatched_payments (
        id        serial primary key,
        source    text not null,
        ref       text unique not null,
        amount    numeric(18,6) not null,
        payer     text,
        note      text,
        resolved  boolean not null default false,
        seen_at   timestamptz not null default now()
      )`;
    await sql`
      create table if not exists billing_scan (
        id         int primary key default 1,
        last_block bigint not null default 0,
        updated_at timestamptz not null default now()
      )`;
  })().catch((err) => {
    ready = null; // let the next request retry
    throw err;
  });
  return ready;
}

/** Returns true when a row was written, false when that ref was already recorded. */
async function recordUnmatched(p: {
  source: "mpesa" | "onchain" | "minisend";
  ref: string;
  amount: number;
  payer?: string;
  note?: string;
}): Promise<boolean> {
  await ensureTables();
  const rows = (await sql`
    insert into unmatched_payments (source, ref, amount, payer, note)
    values (${p.source}, ${p.ref}, ${p.amount}, ${p.payer ?? null}, ${p.note ?? null})
    on conflict (ref) do nothing
    returning id`) as unknown[];
  return rows.length > 0;
}

/** Pending intents outrank expired ones: a recycled amount must never pay an old ghost. */
async function intentByExactKes(amount: number): Promise<string | null> {
  const rows = (await sql`
    select code from payment_intents
    where status in ('pending', 'expired') and amount_kes = ${amount}
    order by (status = 'pending') desc, created_at desc
    limit 1`) as Array<{ code: string }>;
  return rows[0]?.code ?? null;
}

/**
 * An M-Pesa payment to OUR shortcode (not a merchant's Till): reference code first —
 * people type them with spaces and in lowercase, so normalise hard — then exact amount,
 * the fallback for a forgotten code. M-Pesa C2B amounts are whole KES.
 */
export async function matchBillingMpesa(p: {
  transId: string;
  amount: number;
  billRef?: string;
  msisdn?: string;
}): Promise<boolean> {
  await ensureTables();

  const typed = (p.billRef ?? "").toUpperCase().replace(/[^A-Z0-9-]/g, "");
  if (typed) {
    const confirmed = await confirmPaymentIntent(typed, p.transId);
    if (confirmed) return true;
  }

  if (Number.isInteger(p.amount) && p.amount > 0) {
    const code = await intentByExactKes(p.amount);
    if (code) {
      const confirmed = await confirmPaymentIntent(code, p.transId);
      if (confirmed) return true;
    }
  }

  await recordUnmatched({
    source: "mpesa",
    ref: p.transId,
    amount: p.amount,
    payer: p.msisdn,
    note: p.billRef ? `typed ref: ${p.billRef}` : undefined,
  });
  return false;
}

/* ------------------------------------------------------------ on-chain watcher */

const TRANSFER = parseAbiItem(
  "event Transfer(address indexed from, address indexed to, uint256 value)"
);

/**
 * getLogs window per request and chunks per run. Avalanche's PUBLIC mainnet RPC rejects
 * any range over 100 blocks (measured 2026-11-05; Fuji's allowed 1000), and lib/rpc.ts
 * defaults to that endpoint — so 100 is the only window that works everywhere. 40 chunks
 * = 4,000 blocks per run, roughly an hour or two of C-Chain blocks. The cron is DAILY
 * (vercel.json), so on the public RPC this watcher cannot keep up by itself: it relies
 * on "Check again" presses to advance, and falls behind without them. Before switching
 * the watcher on, point AVALANCHE_RPC_URL at a provider and raise these two numbers.
 */
const CHUNK_BLOCKS = 100n;
const MAX_CHUNKS = 40;
/** First run starts this far behind the tip instead of reading all of history. */
const FIRST_RUN_LOOKBACK = 5000n;

/** The token is assumed 6-decimals (USDC) — unique_amount is stored to 6dp to match. */
function watcherEnv(): { receive: `0x${string}`; token: `0x${string}` } | null {
  const receive = process.env.BILLING_RECEIVE_ADDRESS?.trim();
  const token = process.env.BILLING_TOKEN_ADDRESS?.trim();
  if (!receive || !token || !isAddress(receive) || !isAddress(token)) return null;
  return { receive: receive as `0x${string}`, token: token as `0x${string}` };
}

async function intentByTokenUnits(units: bigint): Promise<string | null> {
  // unique_amount is NUMERIC(12,6); value is the raw 6-decimal integer. Comparing
  // round(unique_amount * 1e6) to it is exact — no float ever touches the money.
  const rows = (await sql`
    select code from payment_intents
    where status in ('pending', 'expired')
      and unique_amount is not null
      and round(unique_amount * 1000000) = ${units.toString()}::numeric
    order by (status = 'pending') desc, created_at desc
    limit 1`) as Array<{ code: string }>;
  return rows[0]?.code ?? null;
}

// One scan at a time per instance, and not more than every 30s — the "I've paid"
// button may be pressed with enthusiasm.
let scanning: Promise<ScanResult> | null = null;
let lastScanAt = 0;

export interface ScanResult {
  enabled: boolean;
  scannedTo?: string;
  matched: number;
  unmatched: number;
}

export function runOnchainMatch(force = false): Promise<ScanResult> {
  if (scanning) return scanning;
  if (!force && Date.now() - lastScanAt < 30_000) {
    return Promise.resolve({ enabled: watcherEnv() !== null, matched: 0, unmatched: 0 });
  }
  scanning = scan().finally(() => {
    scanning = null;
    lastScanAt = Date.now();
  });
  return scanning;
}

async function scan(): Promise<ScanResult> {
  const env = watcherEnv();
  if (!env) return { enabled: false, matched: 0, unmatched: 0 };
  await ensureTables();

  const client = createPublicClient({ chain: VIEM_CHAIN, transport: http(RPC_URL) });
  const tip = await client.getBlockNumber();

  const rows = (await sql`
    insert into billing_scan (id, last_block) values (1, 0)
    on conflict (id) do nothing returning last_block`) as Array<{ last_block: string }>;
  const stored =
    rows[0]?.last_block ??
    ((await sql`select last_block from billing_scan where id = 1`) as Array<{ last_block: string }>)[0]
      ?.last_block ??
    "0";
  let from = BigInt(stored) + 1n;
  if (from <= 1n) from = tip > FIRST_RUN_LOOKBACK ? tip - FIRST_RUN_LOOKBACK : 0n;

  let matched = 0;
  let unmatched = 0;
  for (let chunk = 0; chunk < MAX_CHUNKS && from <= tip; chunk++) {
    const to = from + CHUNK_BLOCKS - 1n > tip ? tip : from + CHUNK_BLOCKS - 1n;
    const logs = await client.getLogs({
      address: env.token,
      event: TRANSFER,
      args: { to: env.receive },
      fromBlock: from,
      toBlock: to,
    });
    for (const log of logs) {
      const units = log.args.value ?? 0n;
      const ref = `${log.transactionHash}:${log.logIndex}`;
      const code = await intentByTokenUnits(units);
      const confirmed = code ? await confirmPaymentIntent(code, log.transactionHash ?? ref) : null;
      if (confirmed) {
        matched++;
      } else {
        unmatched++;
        await recordUnmatched({
          source: "onchain",
          ref,
          amount: Number(units) / 1e6,
          payer: log.args.from,
        });
      }
    }
    await sql`update billing_scan set last_block = ${to.toString()}, updated_at = now() where id = 1`;
    from = to + 1n;
  }

  return { enabled: true, scannedTo: (from - 1n).toString(), matched, unmatched };
}

/* ------------------------------------------------------------------ MiniSend */

/** MiniSend's documented tolerance: amount_matched flips at more than $0.01 either way. */
const MINISEND_TOLERANCE_USDC = 0.01;

export type MinisendPaid = "full" | "over" | "short" | "unknown";

/**
 * The one place that decides whether a MiniSend payment covered its session.
 *
 * Numbers first: received vs requested, with MiniSend's own $0.01 tolerance. Without a
 * received figure (MiniSend documents it as optional, and an M-Pesa pay-in has no
 * on-chain deposit to measure) the signed `checkout.completed` itself is the evidence —
 * it is MiniSend saying the session was paid — unless MiniSend explicitly reports
 * `amount_matched: false`, which without numbers cannot be judged and is never credited.
 */
export function minisendPaid(
  e: Pick<CheckoutEvent, "amount_usdc" | "amount_expected_usdc" | "amount_received_usdc" | "amount_matched">
): MinisendPaid {
  const expected = e.amount_expected_usdc ?? e.amount_usdc;
  const received = e.amount_received_usdc;
  if (typeof expected === "number" && typeof received === "number") {
    if (received < expected - MINISEND_TOLERANCE_USDC) return "short";
    if (received > expected + MINISEND_TOLERANCE_USDC) return "over";
    return "full";
  }
  return e.amount_matched === false ? "unknown" : "full";
}

type MinisendHit = { code: string; status: string; matched_ref: string | null; price: string | null };

/**
 * The status sweep may have flagged a session before its webhook landed. Once the
 * webhook has spoken (credit granted, or a precise row of its own), the vaguer
 * "completed, no webhook yet" row is done with.
 */
async function supersedeStatusRow(sessionId: string): Promise<void> {
  await sql`update unmatched_payments set resolved = true
            where ref = ${`minisend-status:${sessionId}`} and resolved = false`;
}

async function findMinisendIntent(e: CheckoutEvent): Promise<MinisendHit | null> {
  const bySession = (await sql`
    select code, status, matched_ref, round(unique_amount, 2)::text as price
    from payment_intents where minisend_session_id = ${e.session_id} limit 1`) as MinisendHit[];
  if (bySession[0]) return bySession[0];
  if (!e.external_id) return null;
  const byCode = (await sql`
    select code, status, matched_ref, round(unique_amount, 2)::text as price
    from payment_intents where upper(code) = ${e.external_id.trim().toUpperCase()} limit 1`) as MinisendHit[];
  return byCode[0] ?? null;
}

/**
 * A `checkout.completed` webhook (already signature-verified by the route). Matched by
 * OUR session id first; the echoed external_id is the fallback for an earlier session of
 * the same intent (a re-minted link overwrites the stored id). Credit is granted only
 * when the payment covered the session AND the session was priced at least at the
 * intent's price; an overpayment is credited and also flagged, so the difference can be
 * settled by hand. Everything else lands in unmatched_payments, never guessed at.
 */
export async function matchBillingMinisend(e: CheckoutEvent): Promise<boolean> {
  await ensureTables();
  const paid = minisendPaid(e);
  const expected = e.amount_expected_usdc ?? e.amount_usdc ?? null;
  const received = e.amount_received_usdc ?? null;
  // What the receipt line shows: the M-Pesa payout code when settling to KES, else the tx.
  const ref = e.receipt || e.deposit_tx_hash || e.session_id;

  let hit = await findMinisendIntent(e);

  // A session of ours is always priced at the intent's price; anything cheaper that
  // carries our reference (a hand-made payment link, say) must not buy a credit.
  const price = hit?.price != null ? Number(hit.price) : null;
  const underpriced =
    price !== null && expected !== null && expected < price - MINISEND_TOLERANCE_USDC;

  const park = async (extra: string | null) => {
    await recordUnmatched({
      source: "minisend",
      ref: `minisend:${e.session_id}`,
      amount: received ?? expected ?? 0,
      payer: e.deposit_chain,
      note: [
        hit ? `intent ${hit.code}` : `no intent for session (external_id: ${e.external_id ?? "none"})`,
        extra,
      ]
        .filter(Boolean)
        .join("; "),
    });
    await supersedeStatusRow(e.session_id);
  };

  /**
   * What follows a granted credit. Idempotent and re-run on every redelivery of the
   * same payment, so a write that failed the first time is repaired by MiniSend's retry
   * instead of being lost behind the "already confirmed" short-circuit.
   */
  const afterCredit = async () => {
    await supersedeStatusRow(e.session_id);
    if (paid === "over") {
      await park(`credit granted; overpaid: received ${received} of ${expected} USDC`);
    }
  };

  /**
   * An intent that is already confirmed, seen again. The same payment — this webhook
   * redelivered, or a hand confirmation that named this session — is a no-op. Otherwise
   * it may be a second payment, or the same one confirmed by hand without a reference;
   * that cannot be told apart here, so the row says so instead of asserting either.
   */
  const alreadyConfirmed = async (h: MinisendHit): Promise<boolean> => {
    const by = h.matched_ref ?? "";
    if (by === ref || by.includes(e.session_id)) {
      await afterCredit();
      return true;
    }
    await park(
      `intent was already confirmed (${by ? `ref ${by}` : "by hand, no reference"}) before this MiniSend payment was processed — ` +
        `if that confirmation was for this same payment, resolve this row; if not, this is a second payment to refund or credit`
    );
    return false;
  };

  if (hit && (paid === "full" || paid === "over") && !underpriced) {
    if (hit.status === "confirmed") return alreadyConfirmed(hit);
    const confirmed = await confirmPaymentIntent(hit.code, ref);
    if (confirmed) {
      await afterCredit();
      return true;
    }
    // Lost a race. Usually it is this same event delivered twice at once (MiniSend
    // resends after a slow reply), so look again before calling it a second payment.
    hit = (await findMinisendIntent(e)) ?? hit;
    if (hit.status === "confirmed") return alreadyConfirmed(hit);
  }

  await park(
    paid === "short"
      ? `short: received ${received} of ${expected} USDC`
      : paid === "unknown"
        ? `MiniSend reports amount_matched: false with no received amount — check the session in the MiniSend dashboard`
        : underpriced
          ? `session priced ${expected} USDC, below the intent's ${price}`
          : hit
            ? `intent is ${hit.status} and could not be confirmed`
            : null
  );
  return false;
}

/**
 * Trouble MiniSend reports after money moved. `checkout.failed`: the payer's money
 * arrived but the payout did not complete, and no `checkout.completed` was sent — so no
 * credit exists and the payer must not be asked to pay again. `settlement.*`: these
 * follow a completed checkout (the credit, if any, already stands) and concern funds
 * held up on MiniSend's side. Nothing is granted or retried from here; the row exists so
 * a human can chase MiniSend support with the session id.
 */
export async function noteMinisendProblem(e: CheckoutEvent): Promise<void> {
  await ensureTables();
  const hit = await findMinisendIntent(e);
  await recordUnmatched({
    source: "minisend",
    ref: `minisend-${e.event}:${e.session_id}`,
    amount: e.amount_received_usdc ?? e.amount_usdc ?? 0,
    payer: e.deposit_chain,
    note: [
      hit ? `intent ${hit.code}` : `no intent for session (external_id: ${e.external_id ?? "none"})`,
      e.event === "checkout.failed"
        ? "checkout.failed: the payer may have paid but the payout did not complete — check the session with MiniSend before asking them to pay again"
        : `${e.event}: settlement problem after a completed checkout — the business's credit is unaffected; the funds are held at MiniSend, follow up with their support`,
    ].join("; "),
  });
  if (e.event === "checkout.failed") await supersedeStatusRow(e.session_id);
}

/** Give the webhook (and its first retries: 30s, 2m, 8m) time to land before flagging. */
const STATUS_GRACE_MS = 15 * 60 * 1000;

/**
 * Look at MiniSend's public status endpoint for open sessions, in case a webhook never
 * arrived. This NEVER grants credit: that endpoint reports the requested amount and
 * "completed" (the payout finished), not what was received, so only the signed webhook
 * can prove a payment covered its session. A session that finished (or failed) while
 * its intent is still open becomes ONE review row for /admin/billing — and only when no
 * webhook for that session has already left a row of its own.
 */
async function flagFinishedSessions(
  rows: Array<{ code: string; minisend_session_id: string }>
): Promise<number> {
  const check = async (r: { code: string; minisend_session_id: string }): Promise<boolean> => {
    const id = r.minisend_session_id;
    const s = await getCheckoutSession(id).catch(() => null);
    if (!s || (s.status !== "completed" && s.status !== "failed")) return false;
    if (s.status === "completed" && s.completedAt) {
      const age = Date.now() - Date.parse(s.completedAt);
      if (Number.isFinite(age) && age < STATUS_GRACE_MS) return false;
    }
    const seen = (await sql`
      select 1 from unmatched_payments
      where ref in (${`minisend:${id}`}, ${`minisend-checkout.failed:${id}`}, ${`minisend-status:${id}`})
      limit 1`) as unknown[];
    if (seen.length > 0) return false;
    return recordUnmatched({
      source: "minisend",
      ref: `minisend-status:${id}`,
      amount: s.amountUsdc,
      note:
        s.status === "completed"
          ? `intent ${r.code}: MiniSend reports the session completed (requested ${s.amountUsdc} USDC; amount received not known here) and no webhook has been processed for it — check the amount in the MiniSend dashboard, then confirm the intent with this ref pasted in`
          : `intent ${r.code}: MiniSend reports the session failed — the payer may have paid; check with MiniSend before asking them to pay again`,
    });
  };
  // A few at a time: 20 sessions one after another at a 10s timeout each could outlive
  // the function, and MiniSend rate-limits the status endpoint per IP.
  let flagged = 0;
  for (let i = 0; i < rows.length; i += 5) {
    const results = await Promise.all(rows.slice(i, i + 5).map((r) => check(r).catch(() => false)));
    flagged += results.filter(Boolean).length;
  }
  return flagged;
}

// "Check again" is an open endpoint and MiniSend rate-limits its status API per IP:
// one look per business per 30s per instance is plenty for a human pressing a button.
const lastStatusCheck = new Map<string, number>();

/** "Check again" for one business — see flagFinishedSessions. Returns rows flagged. */
export async function recheckMinisendIntent(orgId: string): Promise<number> {
  if (!minisendEnabled()) return 0;
  const last = lastStatusCheck.get(orgId) ?? 0;
  if (Date.now() - last < 30_000) return 0;
  if (lastStatusCheck.size > 5000) lastStatusCheck.clear();
  lastStatusCheck.set(orgId, Date.now());
  await ensureTables();
  const rows = (await sql`
    select code, minisend_session_id from payment_intents
    where org_id = ${orgId} and status in ('pending', 'expired')
      and minisend_session_id is not null
    order by created_at desc limit 3`) as Array<{ code: string; minisend_session_id: string }>;
  return flagFinishedSessions(rows);
}

/**
 * The cron backstop across every business (daily — see vercel.json): open intents from
 * the last 3 days that hold a session nobody has flagged yet, oldest first so a busy
 * week cannot starve an old one.
 */
export async function sweepMinisendSessions(): Promise<number> {
  if (!minisendEnabled()) return 0;
  await ensureTables();
  const rows = (await sql`
    select p.code, p.minisend_session_id from payment_intents p
    where p.status in ('pending', 'expired') and p.minisend_session_id is not null
      and p.created_at > now() - interval '3 days'
      and not exists (
        select 1 from unmatched_payments u
        where u.ref in ('minisend:' || p.minisend_session_id,
                        'minisend-checkout.failed:' || p.minisend_session_id,
                        'minisend-status:' || p.minisend_session_id))
    order by p.created_at asc limit 20`) as Array<{ code: string; minisend_session_id: string }>;
  return flagFinishedSessions(rows);
}

/**
 * Marks a business's billing status as "payment seen, being confirmed" when an
 * unresolved MiniSend row names one of its unconfirmed intents — open OR expired, since
 * a 24-hour intent can lapse long before a human gets to the row — so the panel can
 * stop inviting a second payment while the first is sorted out.
 */
export async function withPaymentReview<T extends { paymentReview?: { code: string } }>(
  status: T,
  orgId: string
): Promise<T> {
  try {
    await ensureTables();
    // Intent codes are [A-Z0-9-] only, so they are safe inside a LIKE pattern.
    const rows = (await sql`
      select p.code from payment_intents p
      where p.org_id = ${orgId} and p.status in ('pending', 'expired')
        and exists (
          select 1 from unmatched_payments u
          where u.resolved = false and u.source = 'minisend'
            and (u.note = 'intent ' || p.code
              or u.note like 'intent ' || p.code || ';%'
              or u.note like 'intent ' || p.code || ':%'))
      order by p.created_at desc limit 1`) as Array<{ code: string }>;
    if (rows[0]) status.paymentReview = { code: rows[0].code };
  } catch (err) {
    // A hint, not a gate: billing status must still load if this lookup fails.
    console.error("[billing] payment-review lookup", err);
  }
  return status;
}

/* ------------------------------------------------------------ admin helpers */

export interface UnmatchedView {
  ref: string;
  source: string;
  amount: number;
  payer: string | null;
  note: string | null;
  seenAt: string;
}

export async function listUnmatched(): Promise<UnmatchedView[]> {
  await ensureTables();
  const rows = (await sql`
    select * from unmatched_payments where resolved = false
    order by seen_at desc limit 50`) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    ref: String(r.ref),
    source: String(r.source),
    amount: Number(r.amount),
    payer: (r.payer as string | null) ?? null,
    note: (r.note as string | null) ?? null,
    seenAt: new Date(r.seen_at as string).toISOString(),
  }));
}

/** Done with it — either manually confirmed against an intent, or refunded off-platform. */
export async function resolveUnmatched(ref: string): Promise<boolean> {
  await ensureTables();
  const rows = (await sql`
    update unmatched_payments set resolved = true
    where ref = ${ref} and resolved = false returning id`) as unknown[];
  return rows.length > 0;
}
