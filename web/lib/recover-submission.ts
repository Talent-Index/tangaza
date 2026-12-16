import { getContractEvents } from "thirdweb";
import { eth_blockNumber, getRpcClient } from "thirdweb/rpc";
import { CHAIN } from "./chain";
import { client, contract } from "./client";
import { activityApprovedEvent, activitySubmittedEvent } from "./events";
import { accountHasCode } from "./warmup";

/**
 * Windows of 100 blocks because that is all Avalanche's PUBLIC mainnet RPC allows for
 * eth_getLogs — 100 inclusive is accepted, 101 comes back "block range too large" — and
 * this must work on the RPC fallback path, not just via Insight. lib/events.ts scans in
 * the same 100-block windows for the same reason. 18 windows ≈ 1,800 blocks ≈ an hour of
 * 2-second C-Chain blocks — a stuck op resolves well within it — and only the recovery
 * path pays for the extra calls.
 */
const WINDOW = 100n;
const LOOKBACK_WINDOWS = 18;

/**
 * Which submission a recovery lookup is asking about.
 *
 * `proofHash` is the identity: since migration 026 it commits to a random per-submission
 * salt as well as the proof URL (lib/proof.ts), so two referrals by the same ambassador
 * in the same business no longer hash alike. `activityType` exists for the rows that
 * predate that salt — they still hash the bare proof URL, and referrals carry no URL at
 * all, so an unsalted hash can still name several submissions. Comparing the type as well
 * narrows those collisions to submissions of the same engagement.
 *
 * Both live call sites fill it in: app/submit/page.tsx passes the chainCategory it is
 * about to submit, and app/org/page.tsx passes the queue item's activityType, in each case
 * the same number the contract call itself carries. It stays optional only so that the
 * comparison has a defined meaning for a caller that genuinely does not know the type —
 * such a caller gets the pre-026 behaviour, a match on (orgId, advocate, proofHash)
 * alone. Keep passing it from any new call site; a parameter nobody fills in is a guard
 * the next reader will trust and that is not actually running.
 */
export interface SubmissionLookup {
  orgId: bigint;
  advocate: string;
  proofHash: `0x${string}`;
  activityType?: number;
}

/**
 * Finds an ActivitySubmitted the advocate already managed to get on-chain.
 *
 * Why this exists: the first transaction a smart account ever sends also deploys the
 * account, and that heavier userOp regularly outlives the SDK's hardcoded 120s wait —
 * the client shows "timeout" while the op quietly mines a minute later. Retrying then
 * fails with AA25 ("another deployment operation for this sender is already being
 * processed") until the bundler clears. So before sending anything, and again after a
 * timeout, we simply look at the chain: if this submission is already there, use it
 * instead of sending a duplicate.
 *
 * What makes that safe is that the proof hash now names one submission rather than one
 * piece of evidence. Before the salt, a second referral hashed to the same value as the
 * first, found the first one's log here, and reported it as its own — so the second
 * referral was never recorded at all. Anything written before migration 026 still hashes
 * unsalted, which is why the activity type is compared too whenever the caller supplies
 * it, as app/submit/page.tsx does.
 */
export async function findSubmissionOnChain(p: SubmissionLookup): Promise<string | null> {
  const rpc = getRpcClient({ client, chain: CHAIN });
  const tip = await eth_blockNumber(rpc);
  const advocate = p.advocate.toLowerCase();

  for (let i = 0; i < LOOKBACK_WINDOWS; i++) {
    const toBlock = tip - WINDOW * BigInt(i);
    const fromBlock = toBlock - WINDOW + 1n;
    const events = await getContractEvents({
      contract,
      events: [activitySubmittedEvent],
      fromBlock: fromBlock > 0n ? fromBlock : 0n,
      toBlock,
    });

    // Newest first, so a retry picks up the latest matching record.
    for (const e of [...events].reverse()) {
      const args = e.args as {
        orgId: bigint;
        advocate: string;
        proofHash: `0x${string}`;
        activityType: number;
      };
      if (
        args.orgId === p.orgId &&
        args.advocate.toLowerCase() === advocate &&
        args.proofHash === p.proofHash &&
        (p.activityType === undefined || Number(args.activityType) === p.activityType)
      ) {
        return e.transactionHash;
      }
    }
  }
  return null;
}

/** Keep looking for a while — the op that "timed out" usually mines shortly after. */
export async function awaitSubmissionOnChain(
  p: SubmissionLookup,
  timeoutMs = 90_000,
  intervalMs = 5_000
): Promise<string | null> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const tx = await findSubmissionOnChain(p);
    if (tx) return tx;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}


/**
 * Same rescue, approval-side: an approval userOp that outlives the SDK's wait is
 * usually still in flight, and the org clicking Approve again is how duplicates and
 * AA25 lockouts happen. Watch the chain for the ActivityApproved that matches this
 * exact submission instead.
 *
 * Same identity rules as the submission side: the salted proof hash is what makes
 * "this exact submission" true, and the activity type — which app/org/page.tsx passes from
 * the queue item — is the extra guard for the unsalted rows, where one approval log could
 * otherwise answer for a different engagement entirely.
 */
export async function findApprovalOnChain(p: SubmissionLookup): Promise<string | null> {
  const rpc = getRpcClient({ client, chain: CHAIN });
  const tip = await eth_blockNumber(rpc);
  const advocate = p.advocate.toLowerCase();

  for (let i = 0; i < LOOKBACK_WINDOWS; i++) {
    const toBlock = tip - WINDOW * BigInt(i);
    const fromBlock = toBlock - WINDOW + 1n;
    const events = await getContractEvents({
      contract,
      events: [activityApprovedEvent],
      fromBlock: fromBlock > 0n ? fromBlock : 0n,
      toBlock,
    });
    for (const e of [...events].reverse()) {
      const args = e.args as {
        orgId: bigint;
        advocate: string;
        proofHash: `0x${string}`;
        activityType: number;
      };
      if (
        args.orgId === p.orgId &&
        args.advocate.toLowerCase() === advocate &&
        args.proofHash === p.proofHash &&
        (p.activityType === undefined || Number(args.activityType) === p.activityType)
      ) {
        return e.transactionHash;
      }
    }
  }
  return null;
}

export async function awaitApprovalOnChain(
  p: SubmissionLookup,
  timeoutMs = 4 * 60_000,
  intervalMs = 6_000
): Promise<string | null> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const tx = await findApprovalOnChain(p);
    if (tx) return tx;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}


/**
 * Waits for the account contract to exist. AA10 means a deployment op for this
 * sender is already sitting in the bundler mempool — usually the sign-in warmup.
 * When that op mines, the account has code, initCode conflicts disappear, and the
 * caller can simply retry its real operation as a light op.
 */
export async function awaitAccountDeployed(
  address: string,
  timeoutMs = 3 * 60_000,
  intervalMs = 6_000
): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    // Shared with the warmup registry, so a confirmed deployment is remembered once
    // rather than re-queried by every caller.
    if (await accountHasCode(address).catch(() => false)) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}
