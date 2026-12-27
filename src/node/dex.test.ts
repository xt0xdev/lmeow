import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  minFeeForTx,
  signPoolLiquidity,
  signSwap,
  signTokenCreate,
  toHex,
  tokenIdOf,
  utf8,
} from '../core/index.ts';
import { Clock, addr, mine, mineOne, openChain, regtest, testKey } from './testkit.ts';

function feeOf(make: (fee: bigint) => ReturnType<typeof signTokenCreate> | ReturnType<typeof signPoolLiquidity> | ReturnType<typeof signSwap>) {
  return minFeeForTx(regtest, make(0n));
}

test('a launch, pool and swap survive the mempool and a block', () => {
  const clock = new Clock();
  const chain = openChain(clock);
  const alice = testKey('alice');
  mine(chain, clock, alice.address, 40);

  const create = signTokenCreate(regtest, alice, {
    nonce: 0,
    ticker: utf8('MCAT'),
    name: utf8('Moon Cat'),
    decimals: 6,
    supply: 1_000_000n,
    fee: feeOf((fee) => signTokenCreate(regtest, alice, { nonce: 0, ticker: utf8('MCAT'), name: utf8('Moon Cat'), decimals: 6, supply: 1_000_000n, fee })),
  });
  assert.equal(chain.addTx(create).status, 'accepted');
  mineOne(chain, clock, addr('pool'));
  const id = tokenIdOf(alice.address, 0, utf8('MCAT'));

  const add = signPoolLiquidity(regtest, alice, {
    nonce: 1,
    tokenId: id,
    lmeowAmount: 5n * 100_000_000n,
    tokenAmount: 100_000n,
    minLp: 1n,
    fee: feeOf((fee) => signPoolLiquidity(regtest, alice, { nonce: 1, tokenId: id, lmeowAmount: 5n * 100_000_000n, tokenAmount: 100_000n, minLp: 1n, fee })),
  });
  assert.equal(chain.addTx(add).status, 'accepted');
  mineOne(chain, clock, addr('pool'));
  assert.equal(chain.dexPool(id)?.token, 100_000n);
  assert.ok(chain.lpBalance(alice.address, id) > 0n);

  const before = chain.tokenBalance(alice.address, id);
  const swap = signSwap(regtest, alice, {
    nonce: 2,
    tokenId: id,
    side: 0,
    amount: 1n * 100_000_000n,
    minOut: 1n,
    fee: feeOf((fee) => signSwap(regtest, alice, { nonce: 2, tokenId: id, side: 0, amount: 1n * 100_000_000n, minOut: 1n, fee })),
  });
  assert.equal(chain.addTx(swap).status, 'accepted');
  mineOne(chain, clock, addr('pool'));
  assert.ok(chain.tokenBalance(alice.address, id) > before);
  assert.equal(toHex(chain.dexPools()[0].tokenId), toHex(id));
  chain.close();
});
