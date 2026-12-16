import { NextRequest, NextResponse } from "next/server";
import { isAddress } from "viem";
import { settleApprovedCashReward } from "@/lib/payments/hooks";
import { createActivity, decideActivity, getActivity, listActivities } from "@/lib/store";
import { isProofSalt } from "@/lib/proof";
import { ORG_ACTIONS } from "@/lib/org-action";
import {
  QUEUE_READ_ACTION,
  requireApprover,
  verifyApprovalReceipt,
  verifySubmissionReceipt,
} from "@/lib/verify";
import type { PendingActivity, PendingStatus } from "@/lib/types";

/**
 * The bridge between "customer submits" and "org approves on-chain".
 *
 *   POST   – customer submits an activity + proof URL  -> status: pending
 *   GET    – org (or customer) lists one scope's queue  ?orgId=1&status=pending
 *   PATCH  – mark approved/rejected AFTER the on-chain tx confirms
 *
 * Nothing here is authoritative about rewards. The chain is. This queue only
 * decides what the org sees in its approvals list.
 */

export const dynamic = "force-dynamic";

const VALID_STATUSES: PendingStatus[] = ["pending", "approved", "rejected"];

/**
 * The largest org id Postgres can be asked about.
 *
 * `submissions.org_id` is a `bigint` — signed 64-bit — and the queue read casts the
 * query-string value to that type inside the statement. Anything above this is not a
 * row that does not exist, it is an out-of-range error raised by the cast.
 */
const PG_BIGINT_MAX = 9_223_372_036_854_775_807n;

/**
 * The prefix verifySignedText puts on a failure it could not get an answer to, as
 * distinct from an answer of "no" (lib/verify.ts: the catch around `verifyMessage`
 * returns `Could not verify signature: <detail>`, a mismatch returns "Signature does
 * not match that account"). Matched as a literal because that module builds the string
 * inline and exports no constant for it; if it is ever reworded this read goes straight
 * back to answering 401 to an approver whose only problem was a flapping public RPC, so
 * the two have to move together.
 */
const RPC_UNREACHABLE_PREFIX = "Could not verify signature:";

/**
 * A queue row with the member's identity and the business's private reason removed.
 *
 * Named columns rather than a pick list of the survivors on purpose: a column added to
 * submissions later is far more likely to be another operational field than another piece
 * of personal detail, and a projection that drops unknown fields silently would hide it
 * from the org screens instead of from strangers. See the note in GET for what each of
 * these is and why it is not everybody's.
 */
function withoutPersonalDetail(a: PendingActivity): PendingActivity {
  const {
    advocateLabel: _label,
    advocateCurrentName: _name,
    note: _note,
    rejectionReason: _reason,
    ...rest
  } = a;
  return rest;
}

export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const status = params.get("status") ?? undefined;

  if (status && !VALID_STATUSES.includes(status as PendingStatus)) {
    return NextResponse.json(
      { error: `status must be one of ${VALID_STATUSES.join(", ")}` },
      { status: 400 }
    );
  }

  /**
   * A read has to say whose queue it is asking for.
   *
   * listActivities turns every missing filter into "no restriction" (the where clause is
   * `orgId is null or s.org_id = orgId`, lib/store.ts), so a GET with neither orgId nor
   * advocate answered with every submission every business has ever received, in one
   * request. Naming a scope is not on its own a privacy control — there are three live
   * orgs, so a loop over orgId=1,2,3 asks the same question in three requests — but it
   * is what makes the personal-detail rule below expressible at all: the rule differs
   * per scope, and a read with no scope has no rule to apply.
   */
  const orgId = params.get("orgId") ?? undefined;
  const advocate = params.get("advocate") ?? undefined;
  if (!orgId && !advocate) {
    return NextResponse.json(
      { error: "orgId or advocate is required — this queue is not listed in full" },
      { status: 400 }
    );
  }
  if (advocate && !isAddress(advocate)) {
    return NextResponse.json({ error: "advocate must be an address" }, { status: 400 });
  }
  // orgId goes to Postgres as `${orgId}::bigint` (lib/store.ts listActivities), so a
  // non-numeric one is not an empty result — it is a cast error inside the query, which
  // surfaces as HTTP 500 on a request that is merely malformed. Validated here for the
  // same reason the advocate address is, and before any row is read. Digits alone are
  // not enough to stop that 500: ?orgId=99999999999999999999 is twenty of them and
  // overflows the bigint it is cast to, which fails in exactly the same place. The digit
  // bound comes first so BigInt() is never handed a number long enough to be slow.
  if (orgId && (!/^\d{1,19}$/.test(orgId) || BigInt(orgId) > PG_BIGINT_MAX)) {
    return NextResponse.json(
      { error: "orgId must be a whole number no larger than 9223372036854775807" },
      { status: 400 }
    );
  }

  const activities = await listActivities({
    orgId,
    advocate,
    status: status as PendingStatus | undefined,
  });

  /**
   * Who may see the personal detail in these rows.
   *
   * A queue row carries more than "somebody did something": `advocateCurrentName` is the
   * member's real name, resolved across every business by the lateral join in
   * listActivities; `note` is what the member typed to tell the approver what happened,
   * which for the December referral engagements is the referred friend's name, because
   * that is what the submit form asks for; and `rejectionReason` is a business's private
   * reason for turning someone down. Published as a bulk list, that is a different
   * product from the one these people signed up to.
   *
   * So an org-scoped read answers with the queue's shape to anyone — ids, who (the
   * address, which the chain publishes anyway), what type, what weight, what status,
   * when, and the transactions — and with the personal columns only to the org's
   * registered approver, who signs for them the same way they sign every off-chain write
   * (lib/verify.ts requireApprover, with the signature in the query string because this
   * is a GET; it ages out inside the signature window, so a leaked URL stops working).
   * The browser half is lib/hooks.ts usePendingActivities, which signs once and reuses
   * the signature across poll ticks — without it, /org shows the front desk a queue of
   * anonymous rows with nothing written on them. The documented public read in
   * public/agents.md keeps working either way rather than turning into a 401 for every
   * third-party agent that already uses it.
   *
   * `proofUrl` and `proofSalt` stay in the open projection deliberately. The org page
   * recomputes the on-chain proof hash from exactly those two before it sends
   * approveActivityBatch (app/org/page.tsx, lib/proof.ts), so withholding them would not
   * hide a photo — it would make an approver spend real AVAX on a transaction whose log
   * can never match the stored row, leaving the submission stuck pending for ever. The
   * URL points at a public Cloudinary asset of a post the member chose to publish; the
   * name, the note and the rejection reason are the parts that are nobody else's.
   *
   * An advocate-scoped read is not narrowed this way: it is what a member's own home
   * screen reads, it is the only place they ever see why they were turned down, and the
   * signature that would scope it properly has no advocate read action to sign (ORG and
   * ADVOCATE actions are both write-only lists today). So anyone who takes an address off
   * the public leaderboard can still read that one member's history. That is a real hole
   * and it is named here rather than papered over.
   */
  if (!orgId) {
    return NextResponse.json({ activities });
  }

  const signature = params.get("signature");
  if (!signature) {
    return NextResponse.json({ activities: activities.map(withoutPersonalDetail) });
  }

  const ok = await requireApprover({
    orgId,
    address: params.get("address") ?? "",
    action: QUEUE_READ_ACTION,
    ts: Number(params.get("ts")),
    signature,
  });
  /**
   * A signature was offered and did not get us to "yes" — which is two different answers.
   *
   * requireApprover has to reach the public Avalanche RPC to decide: an ERC-1271
   * verifyMessage against the advocate's smart account, then getOrg for the registered
   * approver. This read is polled every few seconds by every open org tab, so across an
   * afternoon it will meet a rate-limited or flapping node, and that is not the caller
   * doing anything wrong.
   *
   * Neither of the other two answers fits it. Falling back to the stripped rows would
   * tell the front desk that every member had lost their name at once, and 401 would
   * tell the business's own approver that they are not the approver — and would have the
   * browser throw away a perfectly good signature and go back to the wallet for another.
   * So an unreachable chain is 503: no rows at all, and the client keeps both its
   * signature and the rows it last loaded until a later tick succeeds (lib/hooks.ts).
   *
   * The getOrg half cannot be told apart this way yet — onChainApprover swallows a
   * transport failure and returns null, which arrives here as "No such business" and is
   * answered 401. That costs one needless re-signature, not a stripped queue.
   *
   * The 503 says what happened in its own words instead of forwarding the verifier's:
   * that detail is a viem transport string, which carries the endpoint it called, and
   * AVALANCHE_RPC_URL may be a keyed provider URL kept server-side on purpose
   * (lib/rpc.ts). Nothing a caller can act on is lost — the answer is to try again.
   */
  if (!ok.ok) {
    if (ok.reason.startsWith(RPC_UNREACHABLE_PREFIX)) {
      return NextResponse.json(
        {
          error:
            "Could not reach Avalanche to check who you are — nothing is wrong with " +
            "your signature, so try again in a moment.",
        },
        { status: 503 }
      );
    }
    return NextResponse.json({ error: ok.reason }, { status: 401 });
  }

  return NextResponse.json({ activities });
}

export async function POST(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body must be JSON" }, { status: 400 });
  }

  const {
    orgId, advocate, advocateLabel, engagementTypeId, proofUrl, proofSalt, note,
    submitTx, campaignId,
  } =
    body as {
      orgId?: string;
      advocate?: string;
      advocateLabel?: string;
      engagementTypeId?: string;
      proofUrl?: string;
      proofSalt?: string;
      note?: string;
      submitTx?: string;
      campaignId?: string;
    };

  if (!orgId) {
    return NextResponse.json({ error: "orgId is required" }, { status: 400 });
  }
  if (!advocate || !isAddress(advocate)) {
    return NextResponse.json({ error: "advocate must be an address" }, { status: 400 });
  }
  if (!engagementTypeId || typeof engagementTypeId !== "string") {
    return NextResponse.json({ error: "engagementTypeId is required" }, { status: 400 });
  }

  // The note is what the approver reads to know what actually happened — a bare
  // proof link tells them nothing. The submit form enforces this before the wallet
  // signs anything; here it only stops hand-rolled requests.
  const noteText = typeof note === "string" ? note.trim().slice(0, 280) : "";
  if (!noteText) {
    return NextResponse.json(
      { error: "note is required — describe what you did; the business approves from it" },
      { status: 400 }
    );
  }

  // Proof is optional now: an engagement type can be proof_kind 'none', and a
  // referral code is not a URL. Only validate the shape when something was sent.
  if (proofUrl && /^https?:\/\//i.test(proofUrl)) {
    try {
      new URL(proofUrl);
    } catch {
      return NextResponse.json({ error: "proofUrl must be a valid URL" }, { status: 400 });
    }
  }

  // The salt the wallet minted before it signed is half of the proof hash the chain now
  // holds, so a malformed one cannot be quietly dropped: we would verify the receipt
  // against a different hash than the transaction carries and reject a submission that
  // really landed. Absent is still fine — clients older than this release send none, and
  // proofHashOf without a salt reproduces exactly what those transactions recorded.
  if (proofSalt !== undefined && !isProofSalt(proofSalt)) {
    return NextResponse.json(
      { error: "proofSalt must be the 32-character value the submit page minted" },
      { status: 400 }
    );
  }

  /**
   * The submission has to already exist on-chain, written by the advocate's own
   * wallet. We verify the receipt rather than a signature: under ERC-4337 the
   * msg.sender inside submitActivity IS the advocate's smart account, which is
   * stronger proof of origin than anything the server could check off-chain. A
   * stranger with curl cannot file for someone else without that person's wallet
   * having sent the transaction.
   */
  if (!submitTx) {
    return NextResponse.json(
      { error: "submitTx is required — submissions are recorded on-chain first" },
      { status: 401 }
    );
  }

  const verdict = await verifySubmissionReceipt({
    txHash: submitTx,
    orgId: String(orgId),
    advocate,
    proofUrl,
    proofSalt,
  });

  if (!verdict.ok) {
    return NextResponse.json({ error: verdict.reason }, { status: 401 });
  }

  const activity = await createActivity({
    orgId: String(orgId),
    advocate,
    advocateLabel: advocateLabel?.slice(0, 60),
    engagementTypeId,
    proofUrl: proofUrl?.slice(0, 500),
    proofSalt,
    note: noteText,
    campaignId,
    submitTx,
  });

  if (!activity) {
    return NextResponse.json(
      { error: "Unknown or inactive engagementTypeId for this org" },
      { status: 400 }
    );
  }

  return NextResponse.json({ activity }, { status: 201 });
}

export async function PATCH(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body must be JSON" }, { status: 400 });
  }

  const { id, status, txHash, rejectionReason, decidedBy, auth } = body as {
    id?: string;
    status?: string;
    txHash?: string;
    rejectionReason?: string;
    decidedBy?: string;
    auth?: { address?: string; ts?: number; signature?: string };
  };

  if (!id) {
    return NextResponse.json({ error: "id is required" }, { status: 400 });
  }
  if (status !== "approved" && status !== "rejected") {
    return NextResponse.json(
      { error: "status must be 'approved' or 'rejected'" },
      { status: 400 }
    );
  }

  /**
   * Read the submission before deciding anything about the request.
   *
   * Both branches need the stored row rather than the caller's word for it: approval
   * recomputes the proof hash from what we saved, and rejection needs to know which
   * business's approver has to have signed. The id alone says nothing about either.
   */
  const pending = await getActivity(id);
  if (!pending) {
    return NextResponse.json({ error: `No activity ${id}` }, { status: 404 });
  }

  if (status === "rejected") {
    /**
     * Rejection is the one decision with nothing on-chain behind it, and it cannot be
     * taken back: decideActivity only updates rows that are still 'pending'
     * (lib/store.ts) and no surface anywhere sets one back, so a rejected submission can
     * never be approved afterwards. It used to require no authorisation at all while the
     * row ids it needs were handed out by the GET above, which meant a stranger with
     * curl could empty a business's whole queue and the member would simply be told they
     * were turned down. So the approver signs a rejection the same way they sign every
     * other off-chain business write — campaigns, tiers, rewards — and against the org
     * the row actually belongs to, not one the caller names.
     *
     * `Number(auth?.ts)` on a body that carries no timestamp is NaN, which requireApprover
     * refuses before it builds the canonical message — the message embeds that timestamp
     * as a date, so building it first threw on the invalid value and turned an unsigned
     * request into HTTP 500 instead of the 401 it is.
     */
    const ok = await requireApprover({
      orgId: pending.orgId,
      address: auth?.address ?? "",
      action: ORG_ACTIONS.activityReject,
      ts: Number(auth?.ts),
      signature: auth?.signature ?? "",
    });
    if (!ok.ok) {
      return NextResponse.json({ error: ok.reason }, { status: 401 });
    }
  }

  if (status === "approved") {
    if (!txHash) {
      // An approval without a tx hash means the chain write did not happen.
      return NextResponse.json(
        { error: "txHash is required when marking approved" },
        { status: 400 }
      );
    }

    /**
     * Go and look at the chain rather than believing the caller.
     *
     * This endpoint used to accept any string as a txHash, so anyone could mark any
     * submission approved and move the leaderboard. No session is needed to close
     * that: the contract already refuses approvals from anyone but the org's
     * registered approver, so an ActivityApproved log in this receipt *is* the
     * authorisation proof. An `auth` block is ignored on this branch — the org page
     * sends one with every other write, and nothing here reads it — because the receipt
     * already proves everything a signature could, and more.
     *
     * The proof hash is recomputed from the row we stored, salt included, not from
     * anything the caller sent, or the check proves nothing. The salt is what makes it
     * prove something per submission rather than per member: before it existed, one
     * genuine approval receipt matched every other proofless submission by the same
     * member under the same org.
     */
    const verdict = await verifyApprovalReceipt({
      txHash,
      orgId: pending.orgId,
      advocate: pending.advocate,
      proofUrl: pending.proofUrl,
      proofSalt: pending.proofSalt,
    });

    if (!verdict.ok) {
      return NextResponse.json({ error: verdict.reason }, { status: 400 });
    }
  }

  const activity = await decideActivity({ id, status, txHash, rejectionReason, decidedBy });
  if (!activity) {
    // Either the id is unknown, or it was already decided — the update is guarded on
    // status = 'pending' so a retry cannot approve the same submission twice.
    return NextResponse.json({ error: `No pending activity ${id}` }, { status: 404 });
  }

  if (status === "approved" && activity.campaignId) {
    try {
      await settleApprovedCashReward({
        orgId: activity.orgId,
        campaignId: activity.campaignId,
        advocate: activity.advocate,
      });
    } catch (err) {
      // The approval already happened. A payout problem is reported, not rolled back.
      console.error(
        "[payments] cash reward was not started:",
        err instanceof Error ? err.message : "error"
      );
    }
  }

  return NextResponse.json({ activity });
}
