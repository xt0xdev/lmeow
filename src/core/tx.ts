import type {
  BackupReleaseTx,
  BackupTransferTx,
  Bytes,
  KnownKeyTokenTransferTx,
  KnownKeyTransferTx,
  PoolLiquidityTx,
  RemoveLiquidityTx,
  ReserveReleaseTx,
  SwapTx,
  TokenCreateTx,
  TokenTransferTx,
  TransferTx,
  Tx,
  WalletKey,
} from './types.ts';
import type { Params } from './params.ts';
import {
  BACKUP_PUBKEY_BYTES,
  BACKUP_SIG_BYTES,
  BURN_ID_BYTES,
  HASH_BYTES,
  PUBKEY_BYTES,
  SIG_BYTES,
  backupEraAt,
  getParams,
  minFee,
} from './params.ts';
import { Reader, Writer, toHex, utf8 } from './bytes.ts';
import { sha3, tagged } from './hash.ts';
import { backupSign, backupVerify, sign, verify } from './keys.ts';
import { addressFromHashes, backupKeyHash, encodeAddress, everydayKeyHash } from './address.ts';
import { ConsensusError } from './errors.ts';
import { genesisId } from './genesis.ts';

// The transaction types. Types 0 to 4 are launch day. Types 5 to 7 are the token draft.
//   0  first transfer        everyday era   shows the everyday key and the backup key's hash
//   1  release               everyday era   from the reserve, same two fields
//   2  known key transfer    everyday era   the chain already stores the sender's everyday key
//   3  backup transfer       backup era     shows the everyday key's hash and the backup key
//   4  backup release        backup era     from the reserve, same two fields
//   5  token create          everyday era   launches a token and mints the supply to the issuer
//   6  token transfer        everyday era   shows the everyday key
//   7  known key token send  everyday era   the chain already stores the sender's everyday key
//   8  pool liquidity        everyday era   create or add to the LMEOW/token pool
//   9  swap                  everyday era   trade LMEOW for the token, or the token for LMEOW
//  10  remove liquidity      everyday era   burn LP and take both sides back
//  11  token create          everyday era   same as type 5, plus an on-chain metadata field
const TX_VERSION = 1;
const TYPE_TRANSFER = 0;
const TYPE_RESERVE_RELEASE = 1;
const TYPE_KNOWN_KEY_TRANSFER = 2;
const TYPE_BACKUP_TRANSFER = 3;
const TYPE_BACKUP_RELEASE = 4;
const TYPE_TOKEN_CREATE = 5;
const TYPE_TOKEN_TRANSFER = 6;
const TYPE_KNOWN_KEY_TOKEN_TRANSFER = 7;
const TYPE_POOL_LIQUIDITY = 8;
const TYPE_SWAP = 9;
const TYPE_REMOVE_LIQUIDITY = 10;
const TYPE_TOKEN_CREATE_META = 11;
const TOKEN_TICKER_LIMIT = getParams('main').maxTokenTickerBytes;
const TOKEN_NAME_LIMIT = getParams('main').maxTokenNameBytes;
const TOKEN_METADATA_LIMIT = getParams('main').maxTokenMetadataBytes;
// parseTx takes no params, and every network shares this limit.
const MEMO_LIMIT = getParams('main').maxMemoBytes;

function checkSize(name: string, b: Bytes, size: number): void {
  if (!(b instanceof Uint8Array) || b.length !== size) {
    throw new ConsensusError('bad-tx-field', `${name} must be ${size} bytes`);
  }
}

// A release moves coins out of the reserve. Everything else is a transfer.
export function isRelease(tx: Tx): tx is ReserveReleaseTx | BackupReleaseTx {
  return tx.type === TYPE_RESERVE_RELEASE || tx.type === TYPE_BACKUP_RELEASE;
}

// True for the two types that are signed with the backup key.
export function isBackupTx(tx: Tx): tx is BackupTransferTx | BackupReleaseTx {
  return tx.type === TYPE_BACKUP_TRANSFER || tx.type === TYPE_BACKUP_RELEASE;
}

export function isTokenCreate(tx: Tx): tx is TokenCreateTx {
  return tx.type === TYPE_TOKEN_CREATE || tx.type === TYPE_TOKEN_CREATE_META;
}

export function isTokenTransfer(tx: Tx): tx is TokenTransferTx | KnownKeyTokenTransferTx {
  return tx.type === TYPE_TOKEN_TRANSFER || tx.type === TYPE_KNOWN_KEY_TOKEN_TRANSFER;
}

export function isTokenTx(tx: Tx): tx is TokenCreateTx | TokenTransferTx | KnownKeyTokenTransferTx {
  return isTokenCreate(tx) || isTokenTransfer(tx);
}

export function isPoolLiquidity(tx: Tx): tx is PoolLiquidityTx {
  return tx.type === TYPE_POOL_LIQUIDITY;
}

export function isSwap(tx: Tx): tx is SwapTx {
  return tx.type === TYPE_SWAP;
}

export function isRemoveLiquidity(tx: Tx): tx is RemoveLiquidityTx {
  return tx.type === TYPE_REMOVE_LIQUIDITY;
}

export function isDexTx(tx: Tx): tx is PoolLiquidityTx | SwapTx | RemoveLiquidityTx {
  return isPoolLiquidity(tx) || isSwap(tx) || isRemoveLiquidity(tx);
}

// Types that carry no public key and need the stored everyday key.
export function needsStoredKey(tx: Tx): boolean {
  return tx.type === TYPE_KNOWN_KEY_TRANSFER || tx.type === TYPE_KNOWN_KEY_TOKEN_TRANSFER;
}

// Types that can store the sender's everyday key the first time they apply.
export function storesEverydayKey(tx: Tx): boolean {
  return tx.type === TYPE_TRANSFER || isTokenCreate(tx) || tx.type === TYPE_TOKEN_TRANSFER || isDexTx(tx);
}

// LMEOW that leaves the sender. Token amounts are not LMEOW.
// A pool deposit offers `amount` LMEOW; unused LMEOW comes back when the block applies.
export function lmeowDebit(tx: Tx): bigint {
  if (isRelease(tx)) return tx.amount;
  if (isTokenTx(tx) || isRemoveLiquidity(tx) || (isSwap(tx) && tx.side === 1)) return tx.fee;
  return tx.amount + tx.fee;
}

// LMEOW that arrives at tx.to. Token mints and token transfers move no LMEOW to `to`.
// Swap and remove-liquidity credits are known only when the pool is applied.
export function lmeowCredit(tx: Tx): bigint {
  return isTokenTx(tx) || isDexTx(tx) ? 0n : tx.amount;
}

// The exact length of the signature a transaction of this type carries.
export function txSignatureBytes(type: number): number {
  return type === TYPE_BACKUP_TRANSFER || type === TYPE_BACKUP_RELEASE ? BACKUP_SIG_BYTES : SIG_BYTES;
}

export function serializeTx(tx: Tx, withSignature = true): Bytes {
  if (tx.version !== TX_VERSION) throw new ConsensusError('bad-tx-version', `unknown tx version ${tx.version}`);
  const w = new Writer().u8(tx.version).u8(tx.type).u64(tx.nonce);
  if (tx.type === TYPE_KNOWN_KEY_TRANSFER || tx.type === TYPE_KNOWN_KEY_TOKEN_TRANSFER) {
    checkSize('from', tx.from, HASH_BYTES);
    w.bytes(tx.from);
  } else if (tx.type === TYPE_TRANSFER || tx.type === TYPE_RESERVE_RELEASE || isTokenCreate(tx) || tx.type === TYPE_TOKEN_TRANSFER || isDexTx(tx)) {
    checkSize('fromPubKey', tx.fromPubKey, PUBKEY_BYTES);
    checkSize('fromBackupHash', tx.fromBackupHash, HASH_BYTES);
    w.bytes(tx.fromPubKey).bytes(tx.fromBackupHash);
  } else if (tx.type === TYPE_BACKUP_TRANSFER || tx.type === TYPE_BACKUP_RELEASE) {
    checkSize('fromKeyHash', tx.fromKeyHash, HASH_BYTES);
    checkSize('fromBackupPubKey', tx.fromBackupPubKey, BACKUP_PUBKEY_BYTES);
    w.bytes(tx.fromKeyHash).bytes(tx.fromBackupPubKey);
  } else {
    throw new ConsensusError('bad-tx-type', `unknown tx type ${(tx as { type: unknown }).type}`);
  }
  checkSize('to', tx.to, HASH_BYTES);
  w.bytes(tx.to).u64(tx.amount);
  if (tx.type === TYPE_RESERVE_RELEASE || tx.type === TYPE_BACKUP_RELEASE) {
    checkSize('burnId', tx.burnId, BURN_ID_BYTES);
    w.bytes(tx.burnId).u64(tx.burnTickets);
  } else if (isTokenCreate(tx)) {
    if (!(tx.ticker instanceof Uint8Array) || !(tx.name instanceof Uint8Array)) {
      throw new ConsensusError('bad-tx-field', 'token launch needs ticker and name bytes');
    }
    if (tx.ticker.length > TOKEN_TICKER_LIMIT) throw new ConsensusError('bad-tx-field', `ticker over ${TOKEN_TICKER_LIMIT} bytes`);
    if (tx.name.length > TOKEN_NAME_LIMIT) throw new ConsensusError('bad-tx-field', `name over ${TOKEN_NAME_LIMIT} bytes`);
    w.u64(tx.fee).varBytes(tx.ticker).varBytes(tx.name).u8(tx.decimals);
    if (tx.type === TYPE_TOKEN_CREATE_META) {
      if (!(tx.metadata instanceof Uint8Array)) throw new ConsensusError('bad-tx-field', 'token launch needs metadata bytes');
      if (tx.metadata.length > TOKEN_METADATA_LIMIT) throw new ConsensusError('bad-tx-field', `metadata over ${TOKEN_METADATA_LIMIT} bytes`);
      w.varBytes(tx.metadata);
    }
  } else if (tx.type === TYPE_TOKEN_TRANSFER || tx.type === TYPE_KNOWN_KEY_TOKEN_TRANSFER) {
    checkSize('tokenId', tx.tokenId, HASH_BYTES);
    if (tx.memo.length > MEMO_LIMIT) throw new ConsensusError('bad-tx-field', `memo over ${MEMO_LIMIT} bytes`);
    w.bytes(tx.tokenId).u64(tx.fee).varBytes(tx.memo);
  } else if (tx.type === TYPE_POOL_LIQUIDITY) {
    checkSize('tokenId', tx.tokenId, HASH_BYTES);
    w.bytes(tx.tokenId).u64(tx.tokenAmount).u64(tx.minLp).u64(tx.fee);
  } else if (tx.type === TYPE_SWAP) {
    checkSize('tokenId', tx.tokenId, HASH_BYTES);
    w.bytes(tx.tokenId).u8(tx.side).u64(tx.minOut).u64(tx.fee);
  } else if (tx.type === TYPE_REMOVE_LIQUIDITY) {
    checkSize('tokenId', tx.tokenId, HASH_BYTES);
    w.bytes(tx.tokenId).u64(tx.minLmeow).u64(tx.minToken).u64(tx.fee);
  } else {
    if (tx.memo.length > MEMO_LIMIT) throw new ConsensusError('bad-tx-field', `memo over ${MEMO_LIMIT} bytes`);
    w.u64(tx.fee).varBytes(tx.memo);
  }
  if (withSignature) {
    checkSize('signature', tx.signature, txSignatureBytes(tx.type));
    w.bytes(tx.signature);
  }
  return w.finish();
}

export function readTx(r: Reader): Tx {
  const version = r.u8();
  if (version !== TX_VERSION) throw new ConsensusError('bad-tx-version', `unknown tx version ${version}`);
  const type = r.u8();
  if (type < TYPE_TRANSFER || type > TYPE_TOKEN_CREATE_META) {
    throw new ConsensusError('bad-tx-type', `unknown tx type ${type}`);
  }
  const nonce = r.u64n();
  if (type === TYPE_KNOWN_KEY_TRANSFER) {
    const from = r.bytes(HASH_BYTES);
    const to = r.bytes(HASH_BYTES);
    const amount = r.u64();
    const fee = r.u64();
    const memo = r.varBytes(MEMO_LIMIT);
    const signature = r.bytes(SIG_BYTES);
    return { version: 1, type: 2, nonce, from, to, amount, fee, memo, signature };
  }
  if (type === TYPE_KNOWN_KEY_TOKEN_TRANSFER) {
    const from = r.bytes(HASH_BYTES);
    const to = r.bytes(HASH_BYTES);
    const amount = r.u64();
    const tokenId = r.bytes(HASH_BYTES);
    const fee = r.u64();
    const memo = r.varBytes(MEMO_LIMIT);
    const signature = r.bytes(SIG_BYTES);
    return { version: 1, type: 7, nonce, from, to, amount, fee, tokenId, memo, signature };
  }
  if (type === TYPE_TRANSFER || type === TYPE_RESERVE_RELEASE || type === TYPE_TOKEN_CREATE || type === TYPE_TOKEN_CREATE_META || type === TYPE_TOKEN_TRANSFER || type === TYPE_POOL_LIQUIDITY || type === TYPE_SWAP || type === TYPE_REMOVE_LIQUIDITY) {
    const fromPubKey = r.bytes(PUBKEY_BYTES);
    const fromBackupHash = r.bytes(HASH_BYTES);
    const to = r.bytes(HASH_BYTES);
    const amount = r.u64();
    if (type === TYPE_TRANSFER) {
      const fee = r.u64();
      const memo = r.varBytes(MEMO_LIMIT);
      const signature = r.bytes(SIG_BYTES);
      return { version: 1, type: 0, nonce, fromPubKey, fromBackupHash, to, amount, fee, memo, signature };
    }
    if (type === TYPE_TOKEN_CREATE || type === TYPE_TOKEN_CREATE_META) {
      const fee = r.u64();
      const ticker = r.varBytes(TOKEN_TICKER_LIMIT);
      const name = r.varBytes(TOKEN_NAME_LIMIT);
      const decimals = r.u8();
      const metadata = type === TYPE_TOKEN_CREATE_META ? r.varBytes(TOKEN_METADATA_LIMIT) : new Uint8Array(0);
      const signature = r.bytes(SIG_BYTES);
      return { version: 1, type, nonce, fromPubKey, fromBackupHash, to, amount, fee, ticker, name, decimals, metadata, signature };
    }
    if (type === TYPE_TOKEN_TRANSFER) {
      const tokenId = r.bytes(HASH_BYTES);
      const fee = r.u64();
      const memo = r.varBytes(MEMO_LIMIT);
      const signature = r.bytes(SIG_BYTES);
      return { version: 1, type: 6, nonce, fromPubKey, fromBackupHash, to, amount, fee, tokenId, memo, signature };
    }
    if (type === TYPE_POOL_LIQUIDITY) {
      const tokenId = r.bytes(HASH_BYTES);
      const tokenAmount = r.u64();
      const minLp = r.u64();
      const fee = r.u64();
      const signature = r.bytes(SIG_BYTES);
      return { version: 1, type: 8, nonce, fromPubKey, fromBackupHash, to, amount, fee, tokenId, tokenAmount, minLp, signature };
    }
    if (type === TYPE_SWAP) {
      const tokenId = r.bytes(HASH_BYTES);
      const side = r.u8();
      const minOut = r.u64();
      const fee = r.u64();
      const signature = r.bytes(SIG_BYTES);
      return { version: 1, type: 9, nonce, fromPubKey, fromBackupHash, to, amount, fee, tokenId, side, minOut, signature };
    }
    if (type === TYPE_REMOVE_LIQUIDITY) {
      const tokenId = r.bytes(HASH_BYTES);
      const minLmeow = r.u64();
      const minToken = r.u64();
      const fee = r.u64();
      const signature = r.bytes(SIG_BYTES);
      return { version: 1, type: 10, nonce, fromPubKey, fromBackupHash, to, amount, fee, tokenId, minLmeow, minToken, signature };
    }
    const burnId = r.bytes(BURN_ID_BYTES);
    const burnTickets = r.u64();
    const signature = r.bytes(SIG_BYTES);
    return { version: 1, type: 1, nonce, fromPubKey, fromBackupHash, to, amount, burnId, burnTickets, signature };
  }
  const fromKeyHash = r.bytes(HASH_BYTES);
  const fromBackupPubKey = r.bytes(BACKUP_PUBKEY_BYTES);
  const to = r.bytes(HASH_BYTES);
  const amount = r.u64();
  if (type === TYPE_BACKUP_TRANSFER) {
    const fee = r.u64();
    const memo = r.varBytes(MEMO_LIMIT);
    const signature = r.bytes(BACKUP_SIG_BYTES);
    return { version: 1, type: 3, nonce, fromKeyHash, fromBackupPubKey, to, amount, fee, memo, signature };
  }
  const burnId = r.bytes(BURN_ID_BYTES);
  const burnTickets = r.u64();
  const signature = r.bytes(BACKUP_SIG_BYTES);
  return { version: 1, type: 4, nonce, fromKeyHash, fromBackupPubKey, to, amount, burnId, burnTickets, signature };
}

export function parseTx(bytes: Bytes): Tx {
  const r = new Reader(bytes);
  const tx = readTx(r);
  r.assertDone();
  return tx;
}

export function txId(tx: Tx): Bytes {
  return sha3(serializeTx(tx));
}

export function txSize(tx: Tx): number {
  return serializeTx(tx).length;
}

// The signature length is fixed per type, so this works on an unsigned transaction too.
export function minFeeForTx(params: Params, tx: Tx): bigint {
  const base = minFee(params, serializeTx(tx, false).length + txSignatureBytes(tx.type));
  return isTokenCreate(tx) ? base + params.tokenCreateFee : base;
}

// The address a transaction spends from. Types 0, 1, 3 and 4 carry the two
// halves of the address, so they can only spend from the address their own
// keys hash to.
export function txSender(tx: Tx): Bytes {
  if (tx.type === TYPE_KNOWN_KEY_TRANSFER || tx.type === TYPE_KNOWN_KEY_TOKEN_TRANSFER) return tx.from;
  if (tx.type === TYPE_BACKUP_TRANSFER || tx.type === TYPE_BACKUP_RELEASE) {
    return addressFromHashes(tx.fromKeyHash, backupKeyHash(tx.fromBackupPubKey));
  }
  return addressFromHashes(everydayKeyHash(tx.fromPubKey), tx.fromBackupHash);
}

// What a signature covers: the network's name, the id of its first block and
// every byte of the transaction except the signature.
export function txSigningHash(params: Params, tx: Tx): Bytes {
  return tagged('LMEOW-TX-v1', utf8(params.magic), genesisId(params), serializeTx(tx, false));
}

export interface TransferFields {
  nonce: number;
  to: Bytes;
  amount: bigint;
  fee: bigint;
  memo?: Bytes;
}

export interface ReleaseFields {
  nonce: number;
  to: Bytes;
  amount: bigint;
  burnId: Bytes;
  burnTickets: bigint;
}

export interface TokenCreateFields {
  nonce: number;
  ticker: Bytes;
  name: Bytes;
  decimals: number;
  supply: bigint;
  fee: bigint;
  metadata?: Bytes;
}

export interface TokenTransferFields {
  nonce: number;
  to: Bytes;
  tokenId: Bytes;
  amount: bigint;
  fee: bigint;
  memo?: Bytes;
}

const NO_BYTES = new Uint8Array(0);

export function signTransfer(params: Params, key: WalletKey, f: TransferFields): TransferTx {
  const tx: TransferTx = {
    version: 1,
    type: 0,
    nonce: f.nonce,
    fromPubKey: key.publicKey,
    fromBackupHash: backupKeyHash(key.backupPublicKey),
    to: f.to,
    amount: f.amount,
    fee: f.fee,
    memo: f.memo ?? NO_BYTES,
    signature: NO_BYTES,
  };
  tx.signature = sign(txSigningHash(params, tx), key.secretKey);
  return tx;
}

export function signReserveRelease(params: Params, key: WalletKey, f: ReleaseFields): ReserveReleaseTx {
  const tx: ReserveReleaseTx = {
    version: 1,
    type: 1,
    nonce: f.nonce,
    fromPubKey: key.publicKey,
    fromBackupHash: backupKeyHash(key.backupPublicKey),
    to: f.to,
    amount: f.amount,
    burnId: f.burnId,
    burnTickets: f.burnTickets,
    signature: NO_BYTES,
  };
  tx.signature = sign(txSigningHash(params, tx), key.secretKey);
  return tx;
}

export function signKnownKeyTransfer(params: Params, key: WalletKey, f: TransferFields): KnownKeyTransferTx {
  const tx: KnownKeyTransferTx = {
    version: 1,
    type: 2,
    nonce: f.nonce,
    from: key.address,
    to: f.to,
    amount: f.amount,
    fee: f.fee,
    memo: f.memo ?? NO_BYTES,
    signature: NO_BYTES,
  };
  tx.signature = sign(txSigningHash(params, tx), key.secretKey);
  return tx;
}

// Backup signatures take a few seconds to make.
export function signBackupTransfer(params: Params, key: WalletKey, f: TransferFields): BackupTransferTx {
  const tx: BackupTransferTx = {
    version: 1,
    type: 3,
    nonce: f.nonce,
    fromKeyHash: everydayKeyHash(key.publicKey),
    fromBackupPubKey: key.backupPublicKey,
    to: f.to,
    amount: f.amount,
    fee: f.fee,
    memo: f.memo ?? NO_BYTES,
    signature: NO_BYTES,
  };
  tx.signature = backupSign(txSigningHash(params, tx), key.backupSecretKey);
  return tx;
}

export function signBackupRelease(params: Params, key: WalletKey, f: ReleaseFields): BackupReleaseTx {
  const tx: BackupReleaseTx = {
    version: 1,
    type: 4,
    nonce: f.nonce,
    fromKeyHash: everydayKeyHash(key.publicKey),
    fromBackupPubKey: key.backupPublicKey,
    to: f.to,
    amount: f.amount,
    burnId: f.burnId,
    burnTickets: f.burnTickets,
    signature: NO_BYTES,
  };
  tx.signature = backupSign(txSigningHash(params, tx), key.backupSecretKey);
  return tx;
}

// A transfer of the right type for a block at `height`: type 3 in the backup
// era, otherwise type 2 when the chain already stores the sender's everyday
// key, otherwise type 0.
export function signTokenCreate(params: Params, key: WalletKey, f: TokenCreateFields): TokenCreateTx {
  const metadata = f.metadata ?? NO_BYTES;
  const tx: TokenCreateTx = {
    version: 1,
    type: f.metadata !== undefined ? 11 : 5,
    nonce: f.nonce,
    fromPubKey: key.publicKey,
    fromBackupHash: backupKeyHash(key.backupPublicKey),
    to: key.address,
    amount: f.supply,
    fee: f.fee,
    ticker: f.ticker,
    name: f.name,
    decimals: f.decimals,
    metadata,
    signature: NO_BYTES,
  };
  tx.signature = sign(txSigningHash(params, tx), key.secretKey);
  return tx;
}

export function signTokenTransfer(params: Params, key: WalletKey, f: TokenTransferFields): TokenTransferTx {
  const tx: TokenTransferTx = {
    version: 1,
    type: 6,
    nonce: f.nonce,
    fromPubKey: key.publicKey,
    fromBackupHash: backupKeyHash(key.backupPublicKey),
    to: f.to,
    amount: f.amount,
    fee: f.fee,
    tokenId: f.tokenId,
    memo: f.memo ?? NO_BYTES,
    signature: NO_BYTES,
  };
  tx.signature = sign(txSigningHash(params, tx), key.secretKey);
  return tx;
}

export function signKnownKeyTokenTransfer(params: Params, key: WalletKey, f: TokenTransferFields): KnownKeyTokenTransferTx {
  const tx: KnownKeyTokenTransferTx = {
    version: 1,
    type: 7,
    nonce: f.nonce,
    from: key.address,
    to: f.to,
    amount: f.amount,
    fee: f.fee,
    tokenId: f.tokenId,
    memo: f.memo ?? NO_BYTES,
    signature: NO_BYTES,
  };
  tx.signature = sign(txSigningHash(params, tx), key.secretKey);
  return tx;
}

export function signTokenPayment(
  params: Params,
  key: WalletKey,
  at: { keyKnown: boolean },
  f: TokenTransferFields,
): TokenTransferTx | KnownKeyTokenTransferTx {
  return at.keyKnown ? signKnownKeyTokenTransfer(params, key, f) : signTokenTransfer(params, key, f);
}

export interface PoolLiquidityFields {
  nonce: number;
  tokenId: Bytes;
  lmeowAmount: bigint;
  tokenAmount: bigint;
  minLp: bigint;
  fee: bigint;
}

export interface SwapFields {
  nonce: number;
  tokenId: Bytes;
  side: number;
  amount: bigint;
  minOut: bigint;
  fee: bigint;
}

export interface RemoveLiquidityFields {
  nonce: number;
  tokenId: Bytes;
  lpAmount: bigint;
  minLmeow: bigint;
  minToken: bigint;
  fee: bigint;
}

export function signPoolLiquidity(params: Params, key: WalletKey, f: PoolLiquidityFields): PoolLiquidityTx {
  const tx: PoolLiquidityTx = {
    version: 1,
    type: 8,
    nonce: f.nonce,
    fromPubKey: key.publicKey,
    fromBackupHash: backupKeyHash(key.backupPublicKey),
    to: key.address,
    amount: f.lmeowAmount,
    fee: f.fee,
    tokenId: f.tokenId,
    tokenAmount: f.tokenAmount,
    minLp: f.minLp,
    signature: NO_BYTES,
  };
  tx.signature = sign(txSigningHash(params, tx), key.secretKey);
  return tx;
}

export function signSwap(params: Params, key: WalletKey, f: SwapFields): SwapTx {
  const tx: SwapTx = {
    version: 1,
    type: 9,
    nonce: f.nonce,
    fromPubKey: key.publicKey,
    fromBackupHash: backupKeyHash(key.backupPublicKey),
    to: key.address,
    amount: f.amount,
    fee: f.fee,
    tokenId: f.tokenId,
    side: f.side,
    minOut: f.minOut,
    signature: NO_BYTES,
  };
  tx.signature = sign(txSigningHash(params, tx), key.secretKey);
  return tx;
}

export function signRemoveLiquidity(params: Params, key: WalletKey, f: RemoveLiquidityFields): RemoveLiquidityTx {
  const tx: RemoveLiquidityTx = {
    version: 1,
    type: 10,
    nonce: f.nonce,
    fromPubKey: key.publicKey,
    fromBackupHash: backupKeyHash(key.backupPublicKey),
    to: key.address,
    amount: f.lpAmount,
    fee: f.fee,
    tokenId: f.tokenId,
    minLmeow: f.minLmeow,
    minToken: f.minToken,
    signature: NO_BYTES,
  };
  tx.signature = sign(txSigningHash(params, tx), key.secretKey);
  return tx;
}

export function signPayment(
  params: Params,
  key: WalletKey,
  at: { height: number; keyKnown: boolean },
  f: TransferFields,
): TransferTx | KnownKeyTransferTx | BackupTransferTx {
  if (backupEraAt(params, at.height)) return signBackupTransfer(params, key, f);
  return at.keyKnown ? signKnownKeyTransfer(params, key, f) : signTransfer(params, key, f);
}

// A release of the right type for a block at `height`: type 4 in the backup era, otherwise type 1.
export function signRelease(params: Params, key: WalletKey, height: number, f: ReleaseFields): ReserveReleaseTx | BackupReleaseTx {
  return backupEraAt(params, height) ? signBackupRelease(params, key, f) : signReserveRelease(params, key, f);
}

// Type 2 carries no public key: pass the key the chain stores for tx.from.
// The other types carry their own key and ignore storedPubKey. This checks
// the signature only. Whether the type is allowed at a height is checkTxEra's job.
export function verifyTxSignature(params: Params, tx: Tx, storedPubKey?: Bytes): boolean {
  let hash: Bytes;
  try {
    hash = txSigningHash(params, tx);
  } catch {
    return false;
  }
  if (tx.type === TYPE_BACKUP_TRANSFER || tx.type === TYPE_BACKUP_RELEASE) {
    return backupVerify(tx.signature, hash, tx.fromBackupPubKey);
  }
  if (tx.type === TYPE_KNOWN_KEY_TRANSFER || tx.type === TYPE_KNOWN_KEY_TOKEN_TRANSFER) {
    if (!storedPubKey) return false;
    return verify(tx.signature, hash, storedPubKey);
  }
  return verify(tx.signature, hash, tx.fromPubKey);
}

export function txFee(tx: Tx): bigint {
  return isRelease(tx) ? 0n : tx.fee;
}

export function txToJson(params: Params, tx: Tx): Record<string, unknown> {
  const common = {
    id: toHex(txId(tx)),
    version: tx.version,
    type: tx.type,
    nonce: tx.nonce,
    from: encodeAddress(params, txSender(tx)),
    to: encodeAddress(params, tx.to),
    amount: tx.amount.toString(),
    fee: txFee(tx).toString(),
  };
  const keys =
    tx.type === TYPE_KNOWN_KEY_TRANSFER || tx.type === TYPE_KNOWN_KEY_TOKEN_TRANSFER
      ? {}
      : tx.type === TYPE_BACKUP_TRANSFER || tx.type === TYPE_BACKUP_RELEASE
        ? { fromKeyHash: toHex(tx.fromKeyHash), fromBackupPubKey: toHex(tx.fromBackupPubKey) }
        : { fromPubKey: toHex(tx.fromPubKey), fromBackupHash: toHex(tx.fromBackupHash) };
  const body = isRelease(tx)
    ? { burnId: toHex(tx.burnId), burnTickets: tx.burnTickets.toString() }
    : isTokenCreate(tx)
      ? { ticker: toHex(tx.ticker), name: toHex(tx.name), decimals: tx.decimals, ...(tx.type === 11 ? { metadata: toHex(tx.metadata) } : {}) }
      : isTokenTransfer(tx)
        ? { tokenId: toHex(tx.tokenId), memo: toHex(tx.memo) }
        : tx.type === TYPE_POOL_LIQUIDITY
          ? { tokenId: toHex(tx.tokenId), tokenAmount: tx.tokenAmount.toString(), minLp: tx.minLp.toString() }
          : tx.type === TYPE_SWAP
            ? { tokenId: toHex(tx.tokenId), side: tx.side, minOut: tx.minOut.toString() }
            : tx.type === TYPE_REMOVE_LIQUIDITY
              ? { tokenId: toHex(tx.tokenId), minLmeow: tx.minLmeow.toString(), minToken: tx.minToken.toString() }
              : { memo: toHex(tx.memo) };
  return { ...common, ...keys, ...body, signature: toHex(tx.signature) };
}
