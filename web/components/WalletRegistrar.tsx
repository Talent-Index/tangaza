"use client";

import { useEffect, useRef } from "react";
import {
  useActiveAccount,
  useActiveWallet,
  useAdminWallet,
} from "thirdweb/react";

/**
 * Writes "this wallet connected" to the database the moment an account connects.
 *
 * Fire-and-forget: a lost row here must never interfere with the session itself.
 *
 * This used to also seed a display name from the login credentials, by PUTting
 * /api/me during sign-in warmup when the member had never set one — the shell can
 * show "Dan" (from email) while the business queue falls back to a wallet nickname
 * like "Wafula". That write now needs the member's own signature (lib/advocate-action.ts),
 * because the address in its body was otherwise the only thing saying who was calling,
 * and a signature is exactly what this component cannot ask for: the member never
 * requested this write, there is no screen to explain a wallet prompt appearing by
 * itself seconds after sign-in, and the smart account may still be mid-deployment in
 * this window, so signing can force a deployment out of a wallet the faucet has not
 * funded yet. A refusal or a failure here would also have nowhere to surface —
 * this component renders null.
 *
 * So the seed happens where the member is actually looking: /profile prefills the name
 * field from the sign-in credential and saves it with one signature the member asked
 * for by pressing Save.
 */
export function WalletRegistrar() {
  const account = useActiveAccount();
  const wallet = useActiveWallet();
  const admin = useAdminWallet();
  const recorded = useRef(new Set<string>());

  useEffect(() => {
    if (!account) return;
    const address = account.address;
    if (recorded.current.has(address)) return;
    recorded.current.add(address);

    void fetch("/api/wallets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        address,
        adminAddress: admin?.getAccount()?.address,
        // The admin wallet's id is the informative one: for a wrapped connection the
        // active wallet is just "smart", which says nothing about what the person uses.
        walletId: admin?.id ?? wallet?.id,
      }),
    }).catch(() => {
      // Best-effort by design.
    });
  }, [account, wallet, admin]);

  return null;
}
