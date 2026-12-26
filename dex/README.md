# DEX swap baseline

This folder is the Uniswap v2 constant-product model for LMEOW. It sits
beside the chain packages. It is not consensus code.

LMEOW has no virtual machine. These files do not run as a contract.
They are the proven swap rules, with tests, written so a later change
can settle mint, burn, and swap against LMEOW accounts and token ids.

## What it implements

- Two reserves and a constant product `x * y = k`
- LP shares for liquidity providers
- Mint (add liquidity) and burn (remove liquidity)
- Swap in both directions
- 0.3% fee, left in the pool
- Integer division that rounds in the pool's favor
- First-deposit lock of `MINIMUM_LIQUIDITY` (1000) shares
- A minimum-output bound on every swap

## Assets

A pool names two assets:

- Native LMEOW, the quote asset
- An issued token, named by the 32-byte token id from `docs/TOKENS.md`
  (tagged hash of issuer, issuer nonce, and ticker)

The model keeps pool reserves and LP share balances. It does not keep a
second token ledger. Account balances stay on the chain. Settlement
against those balances is a later consensus change: new transaction
types, pool state in the chain, and no edit in this folder can make a
swap land on chain by itself.

## License

Uniswap v2 core is GPL-3.0. See `NOTICE`. This folder reimplements the
published rules. It does not copy Solidity.

## Tests

```
node --test dex/*.test.ts
npm run typecheck
```
