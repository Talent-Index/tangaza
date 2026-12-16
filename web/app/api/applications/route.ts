import { NextRequest, NextResponse } from "next/server";
import { isAddress } from "viem";
import {
  createApplication,
  listApplications,
  listApplicationsForApprover,
  markApplicationRegistered,
  type ApplicationStatus,
} from "@/lib/store";
import { pledgeMessage } from "@/lib/pledge";
import { isLocationType } from "@/lib/types";
import { canAutoRegister, registerOrgOnChain } from "@/lib/registrar";
import {
  SIGNED_AT_REQUIRED,
  isUsableSignedAt,
  requireOwner,
  verifySignedText,
} from "@/lib/verify";
import { OUTREACH_ACTIONS } from "@/lib/outreach-action";

/**
 * A business applying to run rewards.
 *
 *   GET  ?approver=0x…  – one wallet's own pledges, for the business portal
 *   GET  ?status=signed – the platform's queue, signed for by the owner
 *   POST                – apply, with the pledge signed by the approver's wallet
 *
 * This is an application rather than a registration because `registerOrg` is
 * `onlyOwner` on the contract, deliberately: registering an org mints the right to
 * issue reward liabilities against a cap nobody can later raise. Handing that to anyone
 * with a wallet would make the cap worthless as a guarantee. So a business signs its
 * pledge here and the platform makes the on-chain call.
 */

export const dynamic = "force-dynamic";

/** A phone number is for the platform to call on, not for any page to render. */
function withoutPhone<T extends { contactPhone?: string }>(a: T): Omit<T, "contactPhone"> {
  const { contactPhone: _phone, ...rest } = a;
  return rest;
}

/**
 * What the ?approver= read answers with, which is less than the row holds.
 *
 * That read is unauthenticated, and the obvious objection — "you need to know the
 * approver address" — is not a defence at all: every registered business's approver is
 * readable from the contract by anyone, through the same `getOrg` call lib/verify.ts
 * makes. Knowing an approver address therefore means knowing nothing special, so the
 * answer has to be sized for a stranger rather than for the applicant.
 *
 * Everything left in is already published elsewhere for a registered business: the name,
 * cap, approver and orgId come straight off the chain, and the location, street address
 * and social handles are what GET /api/org serves to every visitor of the business's
 * page. The contact email and the pledge signature are not published anywhere, are not
 * rendered by the portal that calls this (components/org/Shell.tsx uses name, status and
 * orgId), and an email address is the one field here that turns a list of businesses
 * into a list of people to mail — so they come out.
 */
function applicantView<
  T extends { contactPhone?: string; contactEmail?: string; signature?: string },
>(a: T): Omit<T, "contactPhone" | "contactEmail" | "signature"> {
  const { contactPhone: _phone, contactEmail: _email, signature: _signature, ...rest } = a;
  return rest;
}

/** "@mama_njeri " → "mama_njeri"; a pasted profile link is kept as typed. Blank → undefined. */
function handle(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  if (!t) return undefined;
  return (/^https?:\/\//i.test(t) ? t : t.replace(/^@+/, "")).slice(0, 120);
}

export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;

  /**
   * ?approver= scopes the answer to one wallet's own pledges, which is what the business
   * portal asks for. Without it this is the platform's queue.
   *
   * Still unauthenticated, because the portal polls it before the applicant has any org
   * to sign an approver action against — a business that has just signed its pledge is a
   * "visitor" to the contract, and this read is how the portal knows to say "you are
   * being registered" rather than "no business on this wallet". What it answers with is
   * narrowed instead: see applicantView for which columns a stranger holding an on-chain
   * approver address gets, and which ones they no longer do.
   */
  const approver = params.get("approver");
  if (approver) {
    if (!isAddress(approver)) {
      return NextResponse.json({ error: "approver must be an address" }, { status: 400 });
    }
    return NextResponse.json({
      applications: (await listApplicationsForApprover(approver)).map(applicantView),
    });
  }

  /**
   * The unscoped form is the platform's own registration queue, and it answers with
   * every applicant's contact email, street address, budget and pledge — the same
   * material the outreach console exists to keep behind the owner's wallet. It was open
   * to anyone who guessed the path, which made every business that has ever applied a
   * free lead list for a competitor, and these are people who gave us a phone number on
   * the understanding that we would call them.
   *
   * requireOwner is the right gate rather than a narrower scope because there is no
   * narrower scope to use: an application has no org to scope by until the platform
   * registers it, and the only reader of the full list is /admin, which is the platform
   * operator by definition. Per-applicant reads already have their own form above, so
   * closing this one costs a business nothing. The signature travels in the query string
   * because this is a GET; it is read-only and still expires inside the signature window,
   * so a leaked URL ages out rather than becoming a key.
   */
  const ok = await requireOwner({
    address: params.get("address") ?? "",
    action: OUTREACH_ACTIONS.read,
    ts: Number(params.get("ts") ?? NaN),
    signature: params.get("signature") ?? "",
  });
  if (!ok.ok) {
    return NextResponse.json({ error: ok.reason }, { status: 401 });
  }

  const status = params.get("status") as ApplicationStatus | null;
  const applications = await listApplications(status ?? undefined);
  return NextResponse.json({ applications: applications.map(withoutPhone) });
}

export async function POST(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body must be JSON" }, { status: 400 });
  }

  const {
    name, contactEmail, contactPhone, locationType, address,
    socialX, socialTiktok, socialInstagram,
    approverAddress, emissionCapKes, pledge, ts, signature,
  } =
    body as {
      name?: string;
      contactEmail?: string;
      contactPhone?: string;
      locationType?: string;
      address?: string;
      socialX?: string;
      socialTiktok?: string;
      socialInstagram?: string;
      approverAddress?: string;
      emissionCapKes?: number;
      pledge?: string;
      ts?: number;
      signature?: string;
    };

  if (!name?.trim()) {
    return NextResponse.json({ error: "Business name is required" }, { status: 400 });
  }
  if (!isLocationType(locationType)) {
    return NextResponse.json(
      { error: "Say whether the business is online, physical or both" },
      { status: 400 }
    );
  }
  if (!address?.trim()) {
    return NextResponse.json(
      { error: locationType === "online" ? "Add your website or shop link" : "Add your address" },
      { status: 400 }
    );
  }
  const phone = contactPhone?.replace(/[^\d+]/g, "") ?? "";
  if (!/^\+?\d{9,15}$/.test(phone)) {
    return NextResponse.json({ error: "Add a phone number we can reach you on" }, { status: 400 });
  }
  if (!approverAddress || !isAddress(approverAddress)) {
    return NextResponse.json(
      { error: "approverAddress must be the wallet that will approve activities" },
      { status: 400 }
    );
  }
  if (!Number.isFinite(emissionCapKes) || (emissionCapKes as number) <= 0) {
    return NextResponse.json({ error: "Budget must be more than zero" }, { status: 400 });
  }
  if (!pledge?.trim()) {
    return NextResponse.json({ error: "Say what you'll give the community" }, { status: 400 });
  }

  // Checked before the pledge text is assembled: pledgeMessage ends with
  // `new Date(ts).toISOString()`, and a body with no `ts` makes that `new Date(NaN)`,
  // which throws RangeError while the argument to verifySignedText is still being built.
  // The verifier's own guard would never run, so an application posted without a
  // timestamp came back as HTTP 500 rather than as "this is not signed".
  const signedAt = Number(ts);
  if (!isUsableSignedAt(signedAt)) {
    return NextResponse.json({ error: SIGNED_AT_REQUIRED }, { status: 401 });
  }

  const message = pledgeMessage({
    name: name.trim(),
    approverAddress,
    emissionCapKes: emissionCapKes as number,
    pledge: pledge.trim(),
    ts: signedAt,
  });

  // The signature has to come from the same wallet that will hold approval rights —
  // otherwise the pledge is signed by one party and honoured by another.
  const verdict = await verifySignedText({
    address: approverAddress,
    message,
    signature: signature ?? "",
    ts: signedAt,
  });

  if (!verdict.ok) {
    return NextResponse.json({ error: verdict.reason }, { status: 401 });
  }

  const application = await createApplication({
    name: name.trim().slice(0, 120),
    contactEmail: contactEmail?.trim().slice(0, 160) || undefined,
    contactPhone: phone,
    locationType,
    address: address.trim().slice(0, 300),
    socialX: handle(socialX),
    socialTiktok: handle(socialTiktok),
    socialInstagram: handle(socialInstagram),
    approverAddress,
    emissionCapKes: Math.floor(emissionCapKes as number),
    pledge: pledge.trim().slice(0, 2000),
    signature: signature as string,
    signedMessage: message,
  });

  /**
   * Register it now rather than leaving them staring at a receipt.
   *
   * A signed pledge that sits in Postgres until an operator runs a script reads, from
   * the business's side, as nothing having happened — they signed, and their org never
   * appeared. So the platform makes its on-chain call here, in the same request.
   *
   * A failure is not fatal: the pledge is already stored and verified, so the
   * application stays 'signed' and the /admin queue picks it up exactly as before. The
   * business is told which of the two happened instead of being told it's done when it
   * isn't.
   */
  if (!canAutoRegister()) {
    return NextResponse.json({ application, registered: false }, { status: 201 });
  }

  try {
    const { orgId, txHash } = await registerOrgOnChain({
      name: application.name,
      approverAddress: application.approverAddress,
      emissionCapKes: application.emissionCapKes,
    });
    const registeredApp = await markApplicationRegistered(application.id, orgId, txHash);
    return NextResponse.json(
      { application: registeredApp ?? application, registered: true, orgId, txHash },
      { status: 201 }
    );
  } catch (err) {
    console.error("[applications] instant registration failed", err);
    return NextResponse.json(
      {
        application,
        registered: false,
        registrationError:
          err instanceof Error ? err.message : "Could not register on Avalanche",
      },
      { status: 201 }
    );
  }
}
