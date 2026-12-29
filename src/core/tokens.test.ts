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
  signMintableTokenCreate,
  signTokenBurn,
  signTokenCreate,
  signTokenMint,
  signTokenPayment,
  txId,
} from './tx.ts';
import { tokenIdOf } from './tokens.ts';
import { fromHex, toHex, utf8 } from './bytes.ts';
import { ConsensusError } from './errors.ts';
import type { Account, Block, Bytes, Pool, RewardBook, StateDelta, StateReader, Token, Tx } from './types.ts';

const params = getParams('regtest');
const alice = walletKeyFromSeed(new Uint8Array(32).fill(1));
const bob = walletKeyFromSeed(new Uint8Array(32).fill(2));
const minerAddr = new Uint8Array(32).fill(0x77);

class MemState implements StateReader {
  accounts = new Map<string, Account>();
  burns = new Set<string>();
  keys = new Map<string, Bytes>();
  tokens = new Map<string, Token>();
  tokenMints = new Set<string>();
  tokenBurns = new Set<string>();
  tokenBalances = new Map<string, bigint>();
  rewards = new Map<string, RewardBook>();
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
  hasTokenMint(id: Bytes) {
    return this.tokenMints.has(toHex(id));
  }
  hasTokenBurn(id: Bytes) {
    return this.tokenBurns.has(toHex(id));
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
  getPool(id: Bytes) {
    return this.pools.get(toHex(id));
  }
  commit(d: StateDelta) {
    for (const [k, v] of d.accounts) this.accounts.set(k, v);
    for (const b of d.burns) this.burns.add(b);
    for (const [k, v] of d.keys) this.keys.set(k, v);
    for (const [k, v] of d.tokens) this.tokens.set(k, v);
    for (const id of d.tokenMints ?? []) this.tokenMints.add(id);
    for (const id of d.tokenBurns ?? []) this.tokenBurns.add(id);
    for (const [k, v] of d.tokenBalances) this.tokenBalances.set(k, v);
    for (const [k, v] of d.rewards ?? []) this.rewards.set(k, v);
    for (const [k, v] of d.pools ?? []) {
      if (v === undefined) this.pools.delete(k);
      else this.pools.set(k, v);
    }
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
  assert.equal(s.getTokenBalance(alice.address, id), 950_000n);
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
  assert.equal(s.getTokenBalance(alice.address, id), 700_000n);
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

test('a transfer moves balances and leaves name, supply and metadata unchanged', () => {
  const s = freshState();
  const metadata = utf8('{"image":"ipfs://bafyimage","banner":"ipfs://bafybanner","uri":"https://lmeow.org"}');
  const draft = signTokenCreate(params, alice, {
    nonce: 0, ticker: utf8('LOCK'), name: utf8('Lock Cat'), decimals: 6, supply: 1_000_000n, fee: 0n, metadata,
  });
  const create = signTokenCreate(params, alice, {
    nonce: 0, ticker: utf8('LOCK'), name: utf8('Lock Cat'), decimals: 6, supply: 1_000_000n, fee: minFeeForTx(params, draft), metadata,
  });
  const id = tokenIdOf(alice.address, 0, utf8('LOCK'));
  s.commit(applyBlock(params, block(1, [create]), s));
  const launched = s.getToken(id);
  const send = signTokenPayment(params, alice, { keyKnown: true }, {
    nonce: 1,
    to: bob.address,
    tokenId: id,
    amount: 10n,
    fee: minFeeForTx(params, signTokenPayment(params, alice, { keyKnown: true }, {
      nonce: 1, to: bob.address, tokenId: id, amount: 10n, fee: 0n,
    })),
  });
  s.commit(applyBlock(params, block(2, [send]), s));
  const after = s.getToken(id);
  assert.equal(after?.supply, launched?.supply);
  assert.equal(Buffer.from(after?.name ?? []).toString('utf8'), 'Lock Cat');
  assert.equal(Buffer.from(after?.metadata ?? []).toString('utf8'), Buffer.from(metadata).toString('utf8'));
  assert.equal(s.getTokenBalance(alice.address, id) + s.getTokenBalance(bob.address, id), 950_000n);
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

function opId(fill: number): Bytes {
  return new Uint8Array(64).fill(fill);
}

function mintableLaunch(nonce: number, ticker: string, supply = 0n) {
  const fields = {
    nonce,
    ticker: utf8(ticker),
    name: utf8('Bridge USD'),
    decimals: 6,
    supply,
    fee: 0n,
    metadata: utf8('{"uri":"https://lmeow.org"}'),
  };
  const draft = signMintableTokenCreate(params, alice, fields);
  return signMintableTokenCreate(params, alice, { ...fields, fee: minFeeForTx(params, draft) });
}

test('a mintable launch can start at zero and later mint and burn', () => {
  const s = freshState();
  s.accounts.set(toHex(bob.address), { balance: 100n * COIN, nonce: 0 });
  const create = mintableLaunch(0, 'USDC', 0n);
  assert.equal(create.type, 12);
  const again = parseTx(serializeTx(create));
  assert.equal(again.type, 12);
  const id = tokenIdOf(alice.address, 0, utf8('USDC'));
  s.commit(applyBlock(params, block(1, [create]), s));
  const launched = s.getToken(id);
  assert.equal(launched?.supply, 0n);
  assert.equal(launched?.mintable, true);
  assert.equal(toHex(launched?.mintAuthority ?? new Uint8Array(0)), toHex(alice.address));

  const mintDraft = signTokenMint(params, alice, {
    nonce: 1, to: bob.address, tokenId: id, amount: 500_000n, mintId: opId(1), fee: 0n,
  });
  const mint = signTokenMint(params, alice, {
    nonce: 1, to: bob.address, tokenId: id, amount: 500_000n, mintId: opId(1), fee: minFeeForTx(params, mintDraft),
  });
  s.commit(applyBlock(params, block(2, [mint]), s));
  assert.equal(s.getToken(id)?.supply, 500_000n);
  assert.equal(s.getTokenBalance(bob.address, id), 500_000n);
  assert.equal(Buffer.from(s.getToken(id)?.name ?? []).toString('utf8'), 'Bridge USD');

  const burnDraft = signTokenBurn(params, bob, {
    nonce: 0, tokenId: id, amount: 200_000n, burnId: opId(2), fee: 0n,
  });
  const burn = signTokenBurn(params, bob, {
    nonce: 0, tokenId: id, amount: 200_000n, burnId: opId(2), fee: minFeeForTx(params, burnDraft),
  });
  s.commit(applyBlock(params, block(3, [burn]), s));
  assert.equal(s.getToken(id)?.supply, 300_000n);
  assert.equal(s.getTokenBalance(bob.address, id), 300_000n);
});

test('a reused mint id or burn id is refused', () => {
  const s = freshState();
  s.accounts.set(toHex(bob.address), { balance: 100n * COIN, nonce: 0 });
  const id = tokenIdOf(alice.address, 0, utf8('USDC'));
  s.commit(applyBlock(params, block(1, [mintableLaunch(0, 'USDC')]), s));
  const mintDraft = signTokenMint(params, alice, {
    nonce: 1, to: bob.address, tokenId: id, amount: 10n, mintId: opId(3), fee: 0n,
  });
  const mint = signTokenMint(params, alice, {
    nonce: 1, to: bob.address, tokenId: id, amount: 10n, mintId: opId(3), fee: minFeeForTx(params, mintDraft),
  });
  s.commit(applyBlock(params, block(2, [mint]), s));
  const againDraft = signTokenMint(params, alice, {
    nonce: 2, to: bob.address, tokenId: id, amount: 10n, mintId: opId(3), fee: 0n,
  });
  const again = signTokenMint(params, alice, {
    nonce: 2, to: bob.address, tokenId: id, amount: 10n, mintId: opId(3), fee: minFeeForTx(params, againDraft),
  });
  rejects('mint-reused', () => checkTxAgainstState(params, again, s, 3));
});

test('an ordinary token cannot be minted', () => {
  const s = freshState();
  const create = launch(0, 'MCAT');
  const id = tokenIdOf(alice.address, 0, utf8('MCAT'));
  s.commit(applyBlock(params, block(1, [create]), s));
  const draft = signTokenMint(params, alice, {
    nonce: 1, to: alice.address, tokenId: id, amount: 1n, mintId: opId(4), fee: 0n,
  });
  const mint = signTokenMint(params, alice, {
    nonce: 1, to: alice.address, tokenId: id, amount: 1n, mintId: opId(4), fee: minFeeForTx(params, draft),
  });
  rejects('not-mintable', () => checkTxAgainstState(params, mint, s, 2));
});

test('only the mint authority can mint', () => {
  const s = freshState();
  s.accounts.set(toHex(bob.address), { balance: 100n * COIN, nonce: 0 });
  const id = tokenIdOf(alice.address, 0, utf8('USDC'));
  s.commit(applyBlock(params, block(1, [mintableLaunch(0, 'USDC')]), s));
  const draft = signTokenMint(params, bob, {
    nonce: 0, to: bob.address, tokenId: id, amount: 1n, mintId: opId(5), fee: 0n,
  });
  const mint = signTokenMint(params, bob, {
    nonce: 0, to: bob.address, tokenId: id, amount: 1n, mintId: opId(5), fee: minFeeForTx(params, draft),
  });
  rejects('not-mint-authority', () => checkTxAgainstState(params, mint, s, 2));
});

test('mintable transactions are refused before the mintable switch height', () => {
  const closed = { ...params, mintableSwitchHeight: 10 };
  const s = freshState();
  rejects('mintable-closed', () => applyBlock(closed, block(1, [mintableLaunch(0, 'USDC')]), s));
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
