import { keccak256, toHex } from "viem";

/**
 * The fingerprint of a submission's proof, as recorded on-chain.
 *
 * Three places compute this and they must agree byte-for-byte: the submit page (inside
 * the advocate's submitActivity transaction), the org page (inside approveActivityBatch),
 * and the server (verifying both receipts). One function, no copies.
 *
 * The proof itself — a URL, a referral code — stays off-chain; the chain holds only
 * this hash, so an approval is provably about one specific piece of evidence without
 * that evidence being published.
 *
 * ## Why there is a salt
 *
 * The hash used to be `keccak256(proofUrl)` alone, which silently assumed every
 * submission carries a distinct proof URL. Referrals do not carry one at all — the
 * seeded referral engagement is `proof_kind = 'referral_code'` and the submit form
 * asks for no file — so every referral by one person in one business hashed to the
 * same value: `keccak256("")`.
 *
 * That is not a cosmetic collision. Both chain-recovery paths look a submission up by
 * (orgId, advocate, proofHash) to avoid re-sending a transaction that already landed,
 * so with identical hashes the second referral found the first one's log, sent nothing,
 * and reported the first transaction's hash as its own. The server then re-verified
 * that same receipt and marked the row approved. One ambassador's tenth referral was
 * indistinguishable on-chain from their first, and nine of them were never recorded.
 *
 * The salt is a random per-submission value minted by the client before it signs, kept
 * alongside the row (`submissions.proof_salt`) so the server can recompute the same
 * hash when it verifies either receipt. It makes the hash a submission identifier as
 * well as a proof commitment, which is what the recovery lookups always needed it to be.
 *
 * Omitting the salt reproduces the original hash exactly, so submissions written before
 * this change still verify.
 */
export const proofHashOf = (proofUrl?: string, salt?: string): `0x${string}` =>
  keccak256(toHex(salt ? `${salt}|${proofUrl ?? ""}` : (proofUrl ?? "")));

/** 16 bytes of hex. Long enough that two submissions never collide by accident. */
export function newProofSalt(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Rejects anything that is not a salt we minted, before it reaches a hash or the db. */
export const isProofSalt = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{32}$/.test(v);
