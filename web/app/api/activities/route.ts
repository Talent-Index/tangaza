import { NextRequest, NextResponse } from "next/server";
import { isAddress } from "viem";
import { settleApprovedCashReward } from "@/lib/payments/hooks";
import { createActivity, decideActivity, getActivity, listActivities } from "@/lib/store";
import { isProofSalt } from "@/lib/proof";
import { ORG_ACTIONS } from "@/lib/org-action";
import { requireApprover, verifyApprovalReceipt, verifySubmissionReceipt } from "@/lib/verify";
import type { PendingStatus } from "@/lib/types";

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
   * advocate returned every submission every business has ever received: the proof photo
   * URLs, the member's resolved display name, and the note — which for the December
   * referral engagements is the referred friend's name, because that is literally what
   * the submit form asks for. None of that is public and there is no session here to
   * narrow it by, so the caller has to name the scope. Both real callers already do: the
   * org page passes orgId, the member's own history passes advocate.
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

  const activities = await listActivities({
    orgId,
    advocate,
    status: status as PendingStatus | undefined,
  });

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
     * authorisation proof. An `auth` signature is accepted here if the caller sends one
     * — the org page signs every other write — but the receipt is what authorises this.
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
