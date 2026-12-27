import type { Account, Block, Bytes, Pool, StateDelta, StateReader, Token, Tx } from './types.ts';
import type { Params } from './params.ts';
import { BACKUP_PUBKEY_BYTES, BURN_ID_BYTES, HASH_BYTES, PUBKEY_BYTES, backupEraAt, metadataEraAt, tokenEraAt } from './params.ts';
import { equal, toHex } from './bytes.ts';
import {
  isBackupTx,
  isDexTx,
  isPoolLiquidity,
  isRelease,
  isRemoveLiquidity,
  isSwap,
  isTokenCreate,
  isTokenTransfer,
  isTokenTx,
  lmeowCredit,
  lmeowDebit,
  minFeeForTx,
  needsStoredKey,
  storesEverydayKey,
  txSender,
  txSignatureBytes,
  verifyTxSignature,
} from './tx.ts';
import { checkDecimals, checkMetadata, checkTicker, checkTokenName, tokenBalanceKey, tokenFromCreate, tokenIdOf } from './tokens.ts';
import { poolAfterAdd, poolAfterRemove, poolAfterSwap, quoteAdd, quoteRemove, quoteSwap } from './dex.ts';
import { ConsensusError } from './errors.ts';
import { founderKeys } from './genesis.ts';
import { blockSubsidy } from './reward.ts';

const MAX_U64 = (1n << 64n) - 1n;

function fail(code: string, message: string): never {
  throw new ConsensusError(code, message);
}

type SigCheck = (params: Params, tx: Tx, storedPubKey?: Bytes) => boolean;

function readToken(state: StateReader, id: Bytes): Token | undefined {
  return state.getToken?.(id);
}

function readTokenByTicker(state: StateReader, ticker: Bytes): Token | undefined {
  return state.getTokenByTicker?.(ticker);
}

function readTokenBalance(state: StateReader, address: Bytes, tokenId: Bytes): bigint {
  return state.getTokenBalance?.(address, tokenId) ?? 0n;
}

function readPool(state: StateReader, tokenId: Bytes): Pool | undefined {
  return state.getPool?.(tokenId);
}

function readLpBalance(state: StateReader, address: Bytes, tokenId: Bytes): bigint {
  return state.getLpBalance?.(address, tokenId) ?? 0n;
}

// Every rule that reads only the transaction's own bytes, except the signature.
// It does not depend on the height.
function checkTxShape(params: Params, tx: Tx): void {
  if (tx.version !== 1) fail('bad-tx-version', `transaction version must be 1, got ${tx.version}`);
  if (tx.type === 2 || tx.type === 7) {
    if (tx.from.length !== HASH_BYTES) fail('bad-tx-size', `from must be ${HASH_BYTES} bytes`);
  } else if (tx.type === 0 || tx.type === 1 || tx.type === 5 || tx.type === 6 || tx.type === 8 || tx.type === 9 || tx.type === 10 || tx.type === 11) {
    if (tx.fromPubKey.length !== PUBKEY_BYTES) fail('bad-tx-size', `fromPubKey must be ${PUBKEY_BYTES} bytes`);
    if (tx.fromBackupHash.length !== HASH_BYTES) fail('bad-tx-size', `fromBackupHash must be ${HASH_BYTES} bytes`);
  } else if (tx.type === 3 || tx.type === 4) {
    if (tx.fromKeyHash.length !== HASH_BYTES) fail('bad-tx-size', `fromKeyHash must be ${HASH_BYTES} bytes`);
    if (tx.fromBackupPubKey.length !== BACKUP_PUBKEY_BYTES) fail('bad-tx-size', `fromBackupPubKey must be ${BACKUP_PUBKEY_BYTES} bytes`);
  } else {
    fail('bad-tx-type', `unknown transaction type ${(tx as Tx).type}`);
  }
  if (tx.to.length !== HASH_BYTES) fail('bad-tx-size', `to must be ${HASH_BYTES} bytes`);
  const sigBytes = txSignatureBytes(tx.type);
  if (tx.signature.length !== sigBytes) fail('bad-tx-size', `signature must be ${sigBytes} bytes`);
  if (!Number.isSafeInteger(tx.nonce) || tx.nonce < 0) fail('bad-nonce', `nonce ${tx.nonce} is not a valid u64 in range`);
  if (tx.amount <= 0n) fail('zero-amount', 'amount must be above zero');
  if (tx.amount > MAX_U64) fail('amount-overflow', 'amount does not fit in u64');

  const { reserveAddress } = founderKeys(params);
  if (equal(tx.to, reserveAddress)) fail('to-reserve', 'no transaction may pay the reserve');

  if (isRelease(tx)) {
    if (!equal(txSender(tx), reserveAddress)) fail('release-not-reserve', 'a reserve release must come from the reserve address');
    if (tx.burnId.length !== BURN_ID_BYTES) fail('bad-tx-size', `burnId must be ${BURN_ID_BYTES} bytes`);
    if (tx.burnTickets <= 0n || tx.burnTickets > MAX_U64) fail('bad-release-amount', 'burnTickets must be a positive u64');
    if (tx.amount !== tx.burnTickets * params.pawsPerTicketUnit) {
      fail('bad-release-amount', `amount ${tx.amount} must equal burnTickets ${tx.burnTickets} times ${params.pawsPerTicketUnit}`);
    }
    return;
  }

  if (tx.fee < 0n || tx.fee > MAX_U64) fail('bad-fee', 'fee must be a u64');
  if (equal(txSender(tx), reserveAddress)) fail('reserve-transfer', 'the reserve can only send reserve releases');

  if (isTokenCreate(tx)) {
    if (!equal(tx.to, txSender(tx))) fail('bad-token-create', 'a token launch mints to the issuer');
    checkTicker(params, tx.ticker);
    checkTokenName(params, tx.name);
    checkDecimals(params, tx.decimals);
    checkMetadata(params, tx.metadata);
    if (tx.type === 5 && tx.metadata.length !== 0) fail('bad-token-metadata', 'a type 5 launch has no metadata field');
    return;
  }

  if (isTokenTransfer(tx)) {
    if (tx.tokenId.length !== HASH_BYTES) fail('bad-tx-size', `tokenId must be ${HASH_BYTES} bytes`);
    if (tx.memo.length > params.maxMemoBytes) fail('memo-too-long', `memo is ${tx.memo.length} bytes, limit ${params.maxMemoBytes}`);
    return;
  }

  if (isDexTx(tx)) {
    if (!equal(tx.to, txSender(tx))) fail('bad-dex', 'a DEX transaction pays the sender');
    if (tx.tokenId.length !== HASH_BYTES) fail('bad-tx-size', `tokenId must be ${HASH_BYTES} bytes`);
    if (isPoolLiquidity(tx)) {
      if (tx.tokenAmount <= 0n) fail('zero-amount', 'tokenAmount must be above zero');
      if (tx.tokenAmount > MAX_U64) fail('amount-overflow', 'tokenAmount does not fit in u64');
      if (tx.minLp < 0n || tx.minLp > MAX_U64) fail('bad-tx-field', 'minLp must be a u64');
      return;
    }
    if (isSwap(tx)) {
      if (tx.side !== 0 && tx.side !== 1) fail('bad-tx-field', 'side must be 0 or 1');
      if (tx.minOut < 0n || tx.minOut > MAX_U64) fail('bad-tx-field', 'minOut must be a u64');
      return;
    }
    if (tx.minLmeow < 0n || tx.minLmeow > MAX_U64) fail('bad-tx-field', 'minLmeow must be a u64');
    if (tx.minToken < 0n || tx.minToken > MAX_U64) fail('bad-tx-field', 'minToken must be a u64');
    return;
  }

  if (tx.memo.length > params.maxMemoBytes) fail('memo-too-long', `memo is ${tx.memo.length} bytes, limit ${params.maxMemoBytes}`);
}

// Which key may sign depends on the height of the block. Before the switch
// only everyday signatures count (types 0, 1, 2). From the switch height on
// only backup signatures count (types 3, 4). So a broken everyday scheme
// cannot move a coin after the switch, and a backup signature cannot before it.
export function checkTxEra(params: Params, tx: Tx, height: number): void {
  const backupEra = backupEraAt(params, height);
  if (isBackupTx(tx) !== backupEra) {
    fail('wrong-era', `a type ${tx.type} transaction is not allowed at height ${height}, which is in the ${backupEra ? 'backup' : 'everyday'} era`);
  }
  if ((isTokenTx(tx) || isDexTx(tx)) && !tokenEraAt(params, height)) {
    fail('tokens-closed', `token transactions are not allowed at height ${height}`);
  }
  if (tx.type === 11 && !metadataEraAt(params, height)) {
    fail('metadata-closed', `token metadata launches are not allowed at height ${height}`);
  }
}

// The shape rules and, for every type that carries its own key, the signature.
// Type 2 carries no key, so its signature is checked against the stored key when it is applied.
export function checkTxStateless(params: Params, tx: Tx): void {
  checkTxShape(params, tx);
  if (!needsStoredKey(tx) && !verifyTxSignature(params, tx)) fail('bad-signature', 'signature does not verify');
}

// Copy-on-write view over a StateReader. Only touched accounts are stored.
class Overlay {
  readonly base: StateReader;
  readonly accounts = new Map<string, Account>();
  readonly burns = new Set<string>();
  readonly keys = new Map<string, Bytes>();
  readonly tokens = new Map<string, Token>();
  readonly tokenBalances = new Map<string, bigint>();
  readonly tickers = new Map<string, string>();
  readonly pools = new Map<string, Pool | undefined>();
  readonly lpBalances = new Map<string, bigint>();

  constructor(base: StateReader) {
    this.base = base;
  }

  get(address: Bytes): Account {
    const key = toHex(address);
    const own = this.accounts.get(key);
    if (own) return own;
    const stored = this.base.getAccount(address);
    return stored ? { balance: stored.balance, nonce: stored.nonce } : { balance: 0n, nonce: 0 };
  }

  set(address: Bytes, account: Account): void {
    this.accounts.set(toHex(address), account);
  }

  burnUsed(burnId: Bytes): boolean {
    return this.burns.has(toHex(burnId)) || this.base.hasBurn(burnId);
  }

  pubKey(address: Bytes): Bytes | undefined {
    return this.keys.get(toHex(address)) ?? this.base.getPubKey(address);
  }

  token(id: Bytes): Token | undefined {
    return this.tokens.get(toHex(id)) ?? readToken(this.base, id);
  }

  tokenByTicker(ticker: Bytes): Token | undefined {
    const hex = this.tickers.get(toHex(ticker));
    if (hex) return this.tokens.get(hex);
    return readTokenByTicker(this.base, ticker);
  }

  tokenBalance(address: Bytes, tokenId: Bytes): bigint {
    const key = tokenBalanceKey(toHex(address), toHex(tokenId));
    return this.tokenBalances.get(key) ?? readTokenBalance(this.base, address, tokenId);
  }

  setTokenBalance(address: Bytes, tokenId: Bytes, balance: bigint): void {
    this.tokenBalances.set(tokenBalanceKey(toHex(address), toHex(tokenId)), balance);
  }

  pool(tokenId: Bytes): Pool | undefined {
    const key = toHex(tokenId);
    return this.pools.has(key) ? this.pools.get(key) : readPool(this.base, tokenId);
  }

  setPool(tokenId: Bytes, pool: Pool | undefined): void {
    this.pools.set(toHex(tokenId), pool);
  }

  lpBalance(address: Bytes, tokenId: Bytes): bigint {
    const key = tokenBalanceKey(toHex(address), toHex(tokenId));
    return this.lpBalances.get(key) ?? readLpBalance(this.base, address, tokenId);
  }

  setLpBalance(address: Bytes, tokenId: Bytes, balance: bigint): void {
    this.lpBalances.set(tokenBalanceKey(toHex(address), toHex(tokenId)), balance);
  }
}

// With sigLast unset this checks a type 2 signature where block validation
// always has, and the caller has already checked every other type. With sigLast
// set the signature of every type is checked here, after all cheaper checks.
// The caller has already checked the shape and the era.
function applyTx(params: Params, tx: Tx, view: Overlay, height: number, sigLast?: SigCheck): bigint {
  const from = txSender(tx);
  const key = needsStoredKey(tx) ? view.pubKey(from) : undefined;
  if (needsStoredKey(tx)) {
    if (!key) fail('unknown-key', `no public key is stored for ${toHex(from)}, send a type 0 transfer first`);
    if (!sigLast && !verifyTxSignature(params, tx, key)) fail('bad-signature', 'signature does not verify against the stored key');
  }
  const sender = view.get(from);
  if (tx.nonce !== sender.nonce) fail('bad-nonce', `nonce ${tx.nonce} does not match account nonce ${sender.nonce}`);

  const fee = isRelease(tx) ? 0n : tx.fee;
  // Byte fees stay a mempool policy for LMEOW transfers, as on launch day.
  // A token launch must also pay the launch fee, which is a consensus rule.
  if (isTokenCreate(tx) && fee < minFeeForTx(params, tx)) {
    fail('low-fee', `fee ${fee} is below the minimum ${minFeeForTx(params, tx)} for this token launch`);
  }
  if (isRelease(tx) && view.burnUsed(tx.burnId)) fail('burn-reused', `burn id ${toHex(tx.burnId)} was already redeemed`);

  const debit = lmeowDebit(tx);
  if (sender.balance < debit) {
    fail('insufficient-balance', `balance ${sender.balance} does not cover ${debit}`);
  }
  if (sigLast && !sigLast(params, tx, key)) fail('bad-signature', 'signature does not verify');

  view.set(from, { balance: sender.balance - debit, nonce: sender.nonce + 1 });

  if (isTokenCreate(tx)) {
    if (view.tokenByTicker(tx.ticker)) fail('ticker-taken', 'that ticker is already launched');
    const id = tokenIdOf(from, tx.nonce, tx.ticker);
    if (view.token(id)) fail('token-exists', 'that token id already exists');
    const token = tokenFromCreate(from, tx.nonce, tx.ticker, tx.name, tx.decimals, tx.amount, height, tx.metadata);
    view.tokens.set(toHex(id), token);
    view.tickers.set(toHex(tx.ticker), toHex(id));
    view.setTokenBalance(from, id, tx.amount);
  } else if (isTokenTransfer(tx)) {
    if (!view.token(tx.tokenId)) fail('unknown-token', `no token ${toHex(tx.tokenId)}`);
    const have = view.tokenBalance(from, tx.tokenId);
    if (have < tx.amount) fail('insufficient-token', `token balance ${have} does not cover ${tx.amount}`);
    view.setTokenBalance(from, tx.tokenId, have - tx.amount);
    view.setTokenBalance(tx.to, tx.tokenId, view.tokenBalance(tx.to, tx.tokenId) + tx.amount);
  } else if (isDexTx(tx)) {
    applyDex(tx, view, from);
  } else {
    const credit = lmeowCredit(tx);
    const recipient = view.get(tx.to);
    view.set(tx.to, { balance: recipient.balance + credit, nonce: recipient.nonce });
  }

  if (isRelease(tx)) view.burns.add(toHex(tx.burnId));
  // The first applied type 0, 5, 6, 8, 9 or 10 of an address stores its everyday key. From then on the address can send type 2 or 7.
  if (storesEverydayKey(tx) && tx.type !== 7 && 'fromPubKey' in tx && !view.pubKey(from)) view.keys.set(toHex(from), tx.fromPubKey);
  return fee;
}

function creditSender(view: Overlay, from: Bytes, amount: bigint): void {
  if (amount === 0n) return;
  const sender = view.get(from);
  const next = sender.balance + amount;
  if (next > MAX_U64) fail('amount-overflow', 'balance does not fit in u64');
  view.set(from, { balance: next, nonce: sender.nonce });
}

function applyDex(tx: Tx, view: Overlay, from: Bytes): void {
  if (!isDexTx(tx)) return;
  if (!view.token(tx.tokenId)) fail('unknown-token', `no token ${toHex(tx.tokenId)}`);
  if (isPoolLiquidity(tx)) {
    const pool = view.pool(tx.tokenId);
    const add = quoteAdd(pool, tx.amount, tx.tokenAmount);
    if (add.lp < tx.minLp) fail('slippage', `LP ${add.lp} is below minLp ${tx.minLp}`);
    const have = view.tokenBalance(from, tx.tokenId);
    if (have < add.token) fail('insufficient-token', `token balance ${have} does not cover ${add.token}`);
    view.setTokenBalance(from, tx.tokenId, have - add.token);
    creditSender(view, from, tx.amount - add.lmeow);
    view.setPool(tx.tokenId, poolAfterAdd(tx.tokenId, pool, add));
    view.setLpBalance(from, tx.tokenId, view.lpBalance(from, tx.tokenId) + add.lp);
    return;
  }
  const pool = view.pool(tx.tokenId);
  if (!pool) fail('empty-pool', `no pool for token ${toHex(tx.tokenId)}`);
  if (isSwap(tx)) {
    if (tx.side === 0) {
      const out = quoteSwap(tx.amount, pool.lmeow, pool.token);
      if (out < tx.minOut) fail('slippage', `swap out ${out} is below minOut ${tx.minOut}`);
      view.setTokenBalance(from, tx.tokenId, view.tokenBalance(from, tx.tokenId) + out);
      view.setPool(tx.tokenId, poolAfterSwap(pool, 0, tx.amount, out));
      return;
    }
    const have = view.tokenBalance(from, tx.tokenId);
    if (have < tx.amount) fail('insufficient-token', `token balance ${have} does not cover ${tx.amount}`);
    const out = quoteSwap(tx.amount, pool.token, pool.lmeow);
    if (out < tx.minOut) fail('slippage', `swap out ${out} is below minOut ${tx.minOut}`);
    view.setTokenBalance(from, tx.tokenId, have - tx.amount);
    creditSender(view, from, out);
    view.setPool(tx.tokenId, poolAfterSwap(pool, 1, tx.amount, out));
    return;
  }
  const haveLp = view.lpBalance(from, tx.tokenId);
  if (haveLp < tx.amount) fail('insufficient-lp', `LP balance ${haveLp} does not cover ${tx.amount}`);
  const out = quoteRemove(pool, tx.amount);
  if (out.lmeow < tx.minLmeow || out.token < tx.minToken) fail('slippage', 'remove amounts are below the minimums');
  view.setLpBalance(from, tx.tokenId, haveLp - tx.amount);
  view.setTokenBalance(from, tx.tokenId, view.tokenBalance(from, tx.tokenId) + out.token);
  creditSender(view, from, out.lmeow);
  view.setPool(tx.tokenId, poolAfterRemove(pool, tx.amount, out));
}

export function applyBlock(params: Params, block: Block, state: StateReader): StateDelta {
  const { reserveAddress } = founderKeys(params);
  if (equal(block.header.miner, reserveAddress)) fail('miner-is-reserve', 'the reserve cannot be a block miner');
  const releases = block.txs.filter(isRelease).length;
  if (releases > params.maxReleasesPerBlock) {
    fail('too-many-releases', `${releases} reserve releases in one block, limit ${params.maxReleasesPerBlock}`);
  }
  const creates = block.txs.filter(isTokenCreate).length;
  if (creates > params.maxTokenCreatesPerBlock) {
    fail('too-many-token-creates', `${creates} token launches in one block, limit ${params.maxTokenCreatesPerBlock}`);
  }

  const view = new Overlay(state);
  const height = block.header.height;
  let fees = 0n;
  let released = 0n;
  for (const tx of block.txs) {
    checkTxShape(params, tx);
    checkTxEra(params, tx, height);
    if (!needsStoredKey(tx) && !verifyTxSignature(params, tx)) fail('bad-signature', 'signature does not verify');
    fees += applyTx(params, tx, view, height);
    if (isRelease(tx)) released += tx.amount;
  }

  const subsidy = blockSubsidy(params, block.header.height);
  if (subsidy + fees > 0n) {
    const miner = view.get(block.header.miner);
    view.set(block.header.miner, { balance: miner.balance + subsidy + fees, nonce: miner.nonce });
  }
  return {
    accounts: view.accounts,
    burns: [...view.burns],
    keys: view.keys,
    tokens: view.tokens,
    tokenBalances: view.tokenBalances,
    pools: view.pools,
    lpBalances: view.lpBalances,
    subsidy,
    fees,
    released,
  };
}

// The path a relayed transaction takes. `height` is the height of the block
// the transaction would go into, the next one. The signature is checked last,
// so a transaction that fails a cheap check never costs a signature check. It
// accepts exactly what applyBlock accepts in a block at that height. Tests
// pass their own sigCheck to count the calls.
export function checkTxAgainstState(
  params: Params,
  tx: Tx,
  state: StateReader,
  height: number,
  sigCheck: SigCheck = verifyTxSignature,
): void {
  checkTxShape(params, tx);
  checkTxEra(params, tx, height);
  applyTx(params, tx, new Overlay(state), height, sigCheck);
}
