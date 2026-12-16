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
 * Worst case at the defaults is 50 × 0.01125 ≈ 0.56 AVAX/day, and the global cap is
 * what bounds it: one IP cannot spend more than half a day's budget.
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
 * gate is the smallest amount that survives being spent: a submission burns a
 * fraction of what it reserves, so after the first one the balance is still above the
 * gate and the second submission goes through, which matters because an ambassador
 * who refers two friends in a week is the normal case and not the exception.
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
   */
  | { ok: false; reason: "unavailable" | "already-funded" | "already-dripped" | "rate-limited" };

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
  if (global_count >= GLOBAL_DAILY_LIMIT || ip_count >= IP_DAILY_LIMIT) {
    return { ok: false, reason: "rate-limited" };
  }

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
    // Keep a drip's worth in reserve so the faucet's own gas never strands a claim.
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
