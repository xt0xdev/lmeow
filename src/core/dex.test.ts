import test from 'node:test';
import assert from 'node:assert/strict';
import { COIN, getParams } from './params.ts';
import { applyBlock } from './state.ts';
import { genesisState } from './genesis.ts';
import { walletKeyFromSeed } from './keys.ts';
import {
  minFeeForTx,
  parseTx,
  serializeTx,
  signPoolLiquidity,
  signRemoveLiquidity,
  signSwap,
  signTokenCreate,
  txId,
} from './tx.ts';
import { tokenIdOf } from './tokens.ts';
import { isqrt, quoteSwap } from './dex.ts';
import { fromHex, toHex, utf8 } from './bytes.ts';
import { ConsensusError } from './errors.ts';
import type { Account, Block, Bytes, Pool, RewardBook, StateDelta, StateReader, Token, Tx } from './types.ts';

const params = getParams('regtest');
const alice = walletKeyFromSeed(new Uint8Array(32).fill(1));
const minerAddr = new Uint8Array(32).fill(0x77);

class MemState implements StateReader {
  accounts = new Map<string, Account>();
  burns = new Set<string>();
  keys = new Map<string, Bytes>();
  tokens = new Map<string, Token>();
  tokenBalances = new Map<string, bigint>();
  pools = new Map<string, Pool>();
  lpBalances = new Map<string, bigint>();
  rewards = new Map<string, RewardBook>();
  getAccount(a: Bytes) {
    return this.accounts.get(toHex(a));
  }
  hasBurn(b: Bytes) {
    return this.burns.has(toHex(b));
  }
  getPubKey(a: Bytes) {
    return this.keys.get(toHex(a));
  }
  getToken(id: Bytes) {
    return this.tokens.get(toHex(id));
  }
  getTokenByTicker(ticker: Bytes) {
    const text = Buffer.from(ticker).toString('utf8');
    for (const t of this.tokens.values()) if (Buffer.from(t.ticker).toString('utf8') === text) return t;
    return undefined;
  }
  getTokenBalance(a: Bytes, id: Bytes) {
    return this.tokenBalances.get(`${toHex(a)}:${toHex(id)}`) ?? 0n;
  }
  getPool(id: Bytes) {
    return this.pools.get(toHex(id));
  }
  getLpBalance(a: Bytes, id: Bytes) {
    return this.lpBalances.get(`${toHex(a)}:${toHex(id)}`) ?? 0n;
  }
  getReward(id: Bytes) {
    return this.rewards.get(toHex(id));
  }
  listAccounts() {
    return [...this.accounts.entries()].map(([hex, acct]) => ({ address: fromHex(hex), balance: acct.balance }));
  }
  listPools() {
    return [...this.pools.values()];
  }
  commit(d: StateDelta) {
    for (const [k, v] of d.accounts) this.accounts.set(k, v);
    for (const b of d.burns) this.burns.add(b);
    for (const [k, v] of d.keys) this.keys.set(k, v);
    for (const [k, v] of d.tokens) this.tokens.set(k, v);
    for (const [k, v] of d.tokenBalances) this.tokenBalances.set(k, v);
    for (const [k, v] of d.pools) {
      if (v === undefined) this.pools.delete(k);
      else this.pools.set(k, v);
    }
    for (const [k, v] of d.lpBalances) this.lpBalances.set(k, v);
    for (const [k, v] of d.rewards ?? []) this.rewards.set(k, v);
  }
}

function freshState(): MemState {
  const s = new MemState();
  s.commit(genesisState(params));
  s.accounts.set(toHex(alice.address), { balance: 100n * COIN, nonce: 0 });
  return s;
}

function block(height: number, txs: Tx[]): Block {
  return {
    header: {
      version: 1,
      height,
      prevId: new Uint8Array(32),
      txRoot: new Uint8Array(32),
      timestamp: 0,
      difficulty: 1n,
      miner: minerAddr,
      extra: new Uint8Array(32),
      nonce: 0n,
    },
    txs,
  };
}

function withFee<T extends Tx>(make: (fee: bigint) => T): T {
  return make(minFeeForTx(params, make(0n)));
}

test('DEX quotes, pool create, swap and remove apply on the ledger', () => {
  assert.equal(isqrt(0n), 0n);
  assert.equal(isqrt(9n), 3n);
  assert.equal(quoteSwap(1000n, 10_000n, 10_000n), 906n);

  const s = freshState();
  const create = withFee((fee) =>
    signTokenCreate(params, alice, {
      nonce: 0,
      ticker: utf8('MCAT'),
      name: utf8('Moon Cat'),
      decimals: 6,
      supply: 1_000_000n,
      fee,
    }),
  );
  s.commit(applyBlock(params, block(1, [create]), s));
  const id = tokenIdOf(alice.address, 0, utf8('MCAT'));

  const add = withFee((fee) =>
    signPoolLiquidity(params, alice, {
      nonce: 1,
      tokenId: id,
      lmeowAmount: 10n * COIN,
      tokenAmount: 100_000n,
      minLp: 1n,
      fee,
    }),
  );
  const round = parseTx(serializeTx(add));
  assert.equal(round.type, 8);
  assert.equal(toHex(txId(round)), toHex(txId(add)));
  s.commit(applyBlock(params, block(2, [add]), s));
  const pool = s.getPool(id);
  assert.ok(pool);
  assert.equal(pool.lmeow, 10n * COIN);
  assert.equal(pool.token, 100_000n);
  assert.ok(s.getLpBalance(alice.address, id) > 0n);
  assert.equal(s.getTokenBalance(alice.address, id), 850_000n);

  const swap = withFee((fee) =>
    signSwap(params, alice, { nonce: 2, tokenId: id, side: 0, amount: 1n * COIN, minOut: 1n, fee }),
  );
  s.commit(applyBlock(params, block(3, [swap]), s));
  assert.ok(s.getTokenBalance(alice.address, id) > 850_000n);
  assert.ok((s.getPool(id)?.lmeow ?? 0n) > 10n * COIN);

  const lp = s.getLpBalance(alice.address, id);
  const remove = withFee((fee) =>
    signRemoveLiquidity(params, alice, {
      nonce: 3,
      tokenId: id,
      lpAmount: lp,
      minLmeow: 1n,
      minToken: 1n,
      fee,
    }),
  );
  s.commit(applyBlock(params, block(4, [remove]), s));
  assert.equal(s.getPool(id), undefined);
  assert.equal(s.getLpBalance(alice.address, id), 0n);
});

test('a swap against a missing pool is refused', () => {
  const s = freshState();
  const create = withFee((fee) =>
    signTokenCreate(params, alice, {
      nonce: 0,
      ticker: utf8('MCAT'),
      name: utf8('Moon Cat'),
      decimals: 6,
      supply: 1_000_000n,
      fee,
    }),
  );
  s.commit(applyBlock(params, block(1, [create]), s));
  const id = tokenIdOf(alice.address, 0, utf8('MCAT'));
  const swap = withFee((fee) =>
    signSwap(params, alice, { nonce: 1, tokenId: id, side: 0, amount: 1n * COIN, minOut: 1n, fee }),
  );
  assert.throws(() => applyBlock(params, block(2, [swap]), s), (e: unknown) => e instanceof ConsensusError && e.code === 'empty-pool');
});
