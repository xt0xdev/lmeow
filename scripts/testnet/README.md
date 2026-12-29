# Local test network

This starts a closed LMEOW chain on one VM:

- a regtest node (easy SHA3 mining)
- a one-thread miner that keeps the chain alive and fills the faucet, paced to 1 block a minute
- the launchpad and DEX page
- the Solana oracle that snapshots Legendary holders after a token graduates
- the USDC bridge, once `data/testnet/bridge.json` exists

The public testnet uses scrypt and is heavy for a small VM. This bootstrap uses regtest so a VM can mine with one thread.

## Start

```
npm ci
npm run testnet
```

Wait until the script prints the launchpad URL. Open `http://127.0.0.1:8080` on this VM. The launchpad and the node RPC stay on this computer only.

If a test network is already running, `npm run testnet` prints the same URL and leaves it alone.

Data lives in `data/testnet/`. The faucet phrase is in `data/testnet/faucet.json`. Keep that file private.

## Use

1. Create a test wallet and save the 24 words.
2. Get 500 test LMEOW from the faucet. You can request it again with no limit.
3. Launch a token. The launch fee is 1 LMEOW plus the byte fee.
4. Add liquidity, then swap.

Ctrl+C stops the node, miner, launchpad and oracle.
