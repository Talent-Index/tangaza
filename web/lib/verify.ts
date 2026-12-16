import "server-only";
import { createPublicClient, http, parseAbiItem, parseEventLogs } from "viem";
import { VIEM_CHAIN } from "./viem-chain";
import { RPC_URL } from "./rpc";
import { CONTRACT_ADDRESS } from "./client";
import { proofHashOf } from "./proof";
import { orgActionMessage, type OrgAction } from "./org-action";
import { outreachActionMessage, type OutreachAction } from "./outreach-action";

/**
 * Proving that the account named in a request actually sent it.
 *
 * Without this, POST /api/activities takes anyone's word for who they are: you could
 * file submissions under someone else's address, or stuff the leaderboard, with curl.
 * The contract still gates real minting, so no money moves — but the queue a business
 * reads to decide who gets paid should not be open to strangers.
 *
 * Advocates hold ERC-4337 smart accounts, so `account.address` is a contract, not an
 * EOA. A signature from one cannot be ecrecover'd — it has to be checked by calling
 * ERC-1271 on the account, or ERC-6492 if the account has not been deployed yet
 * (which is the common case, since deployment is deferred to the first transaction).
 *
 * viem's *public client action* `verifyMessage` handles both. Note this is not the
 * same function as the bare `verifyMessage` exported from "viem", which is EOA-only
 * and would reject every smart account it ever saw. They share a name.
 *
 * Deliberately uses the public Avalanche RPC rather than thirdweb: a thirdweb client
 * id is domain-restricted and a serverless function sends no Origin header, so it
 * would need a secret key this path does not otherwise require.
 */
const publicClient = createPublicClient({
  chain: VIEM_CHAIN,
  transport: http(RPC_URL),
});

/**
 * How stale a signature may be. Long enough for a slow phone, short enough to matter.
 *
 * The timestamp lives inside the signed message, stamped by the signer's own device,
 * and the signature covers it — so a browser cannot correct it after the fact. A budget
 * Android with automatic date and time switched off, or one that spent a week with a
 * flat battery, is routinely wrong by hours, and comparing that against the server's
 * clock used to lock its owner out of every approver write with "please try again",
 * advice that reproduces the same skew forever. Widening the window until such a phone
 * fits is not the fix either: the window is the only thing limiting how long a captured
 * signature stays usable.
 *
 * So the window stays and is split in two. A signature may be up to SIGNATURE_WINDOW_MS
 * old, because a slow request on a slow network genuinely takes time, but only
 * FUTURE_SKEW_MS ahead of us, because nothing legitimate signs for later — that side
 * only has to absorb the small drift of a phone that is otherwise set correctly. And
 * when the gap is wider than any network delay could explain, the refusal names the
 * device clock instead of asking for a retry that cannot work.
 */
export const SIGNATURE_WINDOW_MS = 5 * 60 * 1000;
export const FUTURE_SKEW_MS = 2 * 60 * 1000;
const CLOCK_IS_WRONG_MS = 10 * 60 * 1000;

/** "7 minutes", "4 hours", "2 days" — enough for someone to recognise their own clock. */
function roughly(ms: number): string {
  const minutes = Math.max(Math.round(ms / 60_000), 1);
  if (minutes < 90) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"}`;
}

export type VerifyResult = { ok: true } | { ok: false; reason: string };

/**
 * Whether a signed-at timestamp is usable at all, as distinct from merely stale.
 *
 * This has to be answerable *before* the canonical message is built, not only inside
 * verifySignedText. Every message builder embeds `new Date(ts).toISOString()`
 * (lib/org-action.ts, lib/advocate-action.ts, lib/outreach-action.ts, lib/pledge.ts),
 * and every caller passes the finished message as an *argument* to the verifier — so a
 * request that simply left `ts` out, where `Number(undefined)` is NaN, threw
 * `RangeError: Invalid time value` while the argument list was still being assembled.
 * The guard inside verifySignedText never ran, and a plain unauthenticated request was
 * answered with HTTP 500 instead of 401: an error that reads as "the server is broken"
 * rather than "sign this", and that pages whoever is watching production.
 *
 * Zero and negative are missing timestamps that survived a Number() cast — Number(null)
 * is 0 — rather than signatures from 1970, which is why they are refused here instead
 * of reaching the skew message and being reported as a clock decades behind ours.
 */
export const SIGNED_AT_REQUIRED = "Signed-at timestamp is required";

export function isUsableSignedAt(ts: number): boolean {
  return Number.isFinite(ts) && ts > 0;
}

/**
 * Reads a receipt, giving the node a moment to catch up.
 *
 * The hash we are handed came from the bundler's view of the chain. This reads the
 * public Avalanche RPC — a different, load-balanced set of nodes — and the two are
 * routinely a block or two apart. A single immediate read therefore fails sometimes
 * on transactions that genuinely landed, and the cost of that is the worst kind of
 * wrong: the advocate's submission *is* on-chain, and the app tells them it isn't.
 *
 * So retry across a couple of C-Chain blocks before believing the answer. Deliberately
 * short — this runs inside a serverless request, and a hash that was never real
 * should still fail quickly rather than burn the whole function budget.
 */
const RECEIPT_RETRIES = [1_500, 3_000];

async function receiptFor(txHash: `0x${string}`) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await publicClient.getTransactionReceipt({ hash: txHash });
    } catch {
      if (attempt >= RECEIPT_RETRIES.length) return null;
      await new Promise((r) => setTimeout(r, RECEIPT_RETRIES[attempt]));
    }
  }
}

/**
 * The generic form: does this account vouch for this exact text, recently?
 *
 * Both the activity signature and the business pledge reduce to this. Smart accounts
 * are the reason it cannot be a one-liner — see the note at the top of the file.
 */
export async function verifySignedText(p: {
  address: string;
  message: string;
  signature: string;
  ts: number;
}): Promise<VerifyResult> {
  if (!p.signature) return { ok: false, reason: "Signature is required" };
  // Kept for anyone who calls this directly with a message they built themselves; the
  // gates below check it earlier, before the message exists. See isUsableSignedAt.
  if (!isUsableSignedAt(p.ts)) return { ok: false, reason: SIGNED_AT_REQUIRED };
  const ageMs = Date.now() - p.ts;
  const fromTheFuture = ageMs < -FUTURE_SKEW_MS;
  if (ageMs > SIGNATURE_WINDOW_MS || fromTheFuture) {
    const gap = Math.abs(ageMs);
    // A timestamp ahead of ours is a clock whatever its size, because nothing signs for
    // later; one behind ours is a slow request up to a point, and past that point it is
    // a clock as well. Only the slow request is worth trying again.
    if (fromTheFuture || gap > CLOCK_IS_WRONG_MS) {
      return {
        ok: false,
        reason:
          `Your device's clock is ${roughly(gap)} ${ageMs > 0 ? "behind" : "ahead of"} ours, ` +
          "so we can't tell when you signed. Set its date and time to automatic, then sign again.",
      };
    }
    return { ok: false, reason: "That signature has expired — please try again" };
  }

  try {
    const valid = await publicClient.verifyMessage({
      address: p.address as `0x${string}`,
      message: p.message,
      signature: p.signature as `0x${string}`,
    });
    return valid ? { ok: true } : { ok: false, reason: "Signature does not match that account" };
  } catch (err) {
    const detail = err instanceof Error ? err.message.split("\n")[0] : String(err);
    return { ok: false, reason: `Could not verify signature: ${detail}` };
  }
}

/**
 * The org's approver, read from the contract — the same source of truth the UI uses
 * (lib/reads.ts resolveOrgAccess). Read on-chain, not from the `orgs` table, because
 * the seeded pilot org has no approver row there; the chain has always known it.
 */
const GET_ORG_ABI = [
  {
    inputs: [{ name: "orgId", type: "uint256" }],
    name: "getOrg",
    outputs: [
      {
        components: [
          { name: "name", type: "string" },
          { name: "approver", type: "address" },
          { name: "emissionCapKES", type: "uint256" },
          { name: "issuedKES", type: "uint256" },
          { name: "redeemedKES", type: "uint256" },
          { name: "approvedActivities", type: "uint256" },
          { name: "active", type: "bool" },
          { name: "exists", type: "bool" },
        ],
        name: "",
        type: "tuple",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
] as const;

async function onChainApprover(orgId: string): Promise<string | null> {
  let id: bigint;
  try {
    id = BigInt(orgId);
  } catch {
    return null;
  }
  try {
    const org = await publicClient.readContract({
      address: CONTRACT_ADDRESS as `0x${string}`,
      abi: GET_ORG_ABI,
      functionName: "getOrg",
      args: [id],
    });
    return org.exists ? org.approver.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Proving approver-ship in order to *read* an org's own queue, rather than to write.
 *
 * ORG_ACTIONS (lib/org-action.ts) lists writes only, because until GET /api/activities
 * had to tell a business apart from a stranger no read had anything to prove. The
 * browser signs from that isomorphic list and the server rebuilds the same text, so the
 * two halves of this one action live in two files: the string below is the server's,
 * and `ORG_ACTIONS.queueRead` carrying the identical string is the browser's. Keeping
 * them equal is the whole contract — a mismatch shows up as "signature does not match
 * that account" on a signature that is perfectly good.
 */
export const QUEUE_READ_ACTION = "queue.read";
export type QueueReadAction = typeof QUEUE_READ_ACTION;

/**
 * Authorises an off-chain business mutation: the caller must sign the canonical
 * action message AND be the org's registered approver.
 *
 * Off-chain writes (campaigns, levels, engagements) have no on-chain gate, so this is
 * the whole of their authorisation. Mirrors the pledge check: rebuild the exact text
 * the browser signed (see lib/org-action.ts), verify it ERC-1271/6492-aware, then
 * confirm the signer is the org's on-chain approver.
 *
 * Also used by the one read that needs the same proof, hence QueueReadAction in the
 * action type: an org's submission queue carries personal detail about its members,
 * and "is this caller the approver" is exactly the question that read asks too.
 */
export async function requireApprover(p: {
  orgId: string;
  address: string;
  action: OrgAction | QueueReadAction;
  ts: number;
  signature: string;
}): Promise<VerifyResult> {
  if (!p.address) return { ok: false, reason: "address is required" };
  if (!isUsableSignedAt(p.ts)) return { ok: false, reason: SIGNED_AT_REQUIRED };

  const signed = await verifySignedText({
    address: p.address,
    message: orgActionMessage({
      orgId: p.orgId,
      address: p.address,
      action: p.action,
      ts: p.ts,
    }),
    signature: p.signature,
    ts: p.ts,
  });
  if (!signed.ok) return signed;

  const approver = await onChainApprover(p.orgId);
  if (!approver) return { ok: false, reason: "No such business" };
  if (approver !== p.address.toLowerCase()) {
    return { ok: false, reason: "That account is not this business's approver" };
  }
  return { ok: true };
}

const OWNER_ABI = [
  {
    inputs: [],
    name: "owner",
    outputs: [{ name: "", type: "address" }],
    stateMutability: "view",
    type: "function",
  },
] as const;

/**
 * Accounts allowed into the outreach console besides the contract owner, from
 * OUTREACH_ADMINS (comma-separated addresses, server-only). The owner key deploys
 * contracts and rotates approvers, so it should not have to live in a browser wallet
 * just to read a tracker — list the account you normally sign in with here instead.
 */
function outreachAdmins(): string[] {
  return (process.env.OUTREACH_ADMINS ?? "")
    .split(",")
    .map((a) => a.trim().toLowerCase())
    .filter((a) => /^0x[0-9a-f]{40}$/.test(a));
}

/**
 * Authorises an outreach-console action: the caller must sign the canonical message AND
 * be either listed in OUTREACH_ADMINS or be the contract owner, read from the chain —
 * the same account /admin treats as the platform operator.
 */
export async function requireOwner(p: {
  address: string;
  action: OutreachAction;
  ts: number;
  signature: string;
  /** Binds the signature to one object (e.g. a tracker row id) — must match what was signed. */
  detail?: string;
}): Promise<VerifyResult> {
  if (!p.address) return { ok: false, reason: "address is required" };
  if (!isUsableSignedAt(p.ts)) return { ok: false, reason: SIGNED_AT_REQUIRED };

  const signed = await verifySignedText({
    address: p.address,
    message: outreachActionMessage({ address: p.address, action: p.action, ts: p.ts, detail: p.detail }),
    signature: p.signature,
    ts: p.ts,
  });
  if (!signed.ok) return signed;

  if (outreachAdmins().includes(p.address.toLowerCase())) return { ok: true };

  let owner: string;
  try {
    owner = (
      await publicClient.readContract({
        address: CONTRACT_ADDRESS as `0x${string}`,
        abi: OWNER_ABI,
        functionName: "owner",
      })
    ).toLowerCase();
  } catch {
    return { ok: false, reason: "Could not read the contract owner" };
  }
  if (owner !== p.address.toLowerCase()) {
    return {
      ok: false,
      reason: "This account isn't allowed in the outreach console. Add it to OUTREACH_ADMINS.",
    };
  }
  return { ok: true };
}

/* ------------------------------------------------------------- approval receipts */

const ACTIVITY_APPROVED = parseAbiItem(
  "event ActivityApproved(uint256 indexed orgId, address indexed advocate, uint8 activityType, bytes32 proofHash, uint256 advocateActivityCount, uint256 streak, uint256 timestamp)"
);

/**
 * Checks that an approval actually happened, rather than trusting the caller's word.
 *
 * PATCH used to accept any string as a txHash, so anyone could mark any submission
 * approved and move the leaderboard. There is no need for a session to fix that: the
 * contract already refuses approvals from anyone but the org's registered approver, so
 * the presence of an ActivityApproved log *is* the authorisation proof. We just have to
 * go and look.
 *
 * Matching on proofHash is what stops one genuine approval being replayed to close out
 * a different submission, and it only works because the hash commits to a per-submission
 * salt as well as the proof (see lib/proof.ts). Without the salt a referral — which
 * carries no proof URL at all — hashed to keccak256("") like every other referral by
 * that member under that org, so one real approval receipt satisfied this check for all
 * of their other pending rows, and each replay added an approved submission to the
 * ledger the business is told it owes against. The salt is read from the stored row, so
 * a receipt only ever matches the one submission it was sent for. Rows written before
 * migration 026 have no salt and fall back to the unsalted hash, which is still exactly
 * what their transaction recorded.
 */
export async function verifyApprovalReceipt(p: {
  txHash: string;
  orgId: string;
  advocate: string;
  proofUrl: string;
  proofSalt?: string;
}): Promise<VerifyResult> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(p.txHash)) {
    return { ok: false, reason: "That is not a transaction hash" };
  }

  // Also the "invented hash" case: no such transaction on this chain.
  const receipt = await receiptFor(p.txHash as `0x${string}`);
  if (!receipt) {
    return { ok: false, reason: `No such transaction on ${VIEM_CHAIN.name}` };
  }

  if (receipt.status !== "success") {
    return { ok: false, reason: "That transaction reverted" };
  }

  const logs = parseEventLogs({
    abi: [ACTIVITY_APPROVED],
    logs: receipt.logs,
  }).filter((l) => l.address.toLowerCase() === CONTRACT_ADDRESS.toLowerCase());

  if (logs.length === 0) {
    return { ok: false, reason: "That transaction approved nothing" };
  }

  // Computed exactly as the org surface computes it before sending the transaction,
  // salt included — the org page reads the salt off the queue row it is approving.
  const expected = proofHashOf(p.proofUrl, p.proofSalt);
  const advocate = p.advocate.toLowerCase();

  const match = logs.some(
    (l) =>
      String(l.args.orgId) === String(p.orgId) &&
      l.args.advocate?.toLowerCase() === advocate &&
      l.args.proofHash === expected
  );

  if (!match) {
    return {
      ok: false,
      reason: "That approval was for a different submission",
    };
  }

  return { ok: true };
}

/* ----------------------------------------------------------- submission receipts */

const ACTIVITY_SUBMITTED = parseAbiItem(
  "event ActivitySubmitted(uint256 indexed orgId, address indexed advocate, uint256 indexed submissionId, uint8 activityType, bytes32 proofHash, uint256 timestamp)"
);

/**
 * Checks that the advocate really wrote this submission on-chain from their own wallet.
 *
 * This replaced the signed-message check: instead of verifying an ERC-1271 signature,
 * the server reads the transaction the advocate's smart account sent. `msg.sender`
 * inside submitActivity IS the advocate under ERC-4337, so a matching
 * ActivitySubmitted log is proof of origin the chain itself enforced.
 *
 * One tx could in principle back two POST bodies with the same proof — accepted: the
 * org's manual approval is the gate on anything that pays, and duplicate queue rows
 * with identical proof are visible to the reviewer.
 *
 * The salt has to be carried through here as well, because the advocate's wallet hashed
 * it into the proofHash their transaction recorded; verifying without it would compute a
 * different hash and reject a submission that genuinely landed. Submissions from clients
 * that send no salt keep verifying against the unsalted hash.
 */
export async function verifySubmissionReceipt(p: {
  txHash: string;
  orgId: string;
  advocate: string;
  proofUrl?: string;
  proofSalt?: string;
}): Promise<VerifyResult> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(p.txHash)) {
    return { ok: false, reason: "That is not a transaction hash" };
  }

  const receipt = await receiptFor(p.txHash as `0x${string}`);
  if (!receipt) {
    return {
      ok: false,
      reason:
        "Avalanche hasn't caught up with that transaction yet — press Send again in " +
        "a moment and we'll reuse the one you already sent, not file a second.",
    };
  }

  if (receipt.status !== "success") {
    return { ok: false, reason: "That transaction reverted" };
  }

  const logs = parseEventLogs({
    abi: [ACTIVITY_SUBMITTED],
    logs: receipt.logs,
  }).filter((l) => l.address.toLowerCase() === CONTRACT_ADDRESS.toLowerCase());

  if (logs.length === 0) {
    return { ok: false, reason: "That transaction recorded no submission" };
  }

  const expected = proofHashOf(p.proofUrl, p.proofSalt);
  const advocate = p.advocate.toLowerCase();

  const match = logs.some(
    (l) =>
      String(l.args.orgId) === String(p.orgId) &&
      l.args.advocate?.toLowerCase() === advocate &&
      l.args.proofHash === expected
  );

  return match
    ? { ok: true }
    : { ok: false, reason: "That transaction was for a different submission" };
}
