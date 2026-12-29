# Token launches and a native DEX

This branch keeps the 1 minute block time. It adds native tokens and a LMEOW/token pool.

LMEOW is the gas. A token launch or a token transfer pays LMEOW. The token itself is a second balance on the same address.

## What a launch does

A type 5 transaction names a ticker, a name, decimals and a supply. A type 11 launch is the same, plus a metadata field of up to 256 UTF-8 bytes. A type 12 launch is a mintable token: type 11 plus a 32-byte mint authority, and the starting supply may be 0. The chain:

- takes the LMEOW fee, including a 1 LMEOW launch fee
- mints the whole supply. An ordinary launch in the reward era splits it: 95% issuer, 4% holder-reward vault, 1% treasury. A mintable launch still mints the whole starting supply to the issuer
- stores the issuer's everyday key, the same way a first LMEOW transfer does

The token id is a hash of the issuer, the issuer's nonce and the ticker. A later pool can name that id.

Tickers are unique, 2 to 8 characters, `A-Z` or `0-9`. Names are 1 to 32 bytes. Decimals are 0 to 8. Metadata is optional UTF-8, often JSON with `image`, `banner` and `uri` IPFS links. The launchpad crops a token image to 512×512 and a banner to 1500×500 before it stores the file.

After an ordinary launch lands, the ticker, name, decimals, supply, image, banner and website are fixed. The chain has no transaction that edits those fields. The supply is minted once. In the reward era it is split 95/4/1. Later balances move only when a holder signs a transfer, swap, LP, multi-send, or reward claim. Those moves keep the same total supply.

A mintable token keeps the same fixed name, image, banner and website. Its supply can change:

- Type 13 mint: the mint authority creates new units for a recipient. The transaction carries a 64-byte mint id that cannot be reused.
- Type 14 burn: a holder destroys units they hold. The transaction carries a 64-byte burn id that cannot be reused.

Those mint and burn ids are stored apart from LMEOW reserve burn ids.

## Transfers

- Type 6 shows the everyday key.
- Type 7 uses the stored key, like a later LMEOW transfer.

The amount is in the token's own units. The fee is still LMEOW. A wallet or explorer that shows a token amount as LMEOW is wrong: types 5, 6 and 7 never move LMEOW except the fee.

## RPC

| Call | What it returns |
|---|---|
| `GET /status` | includes `tokenSwitchHeight`, `metadataSwitchHeight`, `mintableSwitchHeight`, `multiSendSwitchHeight` and `rewardSwitchHeight` |
| `GET /tokens` | launched tokens |
| `GET /token/<id or ticker>` | one token |
| `GET /token/<id or ticker>/holders` | token balances by holder |
| `GET /token/<id or ticker>/rewards` | holder-reward vault, snapshot and bound LMEOW address |
| `GET /bind/<solana owner or lmeow address>` | the Legendary holder and LMEOW address bound together |
| `GET /holders` | LMEOW balances by holder |
| `GET /account/<address>/tokens` | that address's token balances |
| `GET /pools` | LMEOW/token pools |
| `GET /pool/<token id>` | one pool |
| `GET /account/<address>/lp` | that address's LP balances |
| `POST /tx` | accepts a signed token or DEX transaction as hex, same as today |

Submit still uses `POST /tx` with `{ "hex": "..." }`. A swap is included when the next block lands, about one minute on this draft.

## Multi-send

- Type 15 pays LMEOW to 2 to 64 unique addresses. `amount` is the sum of the outputs.
- Type 16 pays a token the same way.

## Holder rewards

An ordinary launch in the reward era keeps 4% in a vault that no address can spend. When the first pool for that token opens, the token has graduated and the vault waits for the Solana oracle. The oracle reads Legendary holders on Solana, mint `GPiHbgbvWbZHKQiVf1v8AupAuST3mqSv3zb2SBJULGND`, and publishes a type 18 snapshot. A Solana wallet qualifies when it holds strictly more than 0.05% of Legendary supply. Native LMEOW, and the separate LMEOW token on Solana, are not the reward mint. Program-owned accounts stay out of the payout set.

A qualifying Solana wallet first binds one LMEOW address with a type 19 transaction. Both keys sign that bind: the LMEOW everyday key and the Solana key. The bind can be replaced later by the same pair of proofs. Each qualifying Solana wallet can then send a type 17 claim, signed by that Solana key, and the tokens go only to the bound LMEOW address. The launchpad asks the connected Solana wallet to sign the bind and the claim. The Solana secret stays in that wallet. Dust from division stays in the vault. A mintable launch skips this split. Native LMEOW balances and holders of the launched token are not the snapshot.

## DEX

- Type 8 creates or adds to the LMEOW/token pool and mints LP.
- Type 9 swaps LMEOW for the token, or the token for LMEOW. The pool keeps a 0.3% fee.
- Type 10 burns LP and returns both sides.

DEX transactions pay the sender. They use the everyday key and are refused in the backup era.

## Local test network

```
npm run testnet
```

That starts a regtest node, a one-thread miner paced to 1 block a minute, and the launchpad. See `scripts/testnet/README.md`.

## What this draft leaves for later

- Backup-key token and DEX transactions, for a future signature switch
- Wallet screens for launch, hold and send
- Circle USDC on Solana mainnet or devnet. The local test network holds USDC in the `lmeow_bridge` SPL vault, minting waits for Solana finalization, and a release pays one LMEOW burn after 11 confirmations. A public vault still needs that program deployed against Circle USDC and a funded release authority.

Token transactions are refused in the backup era. This draft is for the everyday key only.

## Try it on regtest

```
npm ci
npm test
node src/node/main.ts --network regtest --no-p2p
```

`tokenSwitchHeight` is 1 on every network in this draft. A node from this branch will accept token transactions that today's main network nodes refuse. Do not point it at the live main network unless you mean to run a fork.
