import type {
  BackupReleaseTx,
  BackupTransferTx,
  Bytes,
  KnownKeyTokenTransferTx,
  KnownKeyTransferTx,
  LmeowMultiSendTx,
  MultiSendOutput,
  PoolLiquidityTx,
  RemoveLiquidityTx,
  ReserveReleaseTx,
  SwapTx,
  TokenBurnTx,
  TokenCreateTx,
  TokenMintTx,
  TokenMultiSendTx,
  TokenRewardBindTx,
  TokenRewardClaimTx,
  TokenRewardSnapshotTx,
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
import { Reader, Writer, equal, toHex, utf8 } from './bytes.ts';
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
//  12  mintable create       everyday era   type 11 plus a mint authority; supply may start at 0
//  13  token mint            everyday era   mint authority mints to a recipient
//  14  token burn            everyday era   holder burns tokens they hold
//  15  LMEOW multi-send      everyday era   one send pays many addresses
//  16  token multi-send      everyday era   one token send pays many addresses
//  17  reward claim          everyday era   claim a frozen holder reward
//  18  reward snapshot       everyday era   oracle publishes the Solana LMEOW holder split
//  19  reward bind           everyday era   bind a Solana Legendary holder to one LMEOW address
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
const TYPE_TOKEN_CREATE_MINTABLE = 12;
const TYPE_TOKEN_MINT = 13;
const TYPE_TOKEN_BURN = 14;
const TYPE_LMEOW_MULTI_SEND = 15;
const TYPE_TOKEN_MULTI_SEND = 16;
const TYPE_TOKEN_REWARD_CLAIM = 17;
const TYPE_TOKEN_REWARD_SNAPSHOT = 18;
const TYPE_TOKEN_REWARD_BIND = 19;
const TYPE_MAX = TYPE_TOKEN_REWARD_BIND;
const SOLANA_SIG_BYTES = 64;
const REWARD_HOLDER_LIMIT = getParams('main').maxRewardHolders;
const MULTI_SEND_MIN = 2;
const MULTI_SEND_LIMIT = getParams('main').maxMultiSendOutputs;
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
  return tx.type === TYPE_TOKEN_CREATE || tx.type === TYPE_TOKEN_CREATE_META || tx.type === TYPE_TOKEN_CREATE_MINTABLE;
}

export function isMintableCreate(tx: Tx): tx is TokenCreateTx {
  return tx.type === TYPE_TOKEN_CREATE_MINTABLE;
}

export function isTokenTransfer(tx: Tx): tx is TokenTransferTx | KnownKeyTokenTransferTx {
  return tx.type === TYPE_TOKEN_TRANSFER || tx.type === TYPE_KNOWN_KEY_TOKEN_TRANSFER;
}

export function isTokenMint(tx: Tx): tx is TokenMintTx {
  return tx.type === TYPE_TOKEN_MINT;
}

export function isTokenBurn(tx: Tx): tx is TokenBurnTx {
  return tx.type === TYPE_TOKEN_BURN;
}

export function isLmeowMultiSend(tx: Tx): tx is LmeowMultiSendTx {
  return tx.type === TYPE_LMEOW_MULTI_SEND;
}

export function isTokenMultiSend(tx: Tx): tx is TokenMultiSendTx {
  return tx.type === TYPE_TOKEN_MULTI_SEND;
}

export function isMultiSend(tx: Tx): tx is LmeowMultiSendTx | TokenMultiSendTx {
  return isLmeowMultiSend(tx) || isTokenMultiSend(tx);
}

export function isTokenRewardClaim(tx: Tx): tx is TokenRewardClaimTx {
  return tx.type === TYPE_TOKEN_REWARD_CLAIM;
}

export function isTokenRewardSnapshot(tx: Tx): tx is TokenRewardSnapshotTx {
  return tx.type === TYPE_TOKEN_REWARD_SNAPSHOT;
}

export function isTokenRewardBind(tx: Tx): tx is TokenRewardBindTx {
  return tx.type === TYPE_TOKEN_REWARD_BIND;
}

export function isTokenTx(tx: Tx): tx is TokenCreateTx | TokenTransferTx | KnownKeyTokenTransferTx | TokenMintTx | TokenBurnTx | TokenMultiSendTx | TokenRewardClaimTx | TokenRewardSnapshotTx | TokenRewardBindTx {
  return isTokenCreate(tx) || isTokenTransfer(tx) || isTokenMint(tx) || isTokenBurn(tx) || isTokenMultiSend(tx) || isTokenRewardClaim(tx) || isTokenRewardSnapshot(tx) || isTokenRewardBind(tx);
}

export function txOutputs(tx: Tx): MultiSendOutput[] {
  return isMultiSend(tx) ? tx.outputs : [{ to: tx.to, amount: tx.amount }];
}

export function txRecipients(tx: Tx): Bytes[] {
  return txOutputs(tx).map((out) => out.to);
}

export function txPays(tx: Tx, address: Bytes): boolean {
  return txOutputs(tx).some((out) => equal(out.to, address));
}

export function txPaidAmount(tx: Tx, address: Bytes): bigint {
  let paid = 0n;
  for (const out of txOutputs(tx)) if (equal(out.to, address)) paid += out.amount;
  return paid;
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
  return tx.type === TYPE_TRANSFER || isTokenCreate(tx) || tx.type === TYPE_TOKEN_TRANSFER || isDexTx(tx) || isTokenMint(tx) || isTokenBurn(tx) || isMultiSend(tx) || isTokenRewardClaim(tx) || isTokenRewardSnapshot(tx) || isTokenRewardBind(tx);
}

// LMEOW that leaves the sender. Token amounts are not LMEOW.
// A pool deposit offers `amount` LMEOW; unused LMEOW comes back when the block applies.
export function lmeowDebit(tx: Tx): bigint {
  if (isRelease(tx)) return tx.amount;
  if (isTokenTx(tx) || isRemoveLiquidity(tx) || (isSwap(tx) && tx.side === 1)) return tx.fee;
  return tx.amount + tx.fee;
}

// LMEOW that arrives at recipients. Token mints and token transfers move no LMEOW.
// Swap and remove-liquidity credits are known only when the pool is applied.
// For a multi-send this is the total; apply credits each output.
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
  } else if (tx.type === TYPE_TRANSFER || tx.type === TYPE_RESERVE_RELEASE || isTokenCreate(tx) || tx.type === TYPE_TOKEN_TRANSFER || isDexTx(tx) || isTokenMint(tx) || isTokenBurn(tx) || isMultiSend(tx) || isTokenRewardClaim(tx) || isTokenRewardSnapshot(tx) || isTokenRewardBind(tx)) {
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
  if (isMultiSend(tx)) {
    if (!Array.isArray(tx.outputs) || tx.outputs.length < MULTI_SEND_MIN || tx.outputs.length > MULTI_SEND_LIMIT) {
      throw new ConsensusError('bad-tx-field', `multi-send needs ${MULTI_SEND_MIN} to ${MULTI_SEND_LIMIT} outputs`);
    }
    w.u8(tx.outputs.length);
    for (const out of tx.outputs) {
      checkSize('to', out.to, HASH_BYTES);
      w.bytes(out.to).u64(out.amount);
    }
    w.u64(tx.fee);
    if (isTokenMultiSend(tx)) {
      checkSize('tokenId', tx.tokenId, HASH_BYTES);
      w.bytes(tx.tokenId);
    }
    if (withSignature) {
      checkSize('signature', tx.signature, txSignatureBytes(tx.type));
      w.bytes(tx.signature);
    }
    return w.finish();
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
    if (tx.type === TYPE_TOKEN_CREATE_META || tx.type === TYPE_TOKEN_CREATE_MINTABLE) {
      if (!(tx.metadata instanceof Uint8Array)) throw new ConsensusError('bad-tx-field', 'token launch needs metadata bytes');
      if (tx.metadata.length > TOKEN_METADATA_LIMIT) throw new ConsensusError('bad-tx-field', `metadata over ${TOKEN_METADATA_LIMIT} bytes`);
      w.varBytes(tx.metadata);
    }
    if (tx.type === TYPE_TOKEN_CREATE_MINTABLE) {
      checkSize('mintAuthority', tx.mintAuthority ?? new Uint8Array(0), HASH_BYTES);
      w.bytes(tx.mintAuthority!);
    }
  } else if (isTokenMint(tx) || isTokenBurn(tx)) {
    checkSize('tokenId', tx.tokenId, HASH_BYTES);
    const opId = isTokenMint(tx) ? tx.mintId : tx.burnId;
    checkSize(isTokenMint(tx) ? 'mintId' : 'burnId', opId, BURN_ID_BYTES);
    w.bytes(tx.tokenId).bytes(opId).u64(tx.fee);
  } else if (isTokenRewardClaim(tx)) {
    checkSize('tokenId', tx.tokenId, HASH_BYTES);
    checkSize('solanaOwner', tx.solanaOwner, HASH_BYTES);
    checkSize('solanaSignature', tx.solanaSignature, SOLANA_SIG_BYTES);
    w.bytes(tx.tokenId).bytes(tx.solanaOwner).bytes(tx.solanaSignature).u64(tx.fee);
  } else if (isTokenRewardSnapshot(tx)) {
    checkSize('tokenId', tx.tokenId, HASH_BYTES);
    if (!Array.isArray(tx.holders) || tx.holders.length > REWARD_HOLDER_LIMIT) {
      throw new ConsensusError('bad-tx-field', `reward snapshot needs at most ${REWARD_HOLDER_LIMIT} holders`);
    }
    w.bytes(tx.tokenId).u64(tx.slot).u64(tx.supply).u32(tx.holders.length);
    for (const row of tx.holders) {
      checkSize('owner', row.owner, HASH_BYTES);
      w.bytes(row.owner).u64(row.platformBalance);
    }
    w.u64(tx.fee);
  } else if (isTokenRewardBind(tx)) {
    checkSize('solanaOwner', tx.solanaOwner, HASH_BYTES);
    checkSize('solanaSignature', tx.solanaSignature, SOLANA_SIG_BYTES);
    w.bytes(tx.solanaOwner).bytes(tx.solanaSignature).u64(tx.fee);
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
  if (type < TYPE_TRANSFER || type > TYPE_MAX) {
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
  if (type === TYPE_LMEOW_MULTI_SEND || type === TYPE_TOKEN_MULTI_SEND) {
    const fromPubKey = r.bytes(PUBKEY_BYTES);
    const fromBackupHash = r.bytes(HASH_BYTES);
    const count = r.u8();
    if (count < MULTI_SEND_MIN || count > MULTI_SEND_LIMIT) {
      throw new ConsensusError('bad-tx-field', `multi-send needs ${MULTI_SEND_MIN} to ${MULTI_SEND_LIMIT} outputs`);
    }
    const outputs: MultiSendOutput[] = [];
    let amount = 0n;
    for (let i = 0; i < count; i++) {
      const to = r.bytes(HASH_BYTES);
      const outAmount = r.u64();
      outputs.push({ to, amount: outAmount });
      amount += outAmount;
    }
    const fee = r.u64();
    const tokenId = type === TYPE_TOKEN_MULTI_SEND ? r.bytes(HASH_BYTES) : undefined;
    const signature = r.bytes(SIG_BYTES);
    const to = outputs[0].to;
    if (type === TYPE_TOKEN_MULTI_SEND) {
      return { version: 1, type: 16, nonce, fromPubKey, fromBackupHash, to, amount, fee, tokenId: tokenId!, outputs, signature };
    }
    return { version: 1, type: 15, nonce, fromPubKey, fromBackupHash, to, amount, fee, outputs, signature };
  }
  if (type === TYPE_TRANSFER || type === TYPE_RESERVE_RELEASE || type === TYPE_TOKEN_CREATE || type === TYPE_TOKEN_CREATE_META || type === TYPE_TOKEN_CREATE_MINTABLE || type === TYPE_TOKEN_TRANSFER || type === TYPE_POOL_LIQUIDITY || type === TYPE_SWAP || type === TYPE_REMOVE_LIQUIDITY || type === TYPE_TOKEN_MINT || type === TYPE_TOKEN_BURN || type === TYPE_TOKEN_REWARD_CLAIM || type === TYPE_TOKEN_REWARD_SNAPSHOT || type === TYPE_TOKEN_REWARD_BIND) {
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
    if (type === TYPE_TOKEN_CREATE || type === TYPE_TOKEN_CREATE_META || type === TYPE_TOKEN_CREATE_MINTABLE) {
      const fee = r.u64();
      const ticker = r.varBytes(TOKEN_TICKER_LIMIT);
      const name = r.varBytes(TOKEN_NAME_LIMIT);
      const decimals = r.u8();
      const metadata = type === TYPE_TOKEN_CREATE ? new Uint8Array(0) : r.varBytes(TOKEN_METADATA_LIMIT);
      const mintAuthority = type === TYPE_TOKEN_CREATE_MINTABLE ? r.bytes(HASH_BYTES) : new Uint8Array(0);
      const signature = r.bytes(SIG_BYTES);
      return { version: 1, type, nonce, fromPubKey, fromBackupHash, to, amount, fee, ticker, name, decimals, metadata, mintAuthority, signature };
    }
    if (type === TYPE_TOKEN_MINT) {
      const tokenId = r.bytes(HASH_BYTES);
      const mintId = r.bytes(BURN_ID_BYTES);
      const fee = r.u64();
      const signature = r.bytes(SIG_BYTES);
      return { version: 1, type: 13, nonce, fromPubKey, fromBackupHash, to, amount, fee, tokenId, mintId, signature };
    }
    if (type === TYPE_TOKEN_BURN) {
      const tokenId = r.bytes(HASH_BYTES);
      const burnId = r.bytes(BURN_ID_BYTES);
      const fee = r.u64();
      const signature = r.bytes(SIG_BYTES);
      return { version: 1, type: 14, nonce, fromPubKey, fromBackupHash, to, amount, fee, tokenId, burnId, signature };
    }
    if (type === TYPE_TOKEN_REWARD_CLAIM) {
      const tokenId = r.bytes(HASH_BYTES);
      const solanaOwner = r.bytes(HASH_BYTES);
      const solanaSignature = r.bytes(SOLANA_SIG_BYTES);
      const fee = r.u64();
      const signature = r.bytes(SIG_BYTES);
      return { version: 1, type: 17, nonce, fromPubKey, fromBackupHash, to, amount, fee, tokenId, solanaOwner, solanaSignature, signature };
    }
    if (type === TYPE_TOKEN_REWARD_SNAPSHOT) {
      const tokenId = r.bytes(HASH_BYTES);
      const slot = r.u64();
      const supply = r.u64();
      const count = r.u32();
      if (count > REWARD_HOLDER_LIMIT) {
        throw new ConsensusError('bad-tx-field', `reward snapshot needs at most ${REWARD_HOLDER_LIMIT} holders`);
      }
      const holders = [];
      for (let i = 0; i < count; i++) holders.push({ owner: r.bytes(HASH_BYTES), platformBalance: r.u64() });
      const fee = r.u64();
      const signature = r.bytes(SIG_BYTES);
      return { version: 1, type: 18, nonce, fromPubKey, fromBackupHash, to, amount, fee, tokenId, slot, supply, holders, signature };
    }
    if (type === TYPE_TOKEN_REWARD_BIND) {
      const solanaOwner = r.bytes(HASH_BYTES);
      const solanaSignature = r.bytes(SOLANA_SIG_BYTES);
      const fee = r.u64();
      const signature = r.bytes(SIG_BYTES);
      return { version: 1, type: 19, nonce, fromPubKey, fromBackupHash, to, amount, fee, solanaOwner, solanaSignature, signature };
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

export interface MintableTokenCreateFields extends TokenCreateFields {
  mintAuthority?: Bytes;
}

export interface TokenMintFields {
  nonce: number;
  to: Bytes;
  tokenId: Bytes;
  amount: bigint;
  mintId: Bytes;
  fee: bigint;
}

export interface TokenBurnFields {
  nonce: number;
  tokenId: Bytes;
  amount: bigint;
  burnId: Bytes;
  fee: bigint;
}

export interface MultiSendFields {
  nonce: number;
  outputs: MultiSendOutput[];
  fee: bigint;
  tokenId?: Bytes;
}

function multiSendTotals(outputs: MultiSendOutput[]): { to: Bytes; amount: bigint } {
  if (outputs.length < MULTI_SEND_MIN) throw new ConsensusError('bad-tx-field', `multi-send needs at least ${MULTI_SEND_MIN} outputs`);
  let amount = 0n;
  for (const out of outputs) amount += out.amount;
  return { to: outputs[0].to, amount };
}

export function signLmeowMultiSend(params: Params, key: WalletKey, f: MultiSendFields): LmeowMultiSendTx {
  const totals = multiSendTotals(f.outputs);
  const tx: LmeowMultiSendTx = {
    version: 1,
    type: 15,
    nonce: f.nonce,
    fromPubKey: key.publicKey,
    fromBackupHash: backupKeyHash(key.backupPublicKey),
    to: totals.to,
    amount: totals.amount,
    fee: f.fee,
    outputs: f.outputs,
    signature: NO_BYTES,
  };
  tx.signature = sign(txSigningHash(params, tx), key.secretKey);
  return tx;
}

export interface TokenRewardClaimFields {
  nonce: number;
  tokenId: Bytes;
  amount: bigint;
  fee: bigint;
  solanaOwner: Bytes;
  solanaSignature: Bytes;
}

export function signTokenRewardClaim(params: Params, key: WalletKey, f: TokenRewardClaimFields): TokenRewardClaimTx {
  const tx: TokenRewardClaimTx = {
    version: 1,
    type: 17,
    nonce: f.nonce,
    fromPubKey: key.publicKey,
    fromBackupHash: backupKeyHash(key.backupPublicKey),
    to: key.address,
    amount: f.amount,
    fee: f.fee,
    tokenId: f.tokenId,
    solanaOwner: f.solanaOwner,
    solanaSignature: f.solanaSignature,
    signature: new Uint8Array(0),
  };
  tx.signature = sign(txSigningHash(params, tx), key.secretKey);
  return tx;
}

export interface TokenRewardSnapshotFields {
  nonce: number;
  tokenId: Bytes;
  slot: bigint;
  supply: bigint;
  holders: { owner: Bytes; platformBalance: bigint }[];
  fee: bigint;
}

export function signTokenRewardSnapshot(params: Params, key: WalletKey, f: TokenRewardSnapshotFields): TokenRewardSnapshotTx {
  const tx: TokenRewardSnapshotTx = {
    version: 1,
    type: 18,
    nonce: f.nonce,
    fromPubKey: key.publicKey,
    fromBackupHash: backupKeyHash(key.backupPublicKey),
    to: key.address,
    amount: 0n,
    fee: f.fee,
    tokenId: f.tokenId,
    slot: f.slot,
    supply: f.supply,
    holders: f.holders,
    signature: new Uint8Array(0),
  };
  tx.signature = sign(txSigningHash(params, tx), key.secretKey);
  return tx;
}

export interface TokenRewardBindFields {
  nonce: number;
  fee: bigint;
  solanaOwner: Bytes;
  solanaSignature: Bytes;
}

export function signTokenRewardBind(params: Params, key: WalletKey, f: TokenRewardBindFields): TokenRewardBindTx {
  const tx: TokenRewardBindTx = {
    version: 1,
    type: 19,
    nonce: f.nonce,
    fromPubKey: key.publicKey,
    fromBackupHash: backupKeyHash(key.backupPublicKey),
    to: key.address,
    amount: 0n,
    fee: f.fee,
    solanaOwner: f.solanaOwner,
    solanaSignature: f.solanaSignature,
    signature: new Uint8Array(0),
  };
  tx.signature = sign(txSigningHash(params, tx), key.secretKey);
  return tx;
}

export function signTokenMultiSend(params: Params, key: WalletKey, f: MultiSendFields): TokenMultiSendTx {
  if (!f.tokenId) throw new ConsensusError('bad-tx-field', 'token multi-send needs a token id');
  const totals = multiSendTotals(f.outputs);
  const tx: TokenMultiSendTx = {
    version: 1,
    type: 16,
    nonce: f.nonce,
    fromPubKey: key.publicKey,
    fromBackupHash: backupKeyHash(key.backupPublicKey),
    to: totals.to,
    amount: totals.amount,
    fee: f.fee,
    tokenId: f.tokenId,
    outputs: f.outputs,
    signature: NO_BYTES,
  };
  tx.signature = sign(txSigningHash(params, tx), key.secretKey);
  return tx;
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

export function signMintableTokenCreate(params: Params, key: WalletKey, f: MintableTokenCreateFields): TokenCreateTx {
  const metadata = f.metadata ?? NO_BYTES;
  const tx: TokenCreateTx = {
    version: 1,
    type: 12,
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
    mintAuthority: f.mintAuthority ?? key.address,
    signature: NO_BYTES,
  };
  tx.signature = sign(txSigningHash(params, tx), key.secretKey);
  return tx;
}

export function signTokenMint(params: Params, key: WalletKey, f: TokenMintFields): TokenMintTx {
  const tx: TokenMintTx = {
    version: 1,
    type: 13,
    nonce: f.nonce,
    fromPubKey: key.publicKey,
    fromBackupHash: backupKeyHash(key.backupPublicKey),
    to: f.to,
    amount: f.amount,
    fee: f.fee,
    tokenId: f.tokenId,
    mintId: f.mintId,
    signature: NO_BYTES,
  };
  tx.signature = sign(txSigningHash(params, tx), key.secretKey);
  return tx;
}

export function signTokenBurn(params: Params, key: WalletKey, f: TokenBurnFields): TokenBurnTx {
  const tx: TokenBurnTx = {
    version: 1,
    type: 14,
    nonce: f.nonce,
    fromPubKey: key.publicKey,
    fromBackupHash: backupKeyHash(key.backupPublicKey),
    to: key.address,
    amount: f.amount,
    fee: f.fee,
    tokenId: f.tokenId,
    burnId: f.burnId,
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
      ? {
          ticker: toHex(tx.ticker),
          name: toHex(tx.name),
          decimals: tx.decimals,
          ...(tx.type === 11 || tx.type === 12 ? { metadata: toHex(tx.metadata) } : {}),
          ...(tx.type === 12 ? { mintAuthority: toHex(tx.mintAuthority ?? new Uint8Array(0)) } : {}),
        }
      : isTokenMint(tx)
        ? { tokenId: toHex(tx.tokenId), mintId: toHex(tx.mintId) }
        : isTokenBurn(tx)
          ? { tokenId: toHex(tx.tokenId), burnId: toHex(tx.burnId) }
          : isMultiSend(tx)
            ? {
                outputs: tx.outputs.map((out) => ({ to: encodeAddress(params, out.to), amount: out.amount.toString() })),
                ...(isTokenMultiSend(tx) ? { tokenId: toHex(tx.tokenId) } : {}),
              }
            : isTokenRewardClaim(tx)
              ? { tokenId: toHex(tx.tokenId), solanaOwner: toHex(tx.solanaOwner), solanaSignature: toHex(tx.solanaSignature) }
            : isTokenRewardSnapshot(tx)
              ? {
                  tokenId: toHex(tx.tokenId),
                  slot: tx.slot.toString(),
                  supply: tx.supply.toString(),
                  holders: tx.holders.map((row) => ({ owner: toHex(row.owner), platformBalance: row.platformBalance.toString() })),
                }
            : isTokenRewardBind(tx)
              ? { solanaOwner: toHex(tx.solanaOwner), solanaSignature: toHex(tx.solanaSignature) }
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
