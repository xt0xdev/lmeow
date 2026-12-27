# Token launches and a native DEX

This branch keeps the 1 minute block time. It adds native tokens and a LMEOW/token pool.

LMEOW is the gas. A token launch or a token transfer pays LMEOW. The token itself is a second balance on the same address.

## What a launch does

A type 5 transaction names a ticker, a name, decimals and a supply. A type 11 launch is the same, plus a metadata field of up to 256 UTF-8 bytes. The chain:

- takes the LMEOW fee, including a 1 LMEOW launch fee
- mints the whole supply to the issuer
- stores the issuer's everyday key, the same way a first LMEOW transfer does

The token id is a hash of the issuer, the issuer's nonce and the ticker. A later pool can name that id.

Tickers are unique, 2 to 8 characters, `A-Z` or `0-9`. Names are 1 to 32 bytes. Decimals are 0 to 8. Metadata is optional UTF-8, often JSON with `image`, `banner` and `uri` IPFS links.

## Transfers

- Type 6 shows the everyday key.
- Type 7 uses the stored key, like a later LMEOW transfer.

The amount is in the token's own units. The fee is still LMEOW. A wallet or explorer that shows a token amount as LMEOW is wrong: types 5, 6 and 7 never move LMEOW except the fee.

## RPC

| Call | What it returns |
|---|---|
| `GET /status` | includes `tokenSwitchHeight` and `metadataSwitchHeight` |
| `GET /tokens` | launched tokens |
| `GET /token/<id or ticker>` | one token |
| `GET /account/<address>/tokens` | that address's token balances |
| `GET /pools` | LMEOW/token pools |
| `GET /pool/<token id>` | one pool |
| `GET /account/<address>/lp` | that address's LP balances |
| `POST /tx` | accepts a signed token or DEX transaction as hex, same as today |

Submit still uses `POST /tx` with `{ "hex": "..." }`. A swap is included when the next block lands, about one minute on this draft.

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
- Burning, minting after launch, or changing metadata after the launch

Token transactions are refused in the backup era. This draft is for the everyday key only.

## Try it on regtest

```
npm ci
npm test
node src/node/main.ts --network regtest --no-p2p
```

`tokenSwitchHeight` is 1 on every network in this draft. A node from this branch will accept token transactions that today's main network nodes refuse. Do not point it at the live main network unless you mean to run a fork.
