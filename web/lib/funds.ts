"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useActiveAccount, useAdminWallet } from "thirdweb/react";
import { eth_getBalance, getRpcClient } from "thirdweb/rpc";
import { CHAIN } from "./chain";
import { client } from "./client";
import { MIN_ACTION_WEI } from "./gas";
import { useChainTick } from "./live";

/**
 * Can this wallet pay for the thing it is about to do?
 *
 * Every transaction pays its own gas — there is no sponsorship; see lib/client.ts.
 * Before a node will even accept a transaction it reserves the whole gas limit at the
 * fee cap out of the sender's balance, so the question is not "does this wallet hold
 * some AVAX" but "does it hold what this send reserves". Asking it here, against the
 * figures in lib/gas.ts, is what keeps a submission from dying at the node with a raw
 * insufficient-funds error the UI has nothing useful to say about.
 *
 * What counts: the balance of the account the app acts as (the smart account, whose
 * address the UI shows) plus, for browser-wallet users, the wallet that signs behind
 * it. A Core or MetaMask user who topped up their own wallet at the faucet passes
 * without ever hearing the words "smart account"; a Google user funds the one address
 * the app shows them. The two are summed because the requirement is "you hold AVAX",
 * not "you hold AVAX in the slot we picked".
 */

export interface FundsEntry {
  label: string;
  address: string;
  wei: bigint;
}

export interface FundsGate {
  /** True once the balances add up to the requirement. */
  ok: boolean;
  /** Still on the first read — don't flash the warning before knowing. */
  loading: boolean;
  totalWei: bigint;
  /**
   * What this gate was asked for, so the card can name the real number instead of a
   * constant. An approval screen gating on a weight-20 batch and a submit screen
   * gating on one activity are both "not enough AVAX", but they are not the same
   * amount: the submit floor is MIN_SUBMIT_WEI and a twenty-entry batch is
   * minApproveWei(20), which at the gas figures measured on 2026-12-16 are 0.0045 and
   * 0.0338 AVAX. Naming the floor at an approver wastes a trip to the exchange,
   * because they come back with seven times too little and the send still fails.
   */
  requiredWei: bigint;
  entries: FundsEntry[];
  refresh: () => void;
}

export function formatAvax(wei: bigint): string {
  const whole = wei / 10n ** 18n;
  const frac = ((wei % 10n ** 18n) * 10_000n) / 10n ** 18n;
  return `${whole}.${frac.toString().padStart(4, "0")}`;
}

/**
 * `requiredWei` is what the screen is about to spend, from lib/gas.ts — MIN_SUBMIT_WEI
 * on the submit page, minApproveWei(entries) on the approval queue. Callers that have
 * nothing specific in mind get the floor, which is the cheapest action in the product;
 * that is the honest default but it is only a floor, and a screen that gates on it
 * while sending something dearer will let the wallet through and then fail on-chain.
 *
 * The floor lives in lib/gas.ts rather than here, which is the whole reason that file
 * exists: this module used to declare it as a flat 0.001 AVAX, on the reasoning that
 * gas on Fuji is measured in trillionths of an AVAX. On mainnet 0.001 was not a gate
 * at all. A submission reserves SUBMIT_GAS × the assumed fee cap — 0.003 AVAX — before
 * a node will accept it, and the gate asks 0.0045 with the safety margin on top, so
 * every wallet holding between 0.001 and that reservation was told it was ready and
 * then had its transaction rejected with a raw insufficient-funds error the UI had
 * nothing to say about.
 */
export function useFundsGate(requiredWei: bigint = MIN_ACTION_WEI): FundsGate {
  const account = useActiveAccount();
  const adminWallet = useAdminWallet();

  const adminAccount = adminWallet?.getAccount();
  // The embedded in-app key is invisible to its owner; telling a Google user to fund
  // it would be gibberish. Only a real extension wallet is worth checking or showing.
  const adminAddress =
    adminWallet && adminWallet.id !== "inApp" && adminAccount
      ? adminAccount.address
      : undefined;

  const [balances, setBalances] = useState<Map<string, bigint>>(new Map());
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);
  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  // Re-read the moment the tab regains focus or the contract sees activity — a
  // deposit made from the faucet in another tab clears the gate on the way back.
  const chainTick = useChainTick();

  const addresses = useMemo(() => {
    const list: FundsEntry[] = [];
    if (account) list.push({ label: "Your account", address: account.address, wei: 0n });
    if (adminAddress && adminAddress.toLowerCase() !== account?.address.toLowerCase()) {
      list.push({ label: "Your wallet", address: adminAddress, wei: 0n });
    }
    return list;
  }, [account, adminAddress]);

  useEffect(() => {
    if (addresses.length === 0) {
      setLoading(false);
      return;
    }
    /**
     * Back to "don't know yet" whenever the set of addresses changes.
     *
     * Without this, `loading` is a one-way latch: the pass before sign-in has no
     * addresses, sets it false, and the only other assignment is the `finally` below,
     * which also sets it false. So between a wallet resolving and its first balance
     * arriving, the gate reported loading = false with a `balances` map that has no
     * entry for the new address — i.e. a confident total of zero.
     *
     * Anything that reads `!loading && totalWei < required` to mean "this wallet is
     * short" therefore fired on every sign-in, for one render pass, against a balance
     * nobody had read. On the approvals screen that is a front desk told it cannot
     * afford an approval it can perfectly well afford.
     */
    setLoading(true);
    let cancelled = false;
    const rpc = getRpcClient({ client, chain: CHAIN });

    const read = async () => {
      try {
        const next = new Map<string, bigint>();
        for (const entry of addresses) {
          next.set(
            entry.address.toLowerCase(),
            await eth_getBalance(rpc, {
              address: entry.address as `0x${string}`,
              blockTag: "latest",
            })
          );
        }
        if (!cancelled) setBalances(next);
      } catch {
        // Transient RPC failure: keep the previous answer rather than flapping the gate.
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void read();
    // Faucet drips land within a block or two; polling means the gate lifts itself
    // while the user is still looking at the instructions.
    const id = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void read();
    }, 6_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addresses.map((a) => a.address).join(","), nonce, chainTick]);

  const entries = addresses.map((e) => ({
    ...e,
    wei: balances.get(e.address.toLowerCase()) ?? 0n,
  }));
  const totalWei = entries.reduce((sum, e) => sum + e.wei, 0n);

  return { ok: totalWei >= requiredWei, loading, totalWei, requiredWei, entries, refresh };
}
