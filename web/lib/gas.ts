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
 * Measured against mainnet on 2026-12-16: base fee 7,500,000,000 wei (7.5 gwei), and
 * viem's own suggestion for the next block was maxFeePerGas 9,000,000,150 — base plus
 * 20% plus a negligible tip. 25 gwei is therefore ~2.8× the going rate, which is the
 * headroom a congested block needs without demanding a balance nobody will fund.
 *
 * Deliberately NOT passed to prepareContractCall: overriding maxFeePerGas ourselves
 * would mean guessing the fee market every block, and guessing low gets the
 * transaction dropped. This number exists only to answer "is this wallet fundable
 * enough to act", which has to be asked before the fee market is known.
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
 * Measured, not guessed.
 *
 * Every figure below comes from eth_estimateGas against the live mainnet contract
 * (0xCaB8Ff6a00479dAB55D89e8916Da5D3C626AA97C) on 2026-12-16, called as org 1's
 * registered approver so the authorisation branch is really taken:
 *
 *     submitActivity                      32,982
 *     approveActivityBatch   1 entry       82,953
 *     approveActivityBatch   2 entries     88,918
 *     approveActivityBatch   3 entries     94,860
 *     approveActivityBatch   5 entries    106,761
 *     approveActivityBatch  10 entries    136,558
 *     approveActivityBatch  20 entries    332,625
 *
 * Two things to read out of that. The batch is cheap per entry — ~6k marginal, because
 * the 21,000-gas base cost and the approver check are paid once — and the jump at 20 is
 * MILESTONE_ACTIVITIES being crossed, which mints credit inside the loop. So the
 * expensive case is not "many entries", it is "an entry that completes a milestone".
 *
 * These are the inner call. The real transaction is an ERC-4337 userOp, so the smart
 * account's own validation and execute wrap this; the limits below carry roughly 2-3×
 * margin to cover that, and unused gas is refunded, so the margin's only cost is a
 * slightly larger balance reservation.
 */

/** submitActivity, measured at 32,982. */
export const SUBMIT_GAS = 120_000n;

/** redeemReward, from the rewards screen. Unchanged from its previous value. */
export const REDEEM_GAS = 200_000n;

/** registerOrg — one storage-heavy write. Unchanged from its previous value. */
export const REGISTRAR_GAS = 400_000n;

/**
 * approveActivityBatch repeats one entry `weight` times, so its gas grows with the
 * entry count — but far more slowly than the 5,000,000-gas constant this replaces
 * assumed. At the measured numbers, 150k of overhead plus 25k per entry gives a
 * 20-entry batch 650,000 against a measured 332,625, and a weight-1 referral 175,000
 * against a measured 82,953.
 *
 * Sizing this per call rather than at the 20-entry worst case is most of the fix: the
 * old constant reserved 0.045 AVAX out of the approver's balance at the going fee,
 * against a funds gate that passed anyone holding 0.001 and a faucet that sent 0.005.
 * Two of the three live orgs' approvers hold nothing at all, and not one approval has
 * landed on mainnet since launch.
 */
export const approveGasFor = (entries: number): bigint =>
  150_000n + 25_000n * BigInt(Math.max(1, entries));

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
