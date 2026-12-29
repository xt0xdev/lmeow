import type { Account, Block, Bytes, Pool, RewardBook, StateDelta, StateReader, Token, Tx } from './types.ts';
import type { Params } from './params.ts';
import { BACKUP_PUBKEY_BYTES, BURN_ID_BYTES, HASH_BYTES, PUBKEY_BYTES, backupEraAt, metadataEraAt, mintableEraAt, multiSendEraAt, rewardEraAt, tokenEraAt } from './params.ts';
import { equal, fromHex, toHex } from './bytes.ts';
import {
  isBackupTx,
  isDexTx,
  isPoolLiquidity,
  isRelease,
  isRemoveLiquidity,
  isSwap,
  isMultiSend,
  isTokenBurn,
  isTokenCreate,
  isTokenMint,
  isTokenMultiSend,
  isTokenRewardBind,
  isTokenRewardClaim,
  isTokenRewardSnapshot,
  isTokenTransfer,
  isTokenTx,
  txOutputs,
  lmeowCredit,
  lmeowDebit,
  minFeeForTx,
  needsStoredKey,
  storesEverydayKey,
  txSender,
  txSignatureBytes,
  verifyTxSignature,
} from './tx.ts';
import { checkDecimals, checkMetadata, checkTicker, checkTokenName, tokenBalanceKey, tokenFromCreate, tokenIdOf, tokenIdentityEqual, tokensEqual } from './tokens.ts';
import {
  cloneReward,
  launchSplit,
  rewardBindMessage,
  rewardClaimMessage,
  rewardOracleAddress,
  isSolanaOwner,
  qualifiesForReward,
  snapshotHolders,
  tokenTreasuryAddress,
  verifySolanaClaim,
} from './rewards.ts';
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

function readTokenMint(state: StateReader, mintId: Bytes): boolean {
  return state.hasTokenMint?.(mintId) ?? false;
}

function readTokenBurn(state: StateReader, burnId: Bytes): boolean {
  return state.hasTokenBurn?.(burnId) ?? false;
}

// Every rule that reads only the transaction's own bytes, except the signature.
// It does not depend on the height.
function checkTxShape(params: Params, tx: Tx): void {
  if (tx.version !== 1) fail('bad-tx-version', `transaction version must be 1, got ${tx.version}`);
  if (tx.type === 2 || tx.type === 7) {
    if (tx.from.length !== HASH_BYTES) fail('bad-tx-size', `from must be ${HASH_BYTES} bytes`);
  } else if (tx.type === 0 || tx.type === 1 || tx.type === 5 || tx.type === 6 || tx.type === 8 || tx.type === 9 || tx.type === 10 || tx.type === 11 || tx.type === 12 || tx.type === 13 || tx.type === 14 || tx.type === 15 || tx.type === 16 || tx.type === 17 || tx.type === 18 || tx.type === 19) {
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
  if (tx.type === 12 || tx.type === 18 || tx.type === 19) {
    if (tx.amount < 0n) fail('zero-amount', 'amount must be zero or above');
  } else if (tx.amount <= 0n) fail('zero-amount', 'amount must be above zero');
  if (tx.amount > MAX_U64) fail('amount-overflow', 'amount does not fit in u64');

  const { reserveAddress } = founderKeys(params);
  if (isMultiSend(tx)) {
    if (tx.outputs.length < 2 || tx.outputs.length > params.maxMultiSendOutputs) {
      fail('bad-multi-send', `multi-send needs 2 to ${params.maxMultiSendOutputs} outputs`);
    }
    const seen = new Set<string>();
    let sum = 0n;
    for (const out of tx.outputs) {
      if (out.to.length !== HASH_BYTES) fail('bad-tx-size', `to must be ${HASH_BYTES} bytes`);
      if (out.amount <= 0n) fail('zero-amount', 'amount must be above zero');
      if (out.amount > MAX_U64) fail('amount-overflow', 'amount does not fit in u64');
      if (equal(out.to, reserveAddress)) fail('to-reserve', 'no transaction may pay the reserve');
      const hex = toHex(out.to);
      if (seen.has(hex)) fail('bad-multi-send', 'multi-send cannot pay the same address twice');
      seen.add(hex);
      sum += out.amount;
    }
    if (sum !== tx.amount) fail('bad-multi-send', 'multi-send amount must equal the sum of the outputs');
    if (!equal(tx.to, tx.outputs[0].to)) fail('bad-multi-send', 'multi-send to must be the first recipient');
  } else if (equal(tx.to, reserveAddress)) fail('to-reserve', 'no transaction may pay the reserve');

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
    if (tx.type === 12) {
      const authority = tx.mintAuthority ?? new Uint8Array(0);
      if (authority.length !== HASH_BYTES) fail('bad-tx-size', `mintAuthority must be ${HASH_BYTES} bytes`);
      if (equal(authority, reserveAddress)) fail('to-reserve', 'the reserve cannot be a mint authority');
    }
    return;
  }

  if (isTokenMint(tx) || isTokenBurn(tx)) {
    if (tx.tokenId.length !== HASH_BYTES) fail('bad-tx-size', `tokenId must be ${HASH_BYTES} bytes`);
    if (isTokenMint(tx) && tx.mintId.length !== BURN_ID_BYTES) fail('bad-tx-size', `mintId must be ${BURN_ID_BYTES} bytes`);
    if (isTokenBurn(tx)) {
      if (tx.burnId.length !== BURN_ID_BYTES) fail('bad-tx-size', `burnId must be ${BURN_ID_BYTES} bytes`);
      if (!equal(tx.to, txSender(tx))) fail('bad-token-burn', 'a token burn pays the sender');
    }
    return;
  }

  if (isTokenRewardClaim(tx)) {
    if (tx.tokenId.length !== HASH_BYTES) fail('bad-tx-size', `tokenId must be ${HASH_BYTES} bytes`);
    if (tx.solanaOwner.length !== HASH_BYTES) fail('bad-tx-size', `solanaOwner must be ${HASH_BYTES} bytes`);
    if (tx.solanaSignature.length !== 64) fail('bad-tx-size', 'solanaSignature must be 64 bytes');
    if (!equal(tx.to, txSender(tx))) fail('bad-reward-claim', 'a reward claim pays the sender');
    return;
  }

  if (isTokenRewardBind(tx)) {
    if (tx.solanaOwner.length !== HASH_BYTES) fail('bad-tx-size', `solanaOwner must be ${HASH_BYTES} bytes`);
    if (tx.solanaSignature.length !== 64) fail('bad-tx-size', 'solanaSignature must be 64 bytes');
    if (!equal(tx.to, txSender(tx))) fail('bad-reward-bind', 'a reward bind pays the sender');
    if (tx.amount !== 0n) fail('bad-reward-bind', 'a reward bind moves no LMEOW');
    if (!isSolanaOwner(tx.solanaOwner)) fail('bad-reward-bind', 'bind owner must be a Solana wallet');
    return;
  }

  if (isTokenRewardSnapshot(tx)) {
    if (tx.tokenId.length !== HASH_BYTES) fail('bad-tx-size', `tokenId must be ${HASH_BYTES} bytes`);
    if (!equal(tx.to, txSender(tx))) fail('bad-reward-snapshot', 'a reward snapshot pays the sender');
    if (tx.amount !== 0n) fail('bad-reward-snapshot', 'a reward snapshot moves no LMEOW');
    if (tx.holders.length > params.maxRewardHolders) fail('bad-reward-snapshot', `reward snapshot needs at most ${params.maxRewardHolders} holders`);
    const seen = new Set<string>();
    for (const row of tx.holders) {
      if (row.owner.length !== HASH_BYTES) fail('bad-tx-size', `owner must be ${HASH_BYTES} bytes`);
      if (!isSolanaOwner(row.owner)) fail('bad-reward-snapshot', 'snapshot owner must be a Solana wallet');
      if (row.platformBalance <= 0n) fail('zero-amount', 'snapshot balance must be above zero');
      const hex = toHex(row.owner);
      if (seen.has(hex)) fail('bad-reward-snapshot', 'reward snapshot cannot name the same owner twice');
      seen.add(hex);
    }
    return;
  }

  if (isTokenTransfer(tx)) {
    if (tx.tokenId.length !== HASH_BYTES) fail('bad-tx-size', `tokenId must be ${HASH_BYTES} bytes`);
    if (tx.memo.length > params.maxMemoBytes) fail('memo-too-long', `memo is ${tx.memo.length} bytes, limit ${params.maxMemoBytes}`);
    return;
  }

  if (isMultiSend(tx)) {
    if (isTokenMultiSend(tx) && tx.tokenId.length !== HASH_BYTES) fail('bad-tx-size', `tokenId must be ${HASH_BYTES} bytes`);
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
  if ((tx.type === 12 || tx.type === 13 || tx.type === 14) && !mintableEraAt(params, height)) {
    fail('mintable-closed', `mintable token transactions are not allowed at height ${height}`);
  }
  if ((tx.type === 15 || tx.type === 16) && !multiSendEraAt(params, height)) {
    fail('multi-send-closed', `multi-send transactions are not allowed at height ${height}`);
  }
  if (tx.type === 16 && !tokenEraAt(params, height)) {
    fail('tokens-closed', `token transactions are not allowed at height ${height}`);
  }
  if ((tx.type === 17 || tx.type === 18 || tx.type === 19) && !rewardEraAt(params, height)) {
    fail('rewards-closed', `reward transactions are not allowed at height ${height}`);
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
  readonly tokenMints = new Set<string>();
  readonly tokenBurns = new Set<string>();
  readonly rewards = new Map<string, RewardBook>();
  readonly binds = new Map<string, Bytes | undefined>();
  readonly bindsByLmeow = new Map<string, Bytes | undefined>();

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

  mintUsed(mintId: Bytes): boolean {
    return this.tokenMints.has(toHex(mintId)) || readTokenMint(this.base, mintId);
  }

  tokenBurnUsed(burnId: Bytes): boolean {
    return this.tokenBurns.has(toHex(burnId)) || readTokenBurn(this.base, burnId);
  }

  reward(tokenId: Bytes): RewardBook | undefined {
    const hex = toHex(tokenId);
    if (this.rewards.has(hex)) return this.rewards.get(hex);
    const stored = this.base.getReward?.(tokenId);
    return stored ? cloneReward(stored) : undefined;
  }

  setReward(book: RewardBook): void {
    this.rewards.set(toHex(book.tokenId), cloneReward(book));
  }

  bindOf(solanaOwner: Bytes): Bytes | undefined {
    const hex = toHex(solanaOwner);
    if (this.binds.has(hex)) return this.binds.get(hex);
    return this.base.getBind?.(solanaOwner);
  }

  bindByLmeow(lmeow: Bytes): Bytes | undefined {
    const hex = toHex(lmeow);
    if (this.bindsByLmeow.has(hex)) return this.bindsByLmeow.get(hex);
    return this.base.getBindByLmeow?.(lmeow);
  }

  setBind(solanaOwner: Bytes, lmeow: Bytes | undefined): void {
    const ownerHex = toHex(solanaOwner);
    const previous = this.bindOf(solanaOwner);
    if (previous) this.bindsByLmeow.set(toHex(previous), undefined);
    this.binds.set(ownerHex, lmeow);
    if (lmeow) this.bindsByLmeow.set(toHex(lmeow), solanaOwner);
  }

  listAccounts(): { address: Bytes; balance: bigint }[] {
    if (!this.base.listAccounts) fail('rewards-unavailable', 'the holder list is not available');
    const map = new Map<string, { address: Bytes; balance: bigint }>();
    for (const row of this.base.listAccounts()) map.set(toHex(row.address), row);
    for (const [hex, acct] of this.accounts) map.set(hex, { address: fromHex(hex), balance: acct.balance });
    return [...map.values()];
  }

  listPools(): Pool[] {
    const map = new Map<string, Pool>();
    for (const pool of this.base.listPools?.() ?? []) map.set(toHex(pool.tokenId), pool);
    for (const [hex, pool] of this.pools) {
      if (pool === undefined) map.delete(hex);
      else map.set(hex, pool);
    }
    return [...map.values()];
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
    const mintable = tx.type === 12;
    const token = tokenFromCreate(
      from,
      tx.nonce,
      tx.ticker,
      tx.name,
      tx.decimals,
      tx.amount,
      height,
      tx.metadata,
      mintable,
      mintable ? (tx.mintAuthority ?? from) : new Uint8Array(0),
    );
    view.tokens.set(toHex(id), token);
    view.tickers.set(toHex(tx.ticker), toHex(id));
    if (view.tokenBalance(from, id) !== 0n) fail('token-immutable', 'a token launch cannot rewrite an existing balance');
    if (!mintable && rewardEraAt(params, height)) {
      const { reserveAddress } = founderKeys(params);
      const treasury = tokenTreasuryAddress(params);
      if (!treasury) fail('no-treasury', 'this network has no token treasury, so an ordinary launch cannot split rewards');
      if (equal(treasury, reserveAddress)) fail('to-reserve', 'the reserve cannot be the token treasury');
      const split = launchSplit(tx.amount);
      const issuerShare = equal(treasury, from) ? split.issuer + split.treasury : split.issuer;
      view.setTokenBalance(from, id, issuerShare);
      if (split.treasury > 0n && !equal(treasury, from)) view.setTokenBalance(treasury, id, split.treasury);
      if (split.rewards > 0n) {
        view.setReward({
          tokenId: id,
          remaining: split.rewards,
          graduatedHeight: null,
          openHeight: null,
          eligibleTotal: 0n,
          vaultAtOpen: 0n,
          holders: [],
        });
      }
      const held = view.tokenBalance(from, id) + (equal(treasury, from) ? 0n : view.tokenBalance(treasury, id)) + (view.reward(id)?.remaining ?? 0n);
      if (held !== tx.amount) fail('token-immutable', 'a launch split must keep the token supply');
    } else {
      view.setTokenBalance(from, id, tx.amount);
    }
  } else if (isTokenMint(tx)) {
    const token = view.token(tx.tokenId);
    if (!token) fail('unknown-token', `no token ${toHex(tx.tokenId)}`);
    if (!token.mintable) fail('not-mintable', 'that token cannot be minted');
    if (!equal(from, token.mintAuthority)) fail('not-mint-authority', 'only the mint authority can mint this token');
    if (view.mintUsed(tx.mintId)) fail('mint-reused', `mint id ${toHex(tx.mintId)} was already used`);
    const nextSupply = token.supply + tx.amount;
    if (nextSupply > MAX_U64) fail('amount-overflow', 'token supply does not fit in u64');
    const dest = view.tokenBalance(tx.to, tx.tokenId);
    const nextBal = dest + tx.amount;
    if (nextBal > MAX_U64) fail('amount-overflow', 'token balance does not fit in u64');
    view.tokens.set(toHex(tx.tokenId), { ...token, supply: nextSupply });
    view.setTokenBalance(tx.to, tx.tokenId, nextBal);
    view.tokenMints.add(toHex(tx.mintId));
    const after = view.token(tx.tokenId);
    if (!after || !tokenIdentityEqual(token, after) || after.supply !== nextSupply) {
      fail('token-immutable', 'a mint can change supply only');
    }
  } else if (isTokenBurn(tx)) {
    const token = view.token(tx.tokenId);
    if (!token) fail('unknown-token', `no token ${toHex(tx.tokenId)}`);
    if (!token.mintable) fail('not-mintable', 'that token cannot be burned');
    if (view.tokenBurnUsed(tx.burnId)) fail('burn-reused', `burn id ${toHex(tx.burnId)} was already used`);
    const have = view.tokenBalance(from, tx.tokenId);
    if (have < tx.amount) fail('insufficient-token', `token balance ${have} does not cover ${tx.amount}`);
    if (token.supply < tx.amount) fail('insufficient-token', `token supply ${token.supply} does not cover ${tx.amount}`);
    const nextSupply = token.supply - tx.amount;
    view.tokens.set(toHex(tx.tokenId), { ...token, supply: nextSupply });
    view.setTokenBalance(from, tx.tokenId, have - tx.amount);
    view.tokenBurns.add(toHex(tx.burnId));
    const after = view.token(tx.tokenId);
    if (!after || !tokenIdentityEqual(token, after) || after.supply !== nextSupply) {
      fail('token-immutable', 'a burn can change supply only');
    }
  } else if (isTokenTransfer(tx)) {
    const token = view.token(tx.tokenId);
    if (!token) fail('unknown-token', `no token ${toHex(tx.tokenId)}`);
    const have = view.tokenBalance(from, tx.tokenId);
    const dest = view.tokenBalance(tx.to, tx.tokenId);
    if (have < tx.amount) fail('insufficient-token', `token balance ${have} does not cover ${tx.amount}`);
    view.setTokenBalance(from, tx.tokenId, have - tx.amount);
    view.setTokenBalance(tx.to, tx.tokenId, dest + tx.amount);
    const moved = view.tokenBalance(from, tx.tokenId) + view.tokenBalance(tx.to, tx.tokenId);
    if (moved !== have + dest) fail('token-immutable', 'a token transfer cannot change the combined balances');
    const after = view.token(tx.tokenId);
    if (!after || !tokensEqual(token, after)) fail('token-immutable', 'token name, supply and metadata cannot change after launch');
  } else if (isDexTx(tx)) {
    const token = view.token(tx.tokenId);
    applyDex(params, tx, view, from, height);
    const after = view.token(tx.tokenId);
    if (token && (!after || !tokensEqual(token, after))) fail('token-immutable', 'token name, supply and metadata cannot change after launch');
  } else if (isTokenRewardClaim(tx)) {
    applyRewardClaim(params, view, tx, from);
  } else if (isTokenRewardSnapshot(tx)) {
    applyRewardSnapshot(params, view, tx, from, height);
  } else if (isTokenRewardBind(tx)) {
    applyRewardBind(params, view, tx, from);
  } else if (isMultiSend(tx)) {
    if (isTokenMultiSend(tx)) {
      const token = view.token(tx.tokenId);
      if (!token) fail('unknown-token', `no token ${toHex(tx.tokenId)}`);
      const have = view.tokenBalance(from, tx.tokenId);
      if (have < tx.amount) fail('insufficient-token', `token balance ${have} does not cover ${tx.amount}`);
      view.setTokenBalance(from, tx.tokenId, have - tx.amount);
      for (const out of tx.outputs) {
        const dest = view.tokenBalance(out.to, tx.tokenId);
        const next = dest + out.amount;
        if (next > MAX_U64) fail('amount-overflow', 'token balance does not fit in u64');
        view.setTokenBalance(out.to, tx.tokenId, next);
      }
      const after = view.token(tx.tokenId);
      if (!after || !tokensEqual(token, after)) fail('token-immutable', 'token name, supply and metadata cannot change after launch');
    } else {
      for (const out of txOutputs(tx)) {
        const recipient = view.get(out.to);
        const next = recipient.balance + out.amount;
        if (next > MAX_U64) fail('amount-overflow', 'balance does not fit in u64');
        view.set(out.to, { balance: next, nonce: recipient.nonce });
      }
    }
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

function markGraduated(view: Overlay, tokenId: Bytes, height: number): void {
  const book = view.reward(tokenId);
  if (!book || book.graduatedHeight !== null) return;
  view.setReward({ ...book, graduatedHeight: height });
}

function applyRewardSnapshot(params: Params, view: Overlay, tx: Tx, from: Bytes, height: number): void {
  if (!isTokenRewardSnapshot(tx)) return;
  const oracle = rewardOracleAddress(params);
  if (!oracle) fail('no-oracle', 'this network has no reward oracle');
  if (!equal(from, oracle)) fail('not-oracle', 'only the reward oracle can publish a snapshot');
  const token = view.token(tx.tokenId);
  if (!token) fail('unknown-token', `no token ${toHex(tx.tokenId)}`);
  const book = view.reward(tx.tokenId);
  if (!book) fail('no-reward', 'that token has no holder reward');
  if (!view.pool(tx.tokenId)) fail('not-graduated', 'holder rewards wait until the first pool opens');
  if (book.openHeight !== null) fail('snapshot-exists', 'that token already has a holder snapshot');
  if (tx.supply <= 0n) fail('bad-reward-snapshot', 'snapshot supply must be above zero');
  if (tx.slot <= 0n) fail('bad-reward-snapshot', 'snapshot slot must be above zero');
  for (const row of tx.holders) {
    if (!qualifiesForReward(row.platformBalance, tx.supply)) {
      fail('bad-reward-snapshot', 'every snapshot holder must hold more than 0.05% of Solana LMEOW');
    }
  }
  const built = snapshotHolders(book.remaining, tx.supply, tx.holders);
  view.setReward({
    tokenId: tx.tokenId,
    remaining: book.remaining,
    graduatedHeight: book.graduatedHeight ?? height,
    openHeight: height,
    eligibleTotal: built.eligibleTotal,
    vaultAtOpen: book.remaining,
    holders: built.holders,
  });
}

function applyRewardBind(params: Params, view: Overlay, tx: Tx, from: Bytes): void {
  if (!isTokenRewardBind(tx)) return;
  const message = rewardBindMessage(params, from, tx.solanaOwner);
  if (!verifySolanaClaim(tx.solanaOwner, message, tx.solanaSignature)) fail('bad-solana-signature', 'the Solana holder signature does not verify');
  const previousOwner = view.bindByLmeow(from);
  if (previousOwner && !equal(previousOwner, tx.solanaOwner)) view.setBind(previousOwner, undefined);
  view.setBind(tx.solanaOwner, from);
}

function applyRewardClaim(params: Params, view: Overlay, tx: Tx, from: Bytes): void {
  if (!isTokenRewardClaim(tx)) return;
  const token = view.token(tx.tokenId);
  if (!token) fail('unknown-token', `no token ${toHex(tx.tokenId)}`);
  const book = view.reward(tx.tokenId);
  if (!book) fail('no-reward', 'that token has no holder reward');
  if (book.openHeight === null) fail('rewards-closed', 'holder rewards open when the oracle publishes the Solana snapshot');
  const bound = view.bindOf(tx.solanaOwner);
  if (!bound) fail('not-bound', 'bind this Solana wallet to a LMEOW address before claiming');
  if (!equal(bound, from)) fail('wrong-payout', 'this reward pays the LMEOW address bound to that Solana wallet');
  const message = rewardClaimMessage(params, tx.tokenId, from, tx.amount, tx.solanaOwner);
  if (!verifySolanaClaim(tx.solanaOwner, message, tx.solanaSignature)) fail('bad-solana-signature', 'the Solana holder signature does not verify');
  const holder = book.holders.find((row) => equal(row.address, tx.solanaOwner));
  if (!holder) fail('not-eligible', 'this Solana wallet was not in the holder snapshot');
  if (holder.claimed) fail('already-claimed', 'this Solana wallet already claimed that reward');
  if (holder.amount <= 0n) fail('zero-amount', 'this snapshot share rounds to zero');
  if (tx.amount !== holder.amount) fail('bad-claim-amount', `claim amount must equal ${holder.amount}`);
  if (book.remaining < holder.amount) fail('insufficient-token', 'the reward vault does not cover this claim');
  const have = view.tokenBalance(from, tx.tokenId);
  const next = have + holder.amount;
  if (next > MAX_U64) fail('amount-overflow', 'token balance does not fit in u64');
  view.setTokenBalance(from, tx.tokenId, next);
  holder.claimed = true;
  book.remaining -= holder.amount;
  view.setReward(book);
  const after = view.token(tx.tokenId);
  if (!after || !tokensEqual(token, after)) fail('token-immutable', 'a reward claim cannot change the token');
}

function applyDex(params: Params, tx: Tx, view: Overlay, from: Bytes, height: number): void {
  if (!isDexTx(tx)) return;
  if (!view.token(tx.tokenId)) fail('unknown-token', `no token ${toHex(tx.tokenId)}`);
  if (isPoolLiquidity(tx)) {
    const pool = view.pool(tx.tokenId);
    if (!pool) markGraduated(view, tx.tokenId, height);
    const add = quoteAdd(pool, tx.amount, tx.tokenAmount);
    if (add.lp < tx.minLp) fail('slippage', `LP ${add.lp} is below minLp ${tx.minLp}`);
    const have = view.tokenBalance(from, tx.tokenId);
    const pooled = pool?.token ?? 0n;
    if (have < add.token) fail('insufficient-token', `token balance ${have} does not cover ${add.token}`);
    view.setTokenBalance(from, tx.tokenId, have - add.token);
    creditSender(view, from, tx.amount - add.lmeow);
    view.setPool(tx.tokenId, poolAfterAdd(tx.tokenId, pool, add));
    view.setLpBalance(from, tx.tokenId, view.lpBalance(from, tx.tokenId) + add.lp);
    const nextPool = view.pool(tx.tokenId);
    if (view.tokenBalance(from, tx.tokenId) + (nextPool?.token ?? 0n) !== have + pooled) {
      fail('token-immutable', 'adding liquidity cannot change the token supply');
    }
    return;
  }
  const pool = view.pool(tx.tokenId);
  if (!pool) fail('empty-pool', `no pool for token ${toHex(tx.tokenId)}`);
  if (isSwap(tx)) {
    if (tx.side === 0) {
      const out = quoteSwap(tx.amount, pool.lmeow, pool.token);
      if (out < tx.minOut) fail('slippage', `swap out ${out} is below minOut ${tx.minOut}`);
      const have = view.tokenBalance(from, tx.tokenId);
      view.setTokenBalance(from, tx.tokenId, have + out);
      view.setPool(tx.tokenId, poolAfterSwap(pool, 0, tx.amount, out));
      const nextPool = view.pool(tx.tokenId);
      if (view.tokenBalance(from, tx.tokenId) + (nextPool?.token ?? 0n) !== have + pool.token) {
        fail('token-immutable', 'a swap cannot change the token supply');
      }
      return;
    }
    const have = view.tokenBalance(from, tx.tokenId);
    if (have < tx.amount) fail('insufficient-token', `token balance ${have} does not cover ${tx.amount}`);
    const out = quoteSwap(tx.amount, pool.token, pool.lmeow);
    if (out < tx.minOut) fail('slippage', `swap out ${out} is below minOut ${tx.minOut}`);
    view.setTokenBalance(from, tx.tokenId, have - tx.amount);
    creditSender(view, from, out);
    view.setPool(tx.tokenId, poolAfterSwap(pool, 1, tx.amount, out));
    const nextPool = view.pool(tx.tokenId);
    if (view.tokenBalance(from, tx.tokenId) + (nextPool?.token ?? 0n) !== have + pool.token) {
      fail('token-immutable', 'a swap cannot change the token supply');
    }
    return;
  }
  const haveLp = view.lpBalance(from, tx.tokenId);
  if (haveLp < tx.amount) fail('insufficient-lp', `LP balance ${haveLp} does not cover ${tx.amount}`);
  const out = quoteRemove(pool, tx.amount);
  if (out.lmeow < tx.minLmeow || out.token < tx.minToken) fail('slippage', 'remove amounts are below the minimums');
  const have = view.tokenBalance(from, tx.tokenId);
  view.setLpBalance(from, tx.tokenId, haveLp - tx.amount);
  view.setTokenBalance(from, tx.tokenId, have + out.token);
  creditSender(view, from, out.lmeow);
  view.setPool(tx.tokenId, poolAfterRemove(pool, tx.amount, out));
  const nextPool = view.pool(tx.tokenId);
  if (view.tokenBalance(from, tx.tokenId) + (nextPool?.token ?? 0n) !== have + pool.token) {
    fail('token-immutable', 'removing liquidity cannot change the token supply');
  }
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
    tokenMints: [...view.tokenMints],
    tokenBurns: [...view.tokenBurns],
    rewards: view.rewards,
    binds: view.binds,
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
