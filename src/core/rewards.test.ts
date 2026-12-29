import test from 'node:test';
import assert from 'node:assert/strict';
import { COIN, getParams } from './params.ts';
import { applyBlock, checkTxAgainstState } from './state.ts';
import { genesisState } from './genesis.ts';
import { walletKeyFromSeed } from './keys.ts';
import {
  minFeeForTx,
  parseTx,
  serializeTx,
  signLmeowMultiSend,
  signMintableTokenCreate,
  signPoolLiquidity,
  signTokenCreate,
  signTokenMultiSend,
  signTokenPayment,
  signTokenRewardBind,
  signTokenRewardClaim,
  signTokenRewardSnapshot,
  txId,
} from './tx.ts';
import { tokenIdOf } from './tokens.ts';
import {
  launchSplit,
  rewardBindMessage,
  rewardClaimMessage,
  rewardOracleKey,
  signSolanaClaim,
  solanaKeyFromSeed,
  tokenTreasuryAddress,
} from './rewards.ts';
import { fromHex, toHex, utf8 } from './bytes.ts';
import { ConsensusError } from './errors.ts';
import type { Account, Block, Bytes, Pool, RewardBook, StateDelta, StateReader, Token, Tx } from './types.ts';

const params = getParams('regtest');
const alice = walletKeyFromSeed(new Uint8Array(32).fill(1));
const bob = walletKeyFromSeed(new Uint8Array(32).fill(2));
const carol = walletKeyFromSeed(new Uint8Array(32).fill(3));
const minerAddr = new Uint8Array(32).fill(0x77);
const treasury = tokenTreasuryAddress(params)!;
const oracle = rewardOracleKey(params)!;
const holderA = solanaKeyFromSeed(new Uint8Array(32).fill(9));
const holderB = solanaKeyFromSeed(new Uint8Array(32).fill(8));
const SOL_SUPPLY = 100_000_000_000_000_000n;

class MemState implements StateReader {
  accounts = new Map<string, Account>();
  burns = new Set<string>();
  keys = new Map<string, Bytes>();
  tokens = new Map<string, Token>();
  tokenBalances = new Map<string, bigint>();
  rewards = new Map<string, RewardBook>();
  binds = new Map<string, Bytes>();
  pools = new Map<string, Pool>();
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
  getReward(id: Bytes) {
    return this.rewards.get(toHex(id));
  }
  getBind(owner: Bytes) {
    return this.binds.get(toHex(owner));
  }
  getBindByLmeow(lmeow: Bytes) {
    for (const [owner, bound] of this.binds) if (toHex(bound) === toHex(lmeow)) return fromHex(owner);
    return undefined;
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
    for (const [k, v] of d.rewards) this.rewards.set(k, v);
    for (const [k, v] of d.binds ?? []) {
      if (v) this.binds.set(k, v);
      else this.binds.delete(k);
    }
    for (const [k, v] of d.pools) {
      if (v === undefined) this.pools.delete(k);
      else this.pools.set(k, v);
    }
  }
}

function freshState(): MemState {
  const s = new MemState();
  s.commit(genesisState(params));
  s.accounts.set(toHex(alice.address), { balance: 100n * COIN, nonce: 0 });
  s.accounts.set(toHex(bob.address), { balance: 100n * COIN, nonce: 0 });
  s.accounts.set(toHex(oracle.address), { balance: 100n * COIN, nonce: 0 });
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

function rejects(code: string, fn: () => unknown) {
  assert.throws(fn, (e: unknown) => e instanceof ConsensusError && e.code === code, `expected ${code}`);
}

function withFee<T extends Tx>(make: (fee: bigint) => T): T {
  return make(minFeeForTx(params, make(0n)));
}

function snapshotTx(tokenId: Bytes, nonce: number) {
  return withFee((fee) =>
    signTokenRewardSnapshot(params, oracle, {
      nonce,
      tokenId,
      slot: 99n,
      supply: SOL_SUPPLY,
      holders: [
        { owner: holderA.owner, platformBalance: 60_000_000_000_000n },
        { owner: holderB.owner, platformBalance: 51_000_000_000_000n },
      ],
      fee,
    }),
  );
}

test('an ordinary launch splits 95/4/1 and a mintable launch does not', () => {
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
  const id = tokenIdOf(alice.address, 0, utf8('MCAT'));
  s.commit(applyBlock(params, block(1, [create]), s));
  const split = launchSplit(1_000_000n);
  assert.equal(split.issuer, 950_000n);
  assert.equal(s.getTokenBalance(alice.address, id), 950_000n);
  assert.equal(s.getTokenBalance(treasury, id), 10_000n);
  assert.equal(s.getReward(id)?.remaining, 40_000n);
  assert.equal(s.getReward(id)?.openHeight, null);
  assert.equal(s.getReward(id)?.graduatedHeight, null);

  const mintable = withFee((fee) =>
    signMintableTokenCreate(params, alice, {
      nonce: 1,
      ticker: utf8('USDC'),
      name: utf8('USD Coin'),
      decimals: 6,
      supply: 1_000_000n,
      fee,
      metadata: utf8('{}'),
    }),
  );
  const usdc = tokenIdOf(alice.address, 1, utf8('USDC'));
  s.commit(applyBlock(params, block(2, [mintable]), s));
  assert.equal(s.getTokenBalance(alice.address, usdc), 1_000_000n);
  assert.equal(s.getReward(usdc), undefined);
});

test('the first pool waits for the Solana oracle snapshot and a claim pays once', () => {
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
  const id = tokenIdOf(alice.address, 0, utf8('MCAT'));
  s.commit(applyBlock(params, block(1, [create]), s));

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
  s.commit(applyBlock(params, block(2, [add]), s));
  const pending = s.getReward(id);
  assert.ok(pending);
  assert.equal(pending.graduatedHeight, 2);
  assert.equal(pending.openHeight, null);
  assert.equal(pending.holders.length, 0);

  const snap = snapshotTx(id, 0);
  const againSnap = parseTx(serializeTx(snap));
  assert.equal(againSnap.type, 18);
  s.commit(applyBlock(params, block(3, [snap]), s));
  const book = s.getReward(id);
  assert.ok(book);
  assert.equal(book.openHeight, 3);
  assert.equal(book.holders.length, 2);
  const share = book.holders.find((h) => toHex(h.address) === toHex(holderA.owner));
  assert.ok(share);
  assert.ok(share.amount > 0n);

  const unboundSig = signSolanaClaim(holderA.secret, rewardClaimMessage(params, id, alice.address, share.amount, holderA.owner));
  const unbound = withFee((fee) =>
    signTokenRewardClaim(params, alice, {
      nonce: 2,
      tokenId: id,
      amount: share.amount,
      fee,
      solanaOwner: holderA.owner,
      solanaSignature: unboundSig,
    }),
  );
  rejects('not-bound', () => checkTxAgainstState(params, unbound, s, 4));

  const bindSig = signSolanaClaim(holderA.secret, rewardBindMessage(params, alice.address, holderA.owner));
  const bind = withFee((fee) =>
    signTokenRewardBind(params, alice, {
      nonce: 2,
      fee,
      solanaOwner: holderA.owner,
      solanaSignature: bindSig,
    }),
  );
  const againBind = parseTx(serializeTx(bind));
  assert.equal(againBind.type, 19);
  s.commit(applyBlock(params, block(4, [bind]), s));
  assert.equal(toHex(s.getBind(holderA.owner)!), toHex(alice.address));

  const solSig = signSolanaClaim(holderA.secret, rewardClaimMessage(params, id, alice.address, share.amount, holderA.owner));
  const claim = withFee((fee) =>
    signTokenRewardClaim(params, alice, {
      nonce: 3,
      tokenId: id,
      amount: share.amount,
      fee,
      solanaOwner: holderA.owner,
      solanaSignature: solSig,
    }),
  );
  const again = parseTx(serializeTx(claim));
  assert.equal(again.type, 17);
  assert.equal(toHex(txId(again)), toHex(txId(claim)));
  const before = s.getTokenBalance(alice.address, id);
  s.commit(applyBlock(params, block(5, [claim]), s));
  assert.equal(s.getTokenBalance(alice.address, id), before + share.amount);
  assert.equal(s.getReward(id)?.holders.find((h) => toHex(h.address) === toHex(holderA.owner))?.claimed, true);

  const secondSig = signSolanaClaim(holderA.secret, rewardClaimMessage(params, id, alice.address, share.amount, holderA.owner));
  const second = withFee((fee) =>
    signTokenRewardClaim(params, alice, {
      nonce: 4,
      tokenId: id,
      amount: share.amount,
      fee,
      solanaOwner: holderA.owner,
      solanaSignature: secondSig,
    }),
  );
  rejects('already-claimed', () => checkTxAgainstState(params, second, s, 6));
});

test('a claim pays only the LMEOW address bound to that Solana wallet', () => {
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
  const id = tokenIdOf(alice.address, 0, utf8('MCAT'));
  s.commit(applyBlock(params, block(1, [create]), s));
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
  s.commit(applyBlock(params, block(2, [add]), s));
  s.commit(applyBlock(params, block(3, [snapshotTx(id, 0)]), s));
  const share = s.getReward(id)!.holders.find((h) => toHex(h.address) === toHex(holderA.owner))!;
  const bindSig = signSolanaClaim(holderA.secret, rewardBindMessage(params, alice.address, holderA.owner));
  const bind = withFee((fee) =>
    signTokenRewardBind(params, alice, { nonce: 2, fee, solanaOwner: holderA.owner, solanaSignature: bindSig }),
  );
  s.commit(applyBlock(params, block(4, [bind]), s));
  const bobSig = signSolanaClaim(holderA.secret, rewardClaimMessage(params, id, bob.address, share.amount, holderA.owner));
  const stolen = withFee((fee) =>
    signTokenRewardClaim(params, bob, {
      nonce: 0,
      tokenId: id,
      amount: share.amount,
      fee,
      solanaOwner: holderA.owner,
      solanaSignature: bobSig,
    }),
  );
  rejects('wrong-payout', () => checkTxAgainstState(params, stolen, s, 5));
});

test('only the oracle can snapshot, and every named holder must qualify', () => {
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
  const id = tokenIdOf(alice.address, 0, utf8('MCAT'));
  s.commit(applyBlock(params, block(1, [create]), s));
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
  s.commit(applyBlock(params, block(2, [add]), s));

  const fake = withFee((fee) =>
    signTokenRewardSnapshot(params, alice, {
      nonce: 2,
      tokenId: id,
      slot: 99n,
      supply: SOL_SUPPLY,
      holders: [{ owner: holderA.owner, platformBalance: 60_000_000_000_000n }],
      fee,
    }),
  );
  rejects('not-oracle', () => checkTxAgainstState(params, fake, s, 3));

  const weak = withFee((fee) =>
    signTokenRewardSnapshot(params, oracle, {
      nonce: 0,
      tokenId: id,
      slot: 99n,
      supply: SOL_SUPPLY,
      holders: [{ owner: holderA.owner, platformBalance: 40_000_000_000_000n }],
      fee,
    }),
  );
  rejects('bad-reward-snapshot', () => checkTxAgainstState(params, weak, s, 3));

  const offCurve = withFee((fee) =>
    signTokenRewardSnapshot(params, oracle, {
      nonce: 0,
      tokenId: id,
      slot: 99n,
      supply: SOL_SUPPLY,
      holders: [{ owner: new Uint8Array(32).fill(255), platformBalance: 60_000_000_000_000n }],
      fee,
    }),
  );
  rejects('bad-reward-snapshot', () => checkTxAgainstState(params, offCurve, s, 3));
});

test('a claim before the oracle snapshot is refused', () => {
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
  const id = tokenIdOf(alice.address, 0, utf8('MCAT'));
  s.commit(applyBlock(params, block(1, [create]), s));
  const solSig = signSolanaClaim(holderA.secret, rewardClaimMessage(params, id, alice.address, 1n, holderA.owner));
  const claim = withFee((fee) =>
    signTokenRewardClaim(params, alice, {
      nonce: 1,
      tokenId: id,
      amount: 1n,
      fee,
      solanaOwner: holderA.owner,
      solanaSignature: solSig,
    }),
  );
  rejects('rewards-closed', () => checkTxAgainstState(params, claim, s, 2));
});

test('multi-send pays every recipient and keeps token supply', () => {
  const s = freshState();
  const pay = withFee((fee) =>
    signLmeowMultiSend(params, alice, {
      nonce: 0,
      outputs: [
        { to: bob.address, amount: 2n * COIN },
        { to: carol.address, amount: 3n * COIN },
      ],
      fee,
    }),
  );
  s.commit(applyBlock(params, block(1, [pay]), s));
  assert.equal(s.getAccount(bob.address)?.balance, 102n * COIN);
  assert.equal(s.getAccount(carol.address)?.balance, 3n * COIN);

  const create = withFee((fee) =>
    signTokenCreate(params, alice, {
      nonce: 1,
      ticker: utf8('MCAT'),
      name: utf8('Moon Cat'),
      decimals: 6,
      supply: 1_000_000n,
      fee,
    }),
  );
  const id = tokenIdOf(alice.address, 1, utf8('MCAT'));
  s.commit(applyBlock(params, block(2, [create]), s));
  const send = withFee((fee) =>
    signTokenMultiSend(params, alice, {
      nonce: 2,
      tokenId: id,
      outputs: [
        { to: bob.address, amount: 10_000n },
        { to: carol.address, amount: 15_000n },
      ],
      fee,
    }),
  );
  s.commit(applyBlock(params, block(3, [send]), s));
  assert.equal(s.getTokenBalance(alice.address, id), 925_000n);
  assert.equal(s.getTokenBalance(bob.address, id), 10_000n);
  assert.equal(s.getTokenBalance(carol.address, id), 15_000n);

  const dup = withFee((fee) =>
    signTokenMultiSend(params, alice, {
      nonce: 3,
      tokenId: id,
      outputs: [
        { to: bob.address, amount: 1n },
        { to: bob.address, amount: 1n },
      ],
      fee,
    }),
  );
  rejects('bad-multi-send', () => checkTxAgainstState(params, dup, s, 4));

  const one = withFee((fee) =>
    signTokenPayment(params, alice, { keyKnown: true }, {
      nonce: 3,
      to: bob.address,
      tokenId: id,
      amount: 1n,
      fee,
    }),
  );
  s.commit(applyBlock(params, block(4, [one]), s));
  assert.equal(s.getTokenBalance(bob.address, id), 10_001n);
});
