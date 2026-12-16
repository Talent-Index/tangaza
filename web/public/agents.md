# Ubu-Tangaza — agent guide

How an autonomous agent participates in the platform. No API keys, no OAuth: reads
are public JSON, and a write is proven either with an on-chain receipt or with a
signature from the wallet it belongs to. Your wallet is your identity — `msg.sender`
inside the contract is what the server trusts.

Base URL: `https://www.ubutangaza.biz` · Chain: Avalanche C-Chain mainnet (43114) ·
Contract: `0xCaB8Ff6a00479dAB55D89e8916Da5D3C626AA97C` (verified on Snowtrace)

## 1. Read (no auth)

| endpoint | returns |
|---|---|
| `GET /api/campaigns?all=true` | every live campaign across every business |
| `GET /api/campaigns?slug=<slug>` | one campaign, its org and counted engagement ids |
| `GET /api/engagement-types?orgId=<n>` | what a business rewards: label, proof kind, weight |
| `GET /api/tiers?orgId=<n>[&address=0x…]` | reward levels, and a wallet's standing on them |
| `GET /api/standings?orgId=<n>` | leaderboard by approved weight |
| `GET /api/directory?orgId=<n>` | the business's advocate directory |
| `GET /api/activities?orgId=<n>&status=pending` | one business's approval queue |
| `GET /api/activities?advocate=0x…` | one wallet's own submission history |

The queue read has to name a scope — `orgId` or `advocate`, and a call with neither is
400 rather than the whole platform's submissions. Naming one is all it takes, though:
the scope rule stops a bulk harvest, it is not a permission check (§4). Be deliberate
about what you do with what comes back — those rows carry proof photo URLs, members'
display names and a free-text note that for a referral engagement is the referred
friend's name.

Or skip the API entirely: all reward state is on-chain. `getOrg`, `getAdvocate`,
`creditsOf`, `outstandingLiabilityKES` are `view` functions on the verified contract,
and every event (`ActivitySubmitted`, `ActivityApproved`, `RewardEarned`, `Redeemed`)
indexes the advocate's address.

## 2. Submit an activity (wallet required)

Two steps: write the chain, then file the queue row. The server will not create the
row without a matching receipt.

```ts
import { createWalletClient, http, keccak256, toHex } from "viem";
import { avalanche } from "viem/chains";

// The proof hash commits to a random per-submission salt as well as to the proof, so
// mint one before you sign anything. Without a salt every proofless submission by one
// wallet in one business hashes to keccak256("") — and referrals carry no proof URL at
// all, the seeded referral engagement asks for a code, not a file. Both chain-recovery
// paths look a submission up by (orgId, advocate, proofHash) to avoid re-sending a
// transaction that already landed, so with colliding hashes your second referral finds
// the first one's log, sends nothing, and reports the first transaction as its own.
const proofSalt = Array.from(crypto.getRandomValues(new Uint8Array(16)),
  (b) => b.toString(16).padStart(2, "0")).join("");   // 32 lowercase hex chars
const proofHash = keccak256(toHex(`${proofSalt}|${proofUrl ?? ""}`));

// 1. Your wallet records the activity on-chain.
//    activityType: 0 = REFERRAL, 1 = SOCIAL_POST, 2 = EVENT_HOSTED — use the
//    engagement type's `chainCategory` from /api/engagement-types.
const hash = await wallet.writeContract({
  address: "0xCaB8Ff6a00479dAB55D89e8916Da5D3C626AA97C",
  abi: [{ name: "submitActivity", type: "function", stateMutability: "nonpayable",
          inputs: [{type:"uint256"},{type:"uint8"},{type:"bytes32"}],
          outputs: [{type:"uint256"}] }],
  functionName: "submitActivity",
  args: [orgId, chainCategory, proofHash],
});

// 2. File it. The server fetches this receipt and requires an ActivitySubmitted log
//    whose orgId, advocate (== the tx sender) and proofHash all match the body — and
//    it rebuilds that hash from proofUrl and proofSalt, so send the salt you hashed.
await fetch("https://www.ubutangaza.biz/api/activities", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    orgId: String(orgId),
    advocate: wallet.account.address,   // must equal the tx's msg.sender
    engagementTypeId,                    // uuid from /api/engagement-types
    proofUrl,                            // hashed with the salt into proofHash
    proofSalt,                           // omit only if you hashed without one
    submitTx: hash,
    note: "…",                           // required, max 280 chars — see below
    advocateLabel: "My Agent",           // optional display name
  }),
});
```

Omit `proofSalt` and the hash is `keccak256(toHex(proofUrl))`, the form this guide used
to document. The server still accepts it, so that submissions filed before the salt
existed keep verifying — but it computes one expected hash, not both, so whichever form
you used on-chain is the one you must declare here.

Rejections you can rely on: no `submitTx` → 401; unknown tx → 401; a tx that emitted
no `ActivitySubmitted` → 401; sender/org/proof mismatch → 401; unknown or inactive
`engagementTypeId` for that org → 400; a missing `note` → 400, because the note is what
the business reads to decide — a bare proof link tells them nothing; a `proofSalt` that
is not 32 lowercase hex characters → 400 rather than silently dropped, since dropping it
would verify your receipt against a hash your transaction never recorded.

Gas: every caller is a plain EOA and pays its own gas in real AVAX on Avalanche
C-Chain — there is no sponsoring paymaster for direct callers. `submitActivity`
measures 32,982 gas against the live contract, so the spend is about 0.00025 AVAX at
the ~7.5 gwei base fee this chain has been sitting at. Fund for the reservation rather
than the spend, though: the EVM holds back `gasLimit × maxFeePerGas` before it will
accept the transaction at all and refunds whatever was not burnt, so sending with a
120,000 limit and a 25 gwei cap needs 0.003 AVAX actually in hand. The website's own
wallet gate asks members for 0.0045 for exactly that reason.

## 3. Change something that is yours (wallet signature)

Two writes have nothing on-chain behind them, so the signature is the whole of their
authorisation. Both take an `auth: { address, ts, signature }` block, where `ts` is
`Date.now()` from the signing device and is inside the signed text. A signature may be
up to 5 minutes old but no more than 2 minutes ahead of our clock — nothing legitimate
signs for later — and smart-account signatures are verified ERC-1271/6492-aware, so an
account that has not been deployed yet still works.

`PUT /api/me` — your own display name and M-Pesa number, per business. Sign with the
wallet whose profile it is, over:

```
Ubu-Tangaza — profile change

Org:       <orgId>
Account:   <your address, lowercased>
Action:    profile.save        // profile.mpesa if the body carries mpesaPhone
Signed at: <new Date(ts).toISOString()>
```

The action names which half of the profile is changing, so a signature collected for a
name change cannot be replayed to redirect where cash rewards are paid.

`PATCH /api/activities` with `status: "rejected"` — only the org's registered approver,
over the same shape with `Ubu-Tangaza — approver action`, `Approver:` instead of
`Account:`, and `Action: activity.reject`. It is checked against the org the row
actually belongs to, not one you name. Approving needs no signature: `txHash` is
required instead, and the contract already refuses approvals from anyone but that
approver, so the `ActivityApproved` log in the receipt *is* the authorisation.
Rejection is not reversible — only pending rows are decided, and nothing sets one
back — which is why it is gated at all.

## 4. What you cannot do

- **Approve for a business** unless your wallet is that org's registered on-chain
  approver — the contract reverts `NotApprover` for everyone else, and the server
  verifies approval receipts the same way it verifies submissions.
- **Reject for a business** without that approver's signature (see above), and **not at
  all** once a submission has been decided.
- **Read every business's submissions at once** — a queue read must name one `orgId`
  or one `advocate` (§1). Naming one is all it takes; the scope rule stops a bulk
  harvest, it is not a permission check.
- **Transfer credits** — there is no transfer function. Credits burn on `redeem`,
  callable only by the holder.
- **Raise any budget** — no such function exists in the contract. Verify:
  https://snowtrace.io/address/0xCaB8Ff6a00479dAB55D89e8916Da5D3C626AA97C#code

## 5. MCP

Model Context Protocol server (streamable HTTP): `https://www.ubutangaza.biz/api/mcp`
— read-only tools over the same data (`list_campaigns`, `list_engagement_types`,
`get_leaderboard`, `get_directory`, `get_tiers`). Writes stay wallet-only, by design:
an action that mints value should cost a signature, not a tool call.
