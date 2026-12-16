import { getContractEvents, parseEventLogs, prepareEvent } from "thirdweb";
import { eth_blockNumber, eth_getTransactionReceipt, getRpcClient } from "thirdweb/rpc";
import { listContractTxHashes } from "./avacloud";
import { CHAIN } from "./chain";
import { client, contract } from "./client";
import { IS_MAINNET } from "./rpc";

/**
 * Event indexing, jam-grade: poll `getContractEvents` in block windows and fold the
 * results in the browser. No external indexer, no backend job. Good enough for a
 * single pilot org; swap for a real indexer before you have thousands of advocates.
 */

// The block TangazaRewards was deployed in: no block before it can carry one of our
// events, so it is the only honest floor for a scan. NEXT_PUBLIC_DEPLOY_BLOCK is the
// real source (contracts/scripts/deploy.ts prints the line to paste), but a production
// build that forgot it used to fall all the way back to genesis, which on mainnet is
// millions of blocks of nothing. MAINNET_DEPLOY_BLOCK is the `blockNumber` recorded for
// the `avalanche` entry in contracts/deployments.json — re-read it from that file if the
// contract is ever redeployed, and do not guess it.
//
// Worth knowing before you set NEXT_PUBLIC_DEPLOY_BLOCK and then wonder why nothing
// changes: the MAX_LOOKBACK clamp below applies on every chain, and mainnet is already
// millions of blocks past deployment, so `latest - MAX_LOOKBACK` is the larger number and
// the deploy block never wins the floor comparison there. It sets the floor only on a
// chain fewer than MAX_LOOKBACK blocks past its own deployment — Fuji, localhost, or the
// first day after a redeploy. On mainnet its job is the other one: it is the mark that
// tells a scan whether it reached the bottom of the history or was clamped short of it,
// which is what `partial` below reports to the dashboards.
const MAINNET_DEPLOY_BLOCK = 99_458_074n;
const CONFIGURED_DEPLOY_BLOCK = BigInt(process.env.NEXT_PUBLIC_DEPLOY_BLOCK ?? "0");
const DEPLOY_BLOCK =
  CONFIGURED_DEPLOY_BLOCK > 0n
    ? CONFIGURED_DEPLOY_BLOCK
    : IS_MAINNET
      ? MAINNET_DEPLOY_BLOCK
      : 0n;

// Public RPCs cap eth_getLogs ranges. Avalanche's MAINNET endpoint rejects anything over
// 100 blocks, and thirdweb falls back to exactly that RPC whenever Insight is unavailable
// — a bigger window here meant every event reader broke the moment Insight blinked (and
// npm run verify, which always runs without an Origin header, broke every time). 100 is
// inside every endpoint's cap we have met; it only costs speed on the fallback scan.
const WINDOW = 100n;

// How far back a fallback scan is allowed to reach. This is the bound that keeps the
// fallback from taking the page down with it: mainnet is roughly 3.7 million blocks past
// the deployment, and 100-block windows over that is ~37,000 sequential getContractEvents
// calls, which no browser tab finishes. Worse, the ledger hooks re-poll every 20 seconds
// and never abort the previous load, so each tick used to stack another unfinishable scan
// until the public RPC rate-limited everything else the page needed. 500 windows is
// ~50,000 blocks, around the last 28 hours of 2-second C-Chain blocks: long enough to
// cover anything that happened while the Data API was down, short enough to complete. The
// Data API path above sees far more of the history (its own cap is the newest 1,000
// contract transactions, see DATA_API_TX_CAP); this one is a stopgap, and when it
// truncates it says so twice: in the console (throttled, see
// warnTruncated) and in the `partial` flag it hands back, because the liability curve
// accumulates from zero and a truncated scan renders a business as owing almost nothing
// rather than as having a short history.
const MAX_SCAN_WINDOWS = 500n;
const MAX_LOOKBACK = WINDOW * MAX_SCAN_WINDOWS;

export const rewardEarnedEvent = prepareEvent({
  signature:
    "event RewardEarned(uint256 indexed orgId, address indexed advocate, uint256 indexed creditId, uint256 valueKES, uint256 issuedKES, uint256 timestamp)",
});

export const redeemedEvent = prepareEvent({
  signature:
    "event Redeemed(uint256 indexed orgId, address indexed advocate, uint256 indexed creditId, uint8 rewardType, uint256 valueKES, uint256 redeemedKES, uint256 timestamp)",
});

export const activitySubmittedEvent = prepareEvent({
  signature:
    "event ActivitySubmitted(uint256 indexed orgId, address indexed advocate, uint256 indexed submissionId, uint8 activityType, bytes32 proofHash, uint256 timestamp)",
});

export const activityApprovedEvent = prepareEvent({
  signature:
    "event ActivityApproved(uint256 indexed orgId, address indexed advocate, uint8 activityType, bytes32 proofHash, uint256 advocateActivityCount, uint256 streak, uint256 timestamp)",
});

export const budgetExhaustedEvent = prepareEvent({
  signature:
    "event BudgetExhausted(uint256 indexed orgId, address indexed advocate, uint256 issuedKES, uint256 emissionCapKES)",
});

type PreparedEvent = ReturnType<typeof prepareEvent>;

type ScannedLogs = Awaited<ReturnType<typeof getContractEvents>>;

export interface EventFetch {
  logs: ScannedLogs;
  /**
   * True when these logs are only the tail of the contract's history. Either path can be
   * cut short: the fallback scan by the MAX_LOOKBACK clamp stopping it above the deploy
   * block, the indexed path by listContractTxHashes' page cap (see DATA_API_TX_CAP) once
   * the contract has more transactions than it will page through. Both lose the *oldest*
   * entries, so every running total built from them starts mid-story and a caller that
   * shows cumulative figures has to say so rather than present them as the whole picture.
   */
  partial: boolean;
}

/**
 * Fetches the contract's events — indexed path first, window scan as the fallback.
 *
 * The primary path asks AvaCloud's Data API for the contract's transaction list
 * (already indexed, one call) and reads those receipts: work proportional to what the
 * contract has actually done, immune to the RPC's 100-block eth_getLogs cap, and not
 * dependent on thirdweb Insight being up. The window scan below survives as the
 * fallback so an AvaCloud outage costs speed, not data — though only the last
 * MAX_LOOKBACK blocks of it, which is the price of a fallback that finishes.
 *
 * Neither path promises the whole history, which is what `partial` on the result is for.
 * The fallback is cut off by blocks, the indexed path by transaction count, and a caller
 * folding running totals needs to know either way — so both paths compute the flag, and
 * neither hard-codes it false.
 */
export async function fetchEvents(events: PreparedEvent[]): Promise<EventFetch> {
  try {
    return await fetchEventsViaDataApi(events);
  } catch (err) {
    console.warn(
      "[ubu-tangaza] Data API unavailable, falling back to block scanning:",
      err instanceof Error ? err.message : err
    );
    return fetchEventsByScanning(events);
  }
}

// lib/avacloud.ts stops paging listContractTxHashes after 10 pages of 100, and the Data API
// answers newest-first, so past 1,000 contract transactions it is the *oldest* that are
// dropped — the same shape of loss as a clamped fallback scan and just as damaging, because
// loadOrgLedger accumulates issued and redeemed from zero: a history missing its beginning
// does not draw a shorter curve, it draws a business that has barely issued anything and
// owes almost nothing. That is why this path can no longer report partial: false.
//
// A list that arrives at the cap is the signal available from here: if the contract has had
// more than 1,000 transactions the list is necessarily full, so a full list means "assume
// there is history behind it". It is a mirror of avacloud.ts's loop rather than a flag that
// loop returns because that file is not this change's to edit — and it is the better home
// for this, since only it can see the nextPageToken that survived the last page and settle
// the question exactly. The approximation errs in both directions by a page run's worth of
// failed transactions, which listContractTxHashes filters out: a truncated run containing
// three reverted approvals hands back 997 and reads as complete, and a contract sitting at
// exactly 1,000 successful transactions reads as truncated. Those cases cost a "recent
// activity only" pill on a complete history or its absence for one more poll, against a
// liability curve presented as whole while starting from the middle.
const DATA_API_TX_CAP = 10 * 100;

async function fetchEventsViaDataApi(events: PreparedEvent[]): Promise<EventFetch> {
  const hashes = await listContractTxHashes(CHAIN.id);
  const rpc = getRpcClient({ client, chain: CHAIN });

  const out: ScannedLogs = [];
  // Small batches: kind to the RPC, and ~an org's whole history is a dozen receipts.
  const BATCH = 8;
  for (let i = 0; i < hashes.length; i += BATCH) {
    const receipts = await Promise.all(
      hashes.slice(i, i + BATCH).map((hash) =>
        eth_getTransactionReceipt(rpc, { hash: hash as `0x${string}` })
      )
    );
    for (const receipt of receipts) {
      const parsed = parseEventLogs({ logs: receipt.logs, events });
      out.push(...(parsed as typeof out));
    }
  }
  return { logs: out, partial: hashes.length >= DATA_API_TX_CAP };
}

/**
 * What a completed scan found, the height it had read up to, and the oldest block it
 * covers, per set of events asked for. The ledger hooks re-poll every 20 seconds, so
 * without this each tick re-walked the same 500 windows to rediscover the same logs; with
 * it, a resumed tick scans only the recent blocks.
 *
 * The hazard this cache has to respect is not a reorg. A log we have read cannot
 * un-happen — the C-Chain finalises a block before eth_blockNumber reports it. The danger
 * runs the other way: recording a log we were not yet *able* to read as read. The height
 * comes from eth_blockNumber, but the logs come from thirdweb Insight, which is where
 * getContractEvents looks first (it defaults to useIndexer: true and only falls back to
 * eth_getLogs when Insight throws), and an indexer is always some blocks behind the tip.
 * Even on the fallback path api.avax.network is load-balanced, so the node answering
 * getLogs can be behind the node that answered eth_blockNumber. If a resumed scan simply
 * started above the cached height, an approval that landed seconds before that height was
 * read would be marked scanned without ever being fetched, and nothing would look at
 * those blocks again for the life of the tab — on a product whose headline problem is
 * getting the first approvals to land, silently dropping the freshest ones from the only
 * view of them is the worst failure this file could have. So `upTo` is a high-water mark
 * for bookkeeping only: a resumed scan re-reads RESUME_OVERLAP blocks below it and
 * dedupes, rather than trusting the height.
 */
const scanned = new Map<string, { upTo: bigint; oldest: bigint; logs: ScannedLogs }>();

/**
 * How far below the last scan's high-water mark a resumed scan starts again. 500 blocks is
 * ~17 minutes of 2-second C-Chain blocks, comfortably more than any indexer lag we have
 * seen, and five re-read windows per tick is nothing beside the 500 a cold start walks.
 */
const RESUME_OVERLAP = WINDOW * 5n;

/** A log's identity, for deduping the blocks a resumed scan deliberately re-reads. */
const logKey = (log: ScannedLogs[number]) => `${log.transactionHash}:${log.logIndex}`;

/**
 * The heartbeat a running scan keeps: the moment it last finished a window. Mutable and
 * shared with the in-flight entry below on purpose, so the liveness test reads the walk's
 * own progress rather than a clock started before it. A walk abandoned as wedged keeps
 * stamping the object it was given, which is by then nobody's, so it cannot revive itself
 * by stamping its replacement's.
 */
type ScanProgress = { lastWindowAt: number };

/**
 * Scans in progress, so a poll tick joins the running scan instead of starting a rival
 * one — carrying that heartbeat, because joining is only safe while the scan is still
 * alive. thirdweb installs an AbortController only when `requestTimeoutMs` is passed
 * (node_modules/thirdweb/dist/esm/utils/fetch.js) and nothing here passes one, so a single
 * wedged socket inside the 500-window walk leaves the promise pending for ever. Without a
 * liveness test, every later tick would join that dead promise and the ledger would never
 * load again in this tab — before the in-flight guard existed a hung request at least
 * healed itself on the next tick, and that property has to survive the guard.
 */
const scansInFlight = new Map<
  string,
  { progress: ScanProgress; promise: Promise<EventFetch> }
>();

/**
 * How long a scan may go without finishing a single window before a poll tick gives up on
 * it and starts a fresh walk.
 *
 * Measured from the last completed window, not from the scan's start, and the difference is
 * the whole point. A cold walk is up to MAX_SCAN_WINDOWS (500) windows, and
 * getContractEvents opens every one of them with its own eth_blockNumber before it asks for
 * logs at all (see node_modules/thirdweb/dist/esm/event/actions/get-events.js), so a cold
 * scan is some 1,000 sequential round trips. At 150ms each — unremarkable on mobile data —
 * that is two and a half minutes of entirely healthy scanning. A 60-second deadline counted
 * from the start therefore declared a *working* scan dead somewhere around window 200 and
 * started another walk, which the next tick would also abandon, and so on: the very RPC
 * storm MAX_SCAN_WINDOWS exists to prevent, with no scan ever reaching the end and the
 * ledger never arriving. Raising the number instead would only have moved the guess, since
 * nothing bounds how slow a legitimate link is; a heartbeat distinguishes the two cases
 * outright. A slow scan keeps stamping and every tick joins it; a socket wedged mid-window
 * stamps nothing and is given up on one period later, which is where the self-healing lives.
 */
const SCAN_STALL_MS = 60_000;

/** topic0 per event, which is exactly what makes two callers' event sets the same scan. */
const scanKey = (events: PreparedEvent[]) => events.map((e) => e.hash).join(",");

function fetchEventsByScanning(events: PreparedEvent[]): Promise<EventFetch> {
  const key = scanKey(events);

  // useAsync's cleanup only suppresses setState; it cannot abort a loop that is already
  // running (lib/hooks.ts). So the guard has to live here, or a 20-second poll on a slow
  // scan simply runs two of them, then three. We stop joining only once the running walk
  // has gone SCAN_STALL_MS without finishing a window: a promise we can neither abort nor
  // time out is indistinguishable from a dead one, and one duplicate scan costs far less
  // than a ledger that never arrives — but a walk that is still landing windows is not that
  // promise, and replacing it is how a slow page turns into an RPC storm.
  const running = scansInFlight.get(key);
  if (running && Date.now() - running.progress.lastWindowAt < SCAN_STALL_MS) {
    return running.promise;
  }

  const progress: ScanProgress = { lastWindowAt: Date.now() };
  const entry = { progress, promise: scanWindows(key, events, progress) };
  scansInFlight.set(key, entry);
  // Clear the entry once it settles, but only while it is still the current one: a scan
  // abandoned as wedged must not evict the replacement that is by then doing the real
  // work. The swallowed rejection is bookkeeping only — the caller still sees the real
  // rejection on `entry.promise`; this branch exists so the cleanup does not register as
  // an unhandled one.
  void entry.promise
    .catch(() => {})
    .finally(() => {
      if (scansInFlight.get(key) === entry) scansInFlight.delete(key);
    });
  return entry.promise;
}

// The truncation warning fires from a 20-second poll, so it has to be throttled or it is
// noise nobody reads. It used to be gated on "first scan of this session" instead, which
// hid it from exactly the person who opens the console an hour into an outage wondering
// why the liability curve is short. Once every ten minutes per tab is loud enough to find
// and quiet enough to keep.
const TRUNCATION_WARN_EVERY_MS = 10 * 60_000;
let lastTruncationWarnAt = 0;

function warnTruncated(oldest: bigint) {
  if (lastTruncationWarnAt && Date.now() - lastTruncationWarnAt < TRUNCATION_WARN_EVERY_MS) {
    return;
  }
  lastTruncationWarnAt = Date.now();
  console.warn(
    `[ubu-tangaza] Block scanning reaches back only ${MAX_LOOKBACK} blocks, to block ${oldest}, ` +
      `so anything older is missing from this view until the AvaCloud Data API answers again.` +
      (CONFIGURED_DEPLOY_BLOCK > 0n
        ? ""
        : " NEXT_PUBLIC_DEPLOY_BLOCK is also unset — set it from contracts/deployments.json.")
  );
}

async function scanWindows(
  key: string,
  events: PreparedEvent[],
  progress: ScanProgress
): Promise<EventFetch> {
  const rpc = getRpcClient({ client, chain: CHAIN });
  const latest = await eth_blockNumber(rpc);
  // First sign of life before the walk proper: the height came back, so the socket is
  // answering and the poll ticks that arrive during the windows below should join us.
  progress.lastWindowAt = Date.now();

  const floor = latest > MAX_LOOKBACK ? latest - MAX_LOOKBACK : 0n;
  const earliest = DEPLOY_BLOCK > floor ? DEPLOY_BLOCK : floor;

  // A cached scan can only be resumed while its range still meets ours. If the clamp has
  // climbed past where it stopped — the Data API came back, served the page for a day or
  // more, then failed again — the blocks in between are a hole no scan will ever fill, and
  // extending the entry would publish the logs either side of that hole as a continuous
  // history. A short history is recoverable; one with a gap in the middle silently
  // mis-states every running total. So treat a stale entry as a cold start.
  const cached = scanned.get(key);
  const previous = cached && cached.upTo + 1n >= earliest ? cached : undefined;
  if (cached && !previous) scanned.delete(key);

  // Resume below the high-water mark, never at it — see the note on `scanned`. Only a
  // first (or stale) scan pays the full walk.
  const resumeFrom = previous ? previous.upTo + 1n - RESUME_OVERLAP : earliest;
  const start = resumeFrom > earliest ? resumeFrom : earliest;

  // The bottom of the history we end up holding is wherever the first uninterrupted scan
  // of this chain of resumes began, not where this walk begins.
  const oldest = previous ? previous.oldest : earliest;
  const partial = oldest > DEPLOY_BLOCK;
  if (partial) warnTruncated(oldest);

  const out: ScannedLogs = previous ? [...previous.logs] : [];
  const seen = new Set(out.map(logKey));

  for (let from = start; from <= latest; from += WINDOW) {
    const to = from + WINDOW - 1n > latest ? latest : from + WINDOW - 1n;
    const batch = await getContractEvents({
      contract,
      events,
      fromBlock: from,
      toBlock: to,
    });
    // Stamp every window, not every few: this is the only evidence a poll tick has that a
    // walk 300 windows deep is slow rather than hung.
    progress.lastWindowAt = Date.now();
    for (const log of batch) {
      // The overlap re-reads blocks already folded in, so the same log arrives twice.
      // Appending it twice would double-count issuedKES and redeemedKES in loadOrgLedger
      // and show every credit in the recent feed two or three times over.
      const id = logKey(log);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(log);
    }
  }

  // Do not let an abandoned scan overwrite a newer entry: if a walk we gave up on as
  // wedged finally settles after its replacement has written, its logs stop at an older
  // tip and are the poorer of the two.
  const current = scanned.get(key);
  if (!current || current.upTo <= latest) scanned.set(key, { upTo: latest, oldest, logs: out });

  return { logs: out, partial };
}

export interface LedgerPoint {
  timestamp: number;
  issuedKES: number;
  redeemedKES: number;
  outstandingKES: number;
  kind: "earned" | "redeemed";
}

export interface AdvocateRow {
  address: string;
  activities: number;
  creditsEarned: number;
  streak: number;
}

export interface OrgActivity {
  kind: "earned" | "redeemed" | "approved" | "exhausted";
  advocate: string;
  timestamp: number;
  valueKES?: number;
  creditId?: string;
}

export interface OrgLedger {
  points: LedgerPoint[];
  leaderboard: AdvocateRow[];
  recent: OrgActivity[];
  totalActivities: number;
  /** True once the org has hit its cap and an approval failed to mint. */
  exhausted: boolean;
  /**
   * True when this was folded from a truncated history rather than the whole of it —
   * either a clamped fallback scan or an indexed read that hit the Data API's page cap.
   * The totals below all accumulate from zero over whatever logs arrived, so a
   * truncated scan does not shorten the liability curve, it moves it: the series starts
   * near zero outstanding and the business reads as owing almost nothing. Every screen
   * that draws `points` has to say the history is incomplete instead of presenting the
   * curve as the liability.
   */
  partial: boolean;
}

/**
 * Folds the org's event history into everything the org dashboards need: the liability
 * curve, the leaderboard, and a recent-activity feed. "History" is as much of it as
 * fetchEvents could reach — the newest 1,000 contract transactions at most on the indexed
 * path, the last MAX_LOOKBACK blocks when the fallback scan truncated — which is what the
 * `partial` flag on the result exists to tell the caller.
 */
export async function loadOrgLedger(orgId: bigint): Promise<OrgLedger> {
  const { logs, partial } = await fetchEvents([
    rewardEarnedEvent,
    redeemedEvent,
    activityApprovedEvent,
    budgetExhaustedEvent,
  ]);

  const mine = logs.filter((l) => (l.args as { orgId?: bigint }).orgId === orgId);

  const points: LedgerPoint[] = [];
  const recent: OrgActivity[] = [];
  const byAdvocate = new Map<string, AdvocateRow>();

  let issued = 0;
  let redeemed = 0;
  let totalActivities = 0;
  let exhausted = false;

  const row = (address: string) => {
    const key = address.toLowerCase();
    let r = byAdvocate.get(key);
    if (!r) {
      r = { address: key, activities: 0, creditsEarned: 0, streak: 0 };
      byAdvocate.set(key, r);
    }
    return r;
  };

  // Chain order, so the running totals below are correct.
  const ordered = [...mine].sort((a, b) =>
    a.blockNumber === b.blockNumber
      ? Number(a.logIndex) - Number(b.logIndex)
      : Number(a.blockNumber - b.blockNumber)
  );

  for (const log of ordered) {
    const args = log.args as Record<string, unknown>;
    const advocate = String(args.advocate ?? "");
    const ts = Number((args.timestamp as bigint | undefined) ?? 0n) * 1000;

    switch (log.eventName) {
      case "ActivityApproved": {
        totalActivities += 1;
        const r = row(advocate);
        r.activities = Number(args.advocateActivityCount as bigint);
        r.streak = Number(args.streak as bigint);
        recent.push({ kind: "approved", advocate, timestamp: ts });
        break;
      }
      case "RewardEarned": {
        const value = Number(args.valueKES as bigint);
        issued += value;
        row(advocate).creditsEarned += 1;
        points.push({
          timestamp: ts,
          issuedKES: issued,
          redeemedKES: redeemed,
          outstandingKES: issued - redeemed,
          kind: "earned",
        });
        recent.push({
          kind: "earned",
          advocate,
          timestamp: ts,
          valueKES: value,
          creditId: String(args.creditId as bigint),
        });
        break;
      }
      case "Redeemed": {
        const value = Number(args.valueKES as bigint);
        redeemed += value;
        points.push({
          timestamp: ts,
          issuedKES: issued,
          redeemedKES: redeemed,
          outstandingKES: issued - redeemed,
          kind: "redeemed",
        });
        recent.push({
          kind: "redeemed",
          advocate,
          timestamp: ts,
          valueKES: value,
          creditId: String(args.creditId as bigint),
        });
        break;
      }
      case "BudgetExhausted": {
        // This event carries no timestamp — it is a state flag, not a ledger entry.
        exhausted = true;
        recent.push({ kind: "exhausted", advocate, timestamp: 0 });
        break;
      }
    }
  }

  const leaderboard = [...byAdvocate.values()].sort(
    (a, b) => b.creditsEarned - a.creditsEarned || b.activities - a.activities
  );

  return {
    points,
    leaderboard,
    recent: recent.reverse().slice(0, 40),
    totalActivities,
    exhausted,
    partial,
  };
}

export interface AdvocateHistoryEntry {
  kind: "submitted" | "approved" | "earned" | "redeemed";
  txHash: string;
  timestamp: number;
  valueKES?: number;
  creditId?: string;
}

/**
 * One wallet's whole on-chain story, newest first: what they recorded themselves,
 * what the org approved, the credits that minted, and the credits they burned.
 *
 * This exists so an advocate can point a wallet — ours, or Core, or anything holding
 * the same account — at their history and see every entry as a real transaction. The
 * chain is the record; this just reads it back.
 *
 * `partial` is ignored here on purpose, unlike in loadOrgLedger: this is a list of
 * individual entries, already capped at the 30 newest, so a truncated history — by either
 * path — costs a member old rows off the bottom of a list that was never claiming to be
 * complete. Nothing here accumulates, so nothing here can be made wrong by a missing
 * older log.
 */
export async function loadAdvocateHistory(
  advocate: string,
  orgId: bigint
): Promise<AdvocateHistoryEntry[]> {
  const { logs } = await fetchEvents([
    activitySubmittedEvent,
    activityApprovedEvent,
    rewardEarnedEvent,
    redeemedEvent,
  ]);

  const me = advocate.toLowerCase();
  const out: AdvocateHistoryEntry[] = [];

  for (const log of logs) {
    const args = log.args as Record<string, unknown>;
    if (String(args.advocate ?? "").toLowerCase() !== me) continue;
    if ((args.orgId as bigint) !== orgId) continue;

    const base = {
      txHash: log.transactionHash,
      timestamp: Number((args.timestamp as bigint | undefined) ?? 0n) * 1000,
    };

    switch (log.eventName) {
      case "ActivitySubmitted":
        out.push({ kind: "submitted", ...base });
        break;
      case "ActivityApproved":
        out.push({ kind: "approved", ...base });
        break;
      case "RewardEarned":
        out.push({
          kind: "earned",
          ...base,
          valueKES: Number(args.valueKES as bigint),
          creditId: String(args.creditId as bigint),
        });
        break;
      case "Redeemed":
        out.push({
          kind: "redeemed",
          ...base,
          valueKES: Number(args.valueKES as bigint),
          creditId: String(args.creditId as bigint),
        });
        break;
    }
  }

  return out.sort((a, b) => b.timestamp - a.timestamp).slice(0, 30);
}
