import { NextRequest, NextResponse } from "next/server";
import { isAddress } from "viem";
import { resumeAmbassadorPayouts } from "@/lib/payments/hooks";
import { normalizeKenyanPhone } from "@/lib/payments/phone";
import { getAdvocateProfile, setAdvocateDisplayName, setAdvocateMpesaPhone } from "@/lib/store";
import { ADVOCATE_ACTIONS, advocateActionMessage } from "@/lib/advocate-action";
import { SIGNED_AT_REQUIRED, isUsableSignedAt, verifySignedText } from "@/lib/verify";

/**
 * What an advocate has told us about themselves — their name and, if they linked one,
 * their X handle.
 *
 * This exists because sign-in does not supply it. Google gives thirdweb an email, but
 * X gives it neither an email nor a username, so an X-only advocate was being shown a
 * pseudonym derived from their wallet address. Deterministic, and not their name.
 */

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const orgId = req.nextUrl.searchParams.get("orgId");
  const address = req.nextUrl.searchParams.get("address");
  if (!orgId || !address || !isAddress(address)) {
    return NextResponse.json(
      { error: "orgId and a valid address are required" },
      { status: 400 }
    );
  }
  const profile = await getAdvocateProfile(orgId, address);
  return NextResponse.json({ profile });
}

export async function PUT(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body must be JSON" }, { status: 400 });
  }

  const { orgId, address, displayName, mpesaPhone, auth } = body as {
    orgId?: string;
    address?: string;
    displayName?: string | null;
    mpesaPhone?: string | null;
    auth?: { address?: string; ts?: number; signature?: string };
  };

  if (!orgId) {
    return NextResponse.json({ error: "orgId is required" }, { status: 400 });
  }
  if (!address || !isAddress(address)) {
    return NextResponse.json({ error: "address must be an address" }, { status: 400 });
  }

  /**
   * Prove the caller is the member whose profile this is.
   *
   * The address in the body used to be the entire identity check, so anyone who read a
   * wallet address off a leaderboard could rewrite that member's display name and — the
   * part that moves money — the M-Pesa number their cash rewards are paid to. Nothing
   * on-chain gates a profile write, so the wallet signature is the whole of its
   * authorisation; advocates hold ERC-4337 smart accounts and have no password to fall
   * back on.
   *
   * The signed action names which half of the profile is changing, so a signature
   * collected for a harmless name change cannot be replayed to redirect a payout. A body
   * that touches the phone number is held to the stricter of the two.
   */
  const action =
    mpesaPhone !== undefined ? ADVOCATE_ACTIONS.mpesaSave : ADVOCATE_ACTIONS.profileSave;

  if (!auth?.address || auth.address.toLowerCase() !== address.toLowerCase()) {
    return NextResponse.json(
      { error: "Sign this change with the wallet whose profile it is" },
      { status: 401 }
    );
  }

  /**
   * The timestamp is checked before the message is built, not only inside the verifier.
   *
   * advocateActionMessage embeds `new Date(ts).toISOString()`, and it is evaluated as an
   * argument to verifySignedText — so a body whose auth block has no `ts` at all
   * (`Number(undefined)` is NaN) threw RangeError while that argument list was being
   * assembled, and this route answered HTTP 500 to a request that is simply not signed.
   * An unsigned request deserves a 401, and the verifier's own guard only gets to say so
   * once the message it is handed exists — so the check has to happen out here as well.
   */
  const signedAt = Number(auth.ts);
  if (!isUsableSignedAt(signedAt)) {
    return NextResponse.json({ error: SIGNED_AT_REQUIRED }, { status: 401 });
  }

  const verdict = await verifySignedText({
    address: auth.address,
    message: advocateActionMessage({
      orgId: String(orgId),
      address: auth.address,
      action,
      ts: signedAt,
    }),
    signature: auth.signature ?? "",
    ts: signedAt,
  });

  if (!verdict.ok) {
    return NextResponse.json({ error: verdict.reason }, { status: 401 });
  }

  // Empty clears it, which falls the display back to the handle or the pseudonym.
  let profile = await getAdvocateProfile(String(orgId), address);
  if (displayName !== undefined) {
    const name = typeof displayName === "string" ? displayName.trim().slice(0, 60) : "";
    profile = await setAdvocateDisplayName(String(orgId), address, name || null);
  }

  if (mpesaPhone !== undefined) {
    const raw = typeof mpesaPhone === "string" ? mpesaPhone.trim() : "";
    const phone = raw ? normalizeKenyanPhone(raw) : null;
    if (raw && !phone) {
      return NextResponse.json({ error: "Enter a Kenyan M-Pesa number, like 07XX XXX XXX." }, { status: 400 });
    }
    profile = await setAdvocateMpesaPhone(String(orgId), address, phone);
    try {
      await resumeAmbassadorPayouts(address);
    } catch (err) {
      console.error("[payments] could not resume payouts:", err instanceof Error ? err.message : "error");
    }
  }

  return NextResponse.json({ profile });
}
