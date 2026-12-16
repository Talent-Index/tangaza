/**
 * Authorising a change to an advocate's own profile with their own wallet.
 *
 * The org side has had this since campaigns went off-chain (lib/org-action.ts). The
 * advocate side never did, so `PUT /api/me` took the address in the body as proof of
 * who was calling: anyone who knew a member's wallet address could rewrite their
 * display name and — the part that matters — the M-Pesa number their cash rewards
 * are paid out to. Nothing on-chain gates a profile write, so this signature is the
 * whole of its authorisation.
 *
 * Deliberately the same shape as the org flow rather than a session cookie: advocates
 * hold ERC-4337 smart accounts and never have a password, so the wallet is the only
 * credential there is. verifySignedText checks it ERC-1271/6492-aware, which is what
 * makes this work for an account that has not been deployed yet.
 *
 * Isomorphic: the browser builds this to sign and the server rebuilds it to verify,
 * so it must be byte-identical on both sides — keep it free of anything server-only.
 */

export const ADVOCATE_ACTIONS = {
  profileSave: "profile.save",
  mpesaSave: "profile.mpesa",
} as const;

export type AdvocateAction = (typeof ADVOCATE_ACTIONS)[keyof typeof ADVOCATE_ACTIONS];

export function advocateActionMessage(p: {
  orgId: string;
  address: string;
  action: string;
  ts: number;
}): string {
  return [
    "Ubu-Tangaza — profile change",
    "",
    `Org:       ${p.orgId}`,
    `Account:   ${p.address.toLowerCase()}`,
    `Action:    ${p.action}`,
    `Signed at: ${new Date(p.ts).toISOString()}`,
  ].join("\n");
}

export interface AdvocateAuth {
  address: string;
  ts: number;
  signature: string;
}

/** Structurally typed so this module needs no thirdweb import; see lib/org-action.ts. */
export interface SigningAccount {
  address: string;
  signMessage: (args: { message: string }) => Promise<string>;
}

/** Sign a profile change in the browser; returns the fields to send with the request. */
export async function signAdvocateAction(
  account: SigningAccount,
  orgId: bigint | string,
  action: AdvocateAction
): Promise<AdvocateAuth> {
  const ts = Date.now();
  const address = account.address;
  const signature = await account.signMessage({
    message: advocateActionMessage({ orgId: String(orgId), address, action, ts }),
  });
  return { address, ts, signature };
}
