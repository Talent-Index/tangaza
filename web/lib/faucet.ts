import "server-only";
import {
  createPublicClient,
  createWalletClient,
  formatEther,
  http,
  parseEther,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { MIN_ACTION_WEI } from "./gas";
import { VIEM_CHAIN } from "./viem-chain";
import { IS_MAINNET, RPC_URL } from "./rpc";
import { isDbConfigured, sql } from "./db";

/**
 * The in-app faucet: new wallets get a little AVAX pushed to them, so nobody is
 * sent off to find a faucet or an exchange they have no idea how to use.
 *
 * A brand-new wallet holds nothing, so it cannot call anything — whatever funds it
 * must act first. That is why this is a server key making a plain transfer, not a
 * faucet contract the user calls. The abuse surface is bounded four ways: an address
 * is funded once ever (primary key on faucet_drips, claimed before the send), only
 * when its balance is actually below the gate (checked on-chain at request time),
 * behind a per-IP and a global daily cap. Worst case is somebody farming tokens out
 * of a wallet we chose to keep small.
 *
 * On MAINNET every drip is real money, so two extra locks: FAUCET_ALLOW_MAINNET=1
 * must be set explicitly (a Fuji env accidentally pointed at mainnet stays off), and
 * the default daily caps drop (25 per IP, 50 global — the env vars still override).
 * Worst case at the defaults is the global cap times the drip, and both factors are
 * derived rather than chosen here: the drip is twice the funds gate, which lib/gas.ts
 * computes from measured gas. At the figures measured on 2026-12-16 that is
 * 50 × 0.009 = 0.45 AVAX/day — re-measure lib/gas.ts and the day's exposure moves with
 * it, so size the faucet wallet off the product and not off the number written here.
 * The global cap is the one that bounds the day: the per-IP cap only stops a single
 * connection taking more than half of it, so two busy IPs can still spend the lot.
 *
 * FAUCET_PRIVATE_KEY is its own key with its own small balance — never the deployer,
 * never the org. Unset means the faucet is off and the UI falls back to manual
 * funding instructions, so this file failing closed never blocks anyone who can
 * self-serve.
 */

/**
 * The same floor the funds gate uses. This used to be copied here as a literal
 * because lib/funds.ts is a client module and cannot be imported from a "server-only"
 * file; lib/gas.ts was split out as plain constants with no directive and no client
 * imports precisely so both sides can read one number. A copy is how the faucet came
 * to measure need against 0.001 AVAX long after the gate stopped meaning that.
 */
const GATE_WEI = MIN_ACTION_WEI;

/**
 * How much each new wallet receives.
 *
 * An address is funded once ever, so the drip is not "enough to get started" — it is
 * the entire gas budget the member has until somebody tops them up by hand. Twice the
 * gate is a round multiple chosen because it survives being spent with margin, not
 * because it is the smallest amount that does: a submission reserves 0.003 AVAX and the
 * gate asks 0.0045 with the safety margin on top, yet the transaction burns only a
 * small fraction of that — on the order of 0.0005 AVAX at a 7.5 gwei base fee — so the
 * strict minimum is one gate plus one burn, around 0.005. Dripping that close to the
 * line would strand a wallet the first time the base fee moved, whereas at twice the
 * gate the balance is still comfortably above the gate after the first submission and
 * the second one goes through, which matters because an ambassador who refers two
 * friends in a week is the normal case and not the exception.
 *
 * FAUCET_DRIP_AVAX can raise this but not lower it past the gate. A drip that lands
 * below the gate is worse than no drip at all: the address is marked funded forever,
 * the faucet refuses to look at it again, and the member is left holding AVAX they
 * cannot spend while the UI tells them to go buy more.
 */
const DRIP_WEI = (() => {
  const floor = GATE_WEI * 2n;
  const configured = process.env.FAUCET_DRIP_AVAX;
  if (!configured) return floor;
  try {
    const asked = parseEther(configured);
    return asked > floor ? asked : floor;
  } catch {
    // A typo in the env var must not take the module down on import and with it every
    // route that touches the faucet — drip the floor and say so in the logs.
    console.warn(
      `[ubu-tangaza] FAUCET_DRIP_AVAX is not a number ("${configured}") — using the default drip`
    );
    return floor;
  }
})();

const DRIP_AVAX = formatEther(DRIP_WEI);

/**
 * Sends per source IP per 24h. Households share IPs; sybils share them harder — but
 * so does everyone on one event WiFi, which is exactly when mass onboarding happens.
 * The old default of 2 on mainnet meant the third member signed up at a gym's front
 * desk hit a dead Send button and an instruction to buy AVAX on an exchange, so the
 * default is now high enough to onboard a room and the global cap below is what keeps
 * the day's spend bounded. Set FAUCET_IP_DAILY_LIMIT lower if one address starts
 * farming it.
 */
const IP_DAILY_LIMIT = Number(process.env.FAUCET_IP_DAILY_LIMIT) || (IS_MAINNET ? 25 : 50);

/** Sends across everyone per 24h — the "wake up to an empty faucet" backstop. */
const GLOBAL_DAILY_LIMIT =
  Number(process.env.FAUCET_GLOBAL_DAILY_LIMIT) || (IS_MAINNET ? 50 : 200);

const key =
  IS_MAINNET && process.env.FAUCET_ALLOW_MAINNET !== "1"
    ? undefined
    : process.env.FAUCET_PRIVATE_KEY;

export const isFaucetConfigured = Boolean(key) && isDbConfigured;

const account = key
  ? privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as `0x${string}`)
  : null;

const publicClient = createPublicClient({ chain: VIEM_CHAIN, transport: http(RPC_URL) });
const walletClient = account
  ? createWalletClient({ account, chain: VIEM_CHAIN, transport: http(RPC_URL) })
  : null;

export type DripResult =
  | { ok: true; txHash: string; amountAvax: string }
  /**
   * unavailable — faucet off, dry, or the send failed: fall back to manual
   * instructions. already-funded / already-dripped — no drip is coming, but for this
   * address the manual route is also the honest answer.
   *
   * The two daily caps are separate reasons even though both amount to "come back
   * later", because the UI cannot give honest advice without knowing which one tripped.
   * rate-limited is the per-IP cap, and that count is shared by everyone behind one
   * gym's WiFi, so waiting a few hours or switching to mobile data genuinely fixes it.
   * faucet-busy is the global cap: the day's whole budget is spent for everybody, a
   * different network changes nothing, and the only honest options are tomorrow or a
   * top-up by hand. Reporting both as rate-limited is what had the funds card telling
   * someone to try mobile data when the faucet was simply empty for the day — and with
   * 25 per IP against 50 global, the global cap is the one an onboarding push hits.
   */
  | {
      ok: false;
      reason:
        | "unavailable"
        | "already-funded"
        | "already-dripped"
        | "rate-limited"
        | "faucet-busy";
    };

export async function dripTo(rawAddress: string, ip: string): Promise<DripResult> {
  if (!account || !walletClient || !isDbConfigured) return { ok: false, reason: "unavailable" };

  const address = rawAddress.toLowerCase();
  const dripWei = DRIP_WEI;

  // Cheap refusals first: the daily caps, then the chain reads.
  const [{ global_count, ip_count }] = (await sql`
    select
      count(*)::int as global_count,
      count(*) filter (where ip = ${ip})::int as ip_count
    from faucet_drips
    where created_at > now() - interval '24 hours'
  `) as { global_count: number; ip_count: number }[];
  // The global cap is tested first so that when both are exhausted the caller hears the
  // stronger, non-negotiable one. Telling someone behind a maxed-out IP to try mobile
  // data is good advice; telling them that when the day's budget is gone everywhere
  // sends them to re-test on a second network for nothing.
  if (global_count >= GLOBAL_DAILY_LIMIT) return { ok: false, reason: "faucet-busy" };
  if (ip_count >= IP_DAILY_LIMIT) return { ok: false, reason: "rate-limited" };

  // Only wallets actually below the gate get topped up — the gate is the need.
  const balance = await publicClient.getBalance({ address: address as `0x${string}` });
  if (balance >= GATE_WEI) return { ok: false, reason: "already-funded" };

  // Claim the address before sending. Concurrent requests race here, on the insert,
  // and the loser walks away — never two transfers to one address.
  const claimed = await sql`
    insert into faucet_drips (address, ip, amount_wei)
    values (${address}, ${ip}, ${dripWei.toString()})
    on conflict (address) do nothing
    returning address
  `;
  if (claimed.length === 0) return { ok: false, reason: "already-dripped" };

  try {
    // Stop while two drips' worth is still in the wallet, not one. The claim row is
    // already inserted by this point, so a send that failed for want of gas would have
    // to be unwound; leaving a drip of slack above the transfer means the warning below
    // fires while there is still something to send, rather than mid-send.
    const reserve = await publicClient.getBalance({ address: account.address });
    if (reserve < dripWei * 2n) {
      console.warn(
        `[ubu-tangaza] faucet is nearly dry: ${reserve} wei left at ${account.address} — top it up`
      );
      await sql`delete from faucet_drips where address = ${address} and tx_hash is null`;
      return { ok: false, reason: "unavailable" };
    }

    const txHash = await walletClient.sendTransaction({
      to: address as `0x${string}`,
      value: dripWei,
    });
    await publicClient.waitForTransactionReceipt({ hash: txHash });

    await sql`update faucet_drips set tx_hash = ${txHash} where address = ${address}`;
    return { ok: true, txHash, amountAvax: DRIP_AVAX };
  } catch (err) {
    // Release the claim so this address can try again — the send never happened
    // (or we never saw it land; if it did land, the balance check refuses a rerun).
    console.warn("[ubu-tangaza] faucet send failed:", err);
    await sql`delete from faucet_drips where address = ${address} and tx_hash is null`;
    return { ok: false, reason: "unavailable" };
  }
}
