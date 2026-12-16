/**
 * What a transaction on this chain actually costs to get accepted.
 *
 * This file exists because the numbers it replaces were written for Fuji, where the
 * base fee had collapsed to ~10 wei and any gas limit was effectively free. On
 * Avalanche mainnet the base fee is ~7.5 gwei and the bundler sets maxFeePerGas at
 * roughly twice that, so a gas *limit* is no longer a harmless over-estimate: the
 * EVM reserves `gasLimit × maxFeePerGas` out of the sender's balance before it will
 * accept the transaction at all, and refunds whatever the transaction did not burn.
 *
 * That reservation — not the eventual spend — is what a wallet has to be able to
 * cover, and it is what the funds gate and the faucet have to be sized against. The
 * old 5,000,000-gas approval reserved ~0.075 AVAX against a gate that passed anyone
 * holding 0.001 and a faucet that sent 0.005, which is why no approval ever landed.
 *
 * Two rules follow, and both are enforced here rather than at each call site:
 *   1. Gas limits are sized to measured usage plus a real margin, not to a round
 *      number that looked generous on a testnet.
 *   2. Anything that asks "can this wallet act?" asks it about a *specific* action,
 *      because approving a weight-20 engagement costs twenty times approving a
 *      weight-1 one and a single global threshold cannot be right for both.
 */

/**
 * The fee cap we assume the bundler will set, for sizing balance requirements only.
 *
 * Mainnet base fee sits around 7.5 gwei and thirdweb submits at roughly base × 2 plus
 * a tip, so ~15-18 gwei is typical. 25 gwei leaves room for a congested block without
 * demanding a balance nobody will fund. This is deliberately NOT passed to
 * prepareContractCall: overriding maxFeePerGas ourselves would mean guessing the fee
 * market every block, and guessing low gets the transaction dropped.
 */
export const ASSUMED_MAX_FEE_WEI = 25_000_000_000n;

/**
 * Multiplier on top of the computed reservation before we call a balance "enough".
 *
 * Covers a fee spike between the balance read and the send, and leaves a little over
 * so that clearing the gate does not mean being left at exactly zero afterwards.
 */
const SAFETY_NUMERATOR = 3n;
const SAFETY_DENOMINATOR = 2n;

/** Balance a wallet needs to get a transaction with this gas limit accepted. */
export const reservationWei = (gas: bigint): bigint => gas * ASSUMED_MAX_FEE_WEI;

/** The reservation plus the safety margin — what the funds gate actually requires. */
export const requiredWei = (gas: bigint): bigint =>
  (reservationWei(gas) * SAFETY_NUMERATOR) / SAFETY_DENOMINATOR;

/**
 * submitActivity measures at ~75k gas. 150k is a 2× margin on a call whose cost does
 * not vary with input, and unused gas is refunded, so the only thing the margin buys
 * is tolerance for a contract change.
 */
export const SUBMIT_GAS = 150_000n;

/** redeemReward, from the rewards screen. Same shape of call, same sizing. */
export const REDEEM_GAS = 200_000n;

/** registerOrg — one storage-heavy write, measured well under 300k. */
export const REGISTRAR_GAS = 400_000n;

/**
 * approveActivityBatch repeats one entry `weight` times, so its gas is linear in the
 * entry count: ~140k of fixed overhead plus ~190k per entry (measured ~150k per entry
 * on mainnet fee accounting, plus margin). Sizing this per call instead of assuming
 * the 20-entry worst case is the difference between reserving 0.0124 AVAX to approve
 * a weight-1 referral and reserving 0.0755 AVAX for every approval in the product.
 */
export const approveGasFor = (entries: number): bigint =>
  140_000n + 190_000n * BigInt(Math.max(1, entries));

/** What a wallet needs to hold to file one submission. */
export const MIN_SUBMIT_WEI = requiredWei(SUBMIT_GAS);

/** What an approver needs to hold to approve an engagement of this weight. */
export const minApproveWei = (entries: number): bigint =>
  requiredWei(approveGasFor(entries));

/**
 * The floor the generic funds gate uses when it has no specific action in mind — the
 * cost of the cheapest thing anyone does here, a submission. Screens that know what
 * they are about to send should pass their own requirement instead.
 */
export const MIN_ACTION_WEI = MIN_SUBMIT_WEI;

/** Renders wei as a short AVAX string for copy — 4 decimals, rounded up. */
export function avaxLabel(wei: bigint): string {
  const ten4 = (wei * 10_000n + (10n ** 18n - 1n)) / 10n ** 18n;
  const whole = ten4 / 10_000n;
  const frac = (ten4 % 10_000n).toString().padStart(4, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : String(whole);
}

/** The gate's floor as copy, e.g. "0.0057". */
export const MIN_ACTION_AVAX = avaxLabel(MIN_ACTION_WEI);
