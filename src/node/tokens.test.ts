import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  minFeeForTx,
  rewardBindMessage,
  rewardClaimMessage,
  rewardOracleKey,
  signPoolLiquidity,
  signSolanaClaim,
  signTokenCreate,
  signTokenPayment,
  signTokenRewardBind,
  signTokenRewardClaim,
  signTokenRewardSnapshot,
  signTransfer,
  solanaKeyFromSeed,
  toHex,
  tokenIdOf,
  utf8,
} from '../core/index.ts';
import { Clock, addr, mine, mineOne, openChain, regtest, testKey } from './testkit.ts';

test('a token launch and transfer survive the mempool and a block', () => {
  const clock = new Clock();
  const chain = openChain(clock);
  const alice = testKey('alice');
  const bob = testKey('bob');
  mine(chain, clock, alice.address, 40);
  assert.ok(chain.account(alice.address).balance > 20n * 100_000_000n, 'alice needs LMEOW for fees and the launch fee');

  const payFee = minFeeForTx(regtest, signTransfer(regtest, alice, { nonce: 0, to: bob.address, amount: 1_000_000n, fee: 0n }));
  const pay = signTransfer(regtest, alice, { nonce: 0, to: bob.address, amount: 1_000_000n, fee: payFee });
  const paid = chain.addTx(pay);
  assert.equal(paid.status, 'accepted', paid.status === 'rejected' ? paid.message : '');
  mineOne(chain, clock, addr('pool'));

  const draft = signTokenCreate(regtest, alice, {
    nonce: 1,
    ticker: utf8('MCAT'),
    name: utf8('Moon Cat'),
    decimals: 6,
    supply: 1_000_000n,
    fee: 0n,
  });
  const create = signTokenCreate(regtest, alice, {
    nonce: 1,
    ticker: utf8('MCAT'),
    name: utf8('Moon Cat'),
    decimals: 6,
    supply: 1_000_000n,
    fee: minFeeForTx(regtest, draft),
  });
  assert.equal(chain.addTx(create).status, 'accepted');
  mineOne(chain, clock, addr('pool'));

  const id = tokenIdOf(alice.address, 1, utf8('MCAT'));
  assert.equal(chain.token(id)?.supply, 1_000_000n);
  assert.equal(chain.tokenByTicker('MCAT')?.id && toHex(chain.tokenByTicker('MCAT')!.id), toHex(id));
  assert.equal(chain.tokenBalance(alice.address, id), 950_000n);

  const sendDraft = signTokenPayment(regtest, alice, { keyKnown: true }, {
    nonce: 2,
    to: bob.address,
    tokenId: id,
    amount: 25_000n,
    fee: 0n,
  });
  const send = signTokenPayment(regtest, alice, { keyKnown: true }, {
    nonce: 2,
    to: bob.address,
    tokenId: id,
    amount: 25_000n,
    fee: minFeeForTx(regtest, sendDraft),
  });
  assert.equal(chain.addTx(send).status, 'accepted');
  mineOne(chain, clock, addr('pool'));
  assert.equal(chain.tokenBalance(alice.address, id), 925_000n);
  assert.equal(chain.tokenBalance(bob.address, id), 25_000n);
  assert.equal(chain.tokens().length, 1);
  chain.close();
});

test('a second sender cannot queue the same ticker, and a transfer cannot spend an unmined foreign launch', () => {
  const clock = new Clock();
  const chain = openChain(clock);
  const alice = testKey('alice');
  const bob = testKey('bob');
  mine(chain, clock, alice.address, 40);
  mine(chain, clock, bob.address, 40);

  const aliceLaunchDraft = signTokenCreate(regtest, alice, {
    nonce: 0, ticker: utf8('MCAT'), name: utf8('Moon Cat'), decimals: 6, supply: 1_000_000n, fee: 0n,
  });
  const aliceLaunch = signTokenCreate(regtest, alice, {
    nonce: 0, ticker: utf8('MCAT'), name: utf8('Moon Cat'), decimals: 6, supply: 1_000_000n, fee: minFeeForTx(regtest, aliceLaunchDraft),
  });
  assert.equal(chain.addTx(aliceLaunch).status, 'accepted');

  const bobLaunchDraft = signTokenCreate(regtest, bob, {
    nonce: 0, ticker: utf8('MCAT'), name: utf8('Copy Cat'), decimals: 6, supply: 1_000_000n, fee: 0n,
  });
  const bobLaunch = signTokenCreate(regtest, bob, {
    nonce: 0, ticker: utf8('MCAT'), name: utf8('Copy Cat'), decimals: 6, supply: 1_000_000n, fee: minFeeForTx(regtest, bobLaunchDraft),
  });
  const taken = chain.addTx(bobLaunch);
  assert.equal(taken.status, 'rejected');
  assert.equal(taken.status === 'rejected' ? taken.code : '', 'ticker-taken');

  const id = tokenIdOf(alice.address, 0, utf8('MCAT'));
  const bobSendDraft = signTokenPayment(regtest, bob, { keyKnown: false }, {
    nonce: 0, to: alice.address, tokenId: id, amount: 1n, fee: 0n,
  });
  const bobSend = signTokenPayment(regtest, bob, { keyKnown: false }, {
    nonce: 0, to: alice.address, tokenId: id, amount: 1n, fee: minFeeForTx(regtest, bobSendDraft),
  });
  const unknown = chain.addTx(bobSend);
  assert.equal(unknown.status, 'rejected');
  assert.equal(unknown.status === 'rejected' ? unknown.code : '', 'unknown-token');
  chain.close();
});

test('an unmined ordinary launch credits 95 percent, and a queued snapshot lets a claim wait', () => {
  const clock = new Clock();
  const chain = openChain(clock);
  const alice = testKey('alice');
  const bob = testKey('bob');
  const oracle = rewardOracleKey(regtest)!;
  const holder = solanaKeyFromSeed(new Uint8Array(32).fill(9));
  mine(chain, clock, alice.address, 40);
  mine(chain, clock, bob.address, 8);
  mine(chain, clock, oracle.address, 8);

  const launchDraft = signTokenCreate(regtest, alice, {
    nonce: 0, ticker: utf8('MCAT'), name: utf8('Moon Cat'), decimals: 6, supply: 1_000_000n, fee: 0n,
  });
  const launch = signTokenCreate(regtest, alice, {
    nonce: 0, ticker: utf8('MCAT'), name: utf8('Moon Cat'), decimals: 6, supply: 1_000_000n, fee: minFeeForTx(regtest, launchDraft),
  });
  assert.equal(chain.addTx(launch).status, 'accepted');
  const id = tokenIdOf(alice.address, 0, utf8('MCAT'));
  const overDraft = signTokenPayment(regtest, alice, { keyKnown: true }, {
    nonce: 1, to: bob.address, tokenId: id, amount: 960_000n, fee: 0n,
  });
  const over = signTokenPayment(regtest, alice, { keyKnown: true }, {
    nonce: 1, to: bob.address, tokenId: id, amount: 960_000n, fee: minFeeForTx(regtest, overDraft),
  });
  const overResult = chain.addTx(over);
  assert.equal(overResult.status, 'rejected');
  mineOne(chain, clock, addr('pool'));
  assert.equal(chain.tokenBalance(alice.address, id), 950_000n);

  const addDraft = signPoolLiquidity(regtest, alice, {
    nonce: 1, tokenId: id, lmeowAmount: 10n * 100_000_000n, tokenAmount: 100_000n, minLp: 1n, fee: 0n,
  });
  const add = signPoolLiquidity(regtest, alice, {
    nonce: 1, tokenId: id, lmeowAmount: 10n * 100_000_000n, tokenAmount: 100_000n, minLp: 1n, fee: minFeeForTx(regtest, addDraft),
  });
  assert.equal(chain.addTx(add).status, 'accepted');
  mineOne(chain, clock, addr('pool'));
  assert.equal(chain.reward(id)?.graduatedHeight !== null, true);
  assert.equal(chain.reward(id)?.openHeight, null);

  const snapDraft = signTokenRewardSnapshot(regtest, oracle, {
    nonce: 0,
    tokenId: id,
    slot: 99n,
    supply: 100_000_000_000_000_000n,
    holders: [{ owner: holder.owner, platformBalance: 60_000_000_000_000n }],
    fee: 0n,
  });
  const snap = signTokenRewardSnapshot(regtest, oracle, {
    nonce: 0,
    tokenId: id,
    slot: 99n,
    supply: 100_000_000_000_000_000n,
    holders: [{ owner: holder.owner, platformBalance: 60_000_000_000_000n }],
    fee: minFeeForTx(regtest, snapDraft),
  });
  assert.equal(chain.addTx(snap).status, 'accepted');

  const vault = chain.reward(id)!.remaining;
  const bindSig = signSolanaClaim(holder.secret, rewardBindMessage(regtest, bob.address, holder.owner));
  const bindDraft = signTokenRewardBind(regtest, bob, {
    nonce: 0, fee: 0n, solanaOwner: holder.owner, solanaSignature: bindSig,
  });
  const bind = signTokenRewardBind(regtest, bob, {
    nonce: 0, fee: minFeeForTx(regtest, bindDraft), solanaOwner: holder.owner, solanaSignature: bindSig,
  });
  assert.equal(chain.addTx(bind).status, 'accepted');
  const solSig = signSolanaClaim(holder.secret, rewardClaimMessage(regtest, id, bob.address, vault, holder.owner));
  const claimDraft = signTokenRewardClaim(regtest, bob, {
    nonce: 1, tokenId: id, amount: vault, fee: 0n, solanaOwner: holder.owner, solanaSignature: solSig,
  });
  const claim = signTokenRewardClaim(regtest, bob, {
    nonce: 1, tokenId: id, amount: vault, fee: minFeeForTx(regtest, claimDraft), solanaOwner: holder.owner, solanaSignature: solSig,
  });
  const queued = chain.addTx(claim);
  assert.equal(queued.status, 'accepted', queued.status === 'rejected' ? queued.message : '');
  mineOne(chain, clock, addr('pool'));
  assert.equal(chain.tokenBalance(bob.address, id), vault);
  assert.equal(chain.reward(id)?.holders[0]?.claimed, true);
  chain.close();
});
