import test from 'node:test';
import assert from 'node:assert/strict';
import { COIN, getParams } from './params.ts';
import { applyBlock, checkTxAgainstState } from './state.ts';
import { validateBlockBody } from './consensus.ts';
import { merkleRoot } from './hash.ts';
import { genesisState } from './genesis.ts';
import { walletKeyFromSeed } from './keys.ts';
import {
  minFeeForTx,
  parseTx,
  serializeTx,
  signTokenCreate,
  signTokenPayment,
  txId,
} from './tx.ts';
import { tokenIdOf } from './tokens.ts';
import { toHex, utf8 } from './bytes.ts';
import { ConsensusError } from './errors.ts';
import type { Account, Block, Bytes, StateDelta, StateReader, Token, Tx } from './types.ts';

const params = getParams('regtest');
const alice = walletKeyFromSeed(new Uint8Array(32).fill(1));
const bob = walletKeyFromSeed(new Uint8Array(32).fill(2));
const minerAddr = new Uint8Array(32).fill(0x77);

class MemState implements StateReader {
  accounts = new Map<string, Account>();
  burns = new Set<string>();
  keys = new Map<string, Bytes>();
  tokens = new Map<string, Token>();
  tokenBalances = new Map<string, bigint>();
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
  commit(d: StateDelta) {
    for (const [k, v] of d.accounts) this.accounts.set(k, v);
    for (const b of d.burns) this.burns.add(b);
    for (const [k, v] of d.keys) this.keys.set(k, v);
    for (const [k, v] of d.tokens) this.tokens.set(k, v);
    for (const [k, v] of d.tokenBalances) this.tokenBalances.set(k, v);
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

function rejects(code: string, fn: () => unknown) {
  assert.throws(fn, (e: unknown) => e instanceof ConsensusError && e.code === code, `expected ${code}`);
}

function launch(nonce: number, ticker: string, supply = 1_000_000n) {
  const draft = signTokenCreate(params, alice, {
    nonce,
    ticker: utf8(ticker),
    name: utf8('Test Cat'),
    decimals: 6,
    supply,
    fee: 0n,
  });
  return signTokenCreate(params, alice, {
    nonce,
    ticker: utf8(ticker),
    name: utf8('Test Cat'),
    decimals: 6,
    supply,
    fee: minFeeForTx(params, draft),
  });
}

test('a token launch mints the supply to the issuer and a transfer moves it', () => {
  const s = freshState();
  const create = launch(0, 'MCAT');
  const id = tokenIdOf(alice.address, 0, utf8('MCAT'));
  s.commit(applyBlock(params, block(1, [create]), s));
  assert.equal(s.getToken(id)?.supply, 1_000_000n);
  assert.equal(s.getTokenBalance(alice.address, id), 1_000_000n);
  assert.ok(s.getPubKey(alice.address));

  const send = signTokenPayment(params, alice, { keyKnown: true }, {
    nonce: 1,
    to: bob.address,
    tokenId: id,
    amount: 250_000n,
    fee: minFeeForTx(params, signTokenPayment(params, alice, { keyKnown: true }, {
      nonce: 1, to: bob.address, tokenId: id, amount: 250_000n, fee: 0n,
    })),
  });
  s.commit(applyBlock(params, block(2, [send]), s));
  assert.equal(s.getTokenBalance(alice.address, id), 750_000n);
  assert.equal(s.getTokenBalance(bob.address, id), 250_000n);
});

test('token bytes round trip and keep the same id', () => {
  const create = launch(0, 'MCAT');
  const again = parseTx(serializeTx(create));
  assert.equal(again.type, 5);
  assert.equal(toHex(txId(again)), toHex(txId(create)));
});

test('a type 11 launch stores metadata on the token', () => {
  const s = freshState();
  const metadata = utf8('{"image":"ipfs://bafyimage","banner":"ipfs://bafybanner"}');
  const draft = signTokenCreate(params, alice, {
    nonce: 0, ticker: utf8('META'), name: utf8('Meta Cat'), decimals: 6, supply: 1_000_000n, fee: 0n, metadata,
  });
  const create = signTokenCreate(params, alice, {
    nonce: 0, ticker: utf8('META'), name: utf8('Meta Cat'), decimals: 6, supply: 1_000_000n, fee: minFeeForTx(params, draft), metadata,
  });
  assert.equal(create.type, 11);
  const again = parseTx(serializeTx(create));
  assert.equal(again.type, 11);
  if (again.type !== 11) return;
  assert.equal(Buffer.from(again.metadata).toString('utf8'), Buffer.from(metadata).toString('utf8'));
  const id = tokenIdOf(alice.address, 0, utf8('META'));
  s.commit(applyBlock(params, block(1, [create]), s));
  assert.equal(Buffer.from(s.getToken(id)?.metadata ?? []).toString('utf8'), Buffer.from(metadata).toString('utf8'));
});

test('a type 11 launch is refused before the metadata switch height', () => {
  const closed = { ...params, metadataSwitchHeight: 10 };
  const s = freshState();
  const metadata = utf8('{"uri":"ipfs://bafymeta"}');
  const draft = signTokenCreate(params, alice, {
    nonce: 0, ticker: utf8('META'), name: utf8('Meta Cat'), decimals: 6, supply: 1_000_000n, fee: 0n, metadata,
  });
  const create = signTokenCreate(params, alice, {
    nonce: 0, ticker: utf8('META'), name: utf8('Meta Cat'), decimals: 6, supply: 1_000_000n, fee: minFeeForTx(params, draft), metadata,
  });
  rejects('metadata-closed', () => applyBlock(closed, block(1, [create]), s));
});

test('a second launch of the same ticker is refused', () => {
  const s = freshState();
  s.commit(applyBlock(params, block(1, [launch(0, 'MCAT')]), s));
  rejects('ticker-taken', () => applyBlock(params, block(2, [launch(1, 'MCAT')]), s));
});

test('a token transfer cannot overspend', () => {
  const s = freshState();
  const create = launch(0, 'MCAT', 10n);
  const id = tokenIdOf(alice.address, 0, utf8('MCAT'));
  s.commit(applyBlock(params, block(1, [create]), s));
  const send = signTokenPayment(params, alice, { keyKnown: true }, {
    nonce: 1,
    to: bob.address,
    tokenId: id,
    amount: 11n,
    fee: minFeeForTx(params, create),
  });
  rejects('insufficient-token', () => checkTxAgainstState(params, send, s, 2));
});

test('token transactions are refused before the switch height', () => {
  const closed = { ...params, tokenSwitchHeight: 10 };
  const s = freshState();
  rejects('tokens-closed', () => applyBlock(closed, block(1, [launch(0, 'MCAT')]), s));
});

test('a block cannot carry more token launches than the limit', () => {
  const s = freshState();
  const creates = [];
  for (let i = 0; i < params.maxTokenCreatesPerBlock + 1; i++) {
    creates.push(launch(i, `T${i}`));
  }
  const tooMany = block(1, creates);
  tooMany.header.txRoot = merkleRoot(creates.map((tx) => txId(tx)));
  rejects('too-many-token-creates', () => validateBlockBody(params, tooMany));
  rejects('too-many-token-creates', () => applyBlock(params, tooMany, s));
});
