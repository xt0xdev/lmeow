export type Bytes = Uint8Array;

// An everyday key alone: ML-DSA-65. The master key and the checkpoint keys are of this kind.
export interface KeyPair {
  publicKey: Bytes;
  secretKey: Bytes;
}

// A key that can own coins: the everyday key, the backup key (SLH-DSA-SHAKE-192s)
// and the address the two give together.
export interface WalletKey extends KeyPair {
  backupPublicKey: Bytes;
  backupSecretKey: Bytes;
  address: Bytes;
}

// Type 0: the first transfer from an address. It shows the everyday key and the hash of the backup key.
export interface TransferTx {
  version: 1;
  type: 0;
  nonce: number;
  fromPubKey: Bytes;
  fromBackupHash: Bytes;
  to: Bytes;
  amount: bigint;
  fee: bigint;
  memo: Bytes;
  signature: Bytes;
}

// Type 1: a release from the reserve in the everyday era.
export interface ReserveReleaseTx {
  version: 1;
  type: 1;
  nonce: number;
  fromPubKey: Bytes;
  fromBackupHash: Bytes;
  to: Bytes;
  amount: bigint;
  burnId: Bytes;
  burnTickets: bigint;
  signature: Bytes;
}

// Type 2: a transfer from an address whose public key the chain already stores.
export interface KnownKeyTransferTx {
  version: 1;
  type: 2;
  nonce: number;
  from: Bytes;
  to: Bytes;
  amount: bigint;
  fee: bigint;
  memo: Bytes;
  signature: Bytes;
}

// Type 3: a transfer in the backup era. It shows the hash of the everyday key and the backup key,
// and its signature is a backup signature.
export interface BackupTransferTx {
  version: 1;
  type: 3;
  nonce: number;
  fromKeyHash: Bytes;
  fromBackupPubKey: Bytes;
  to: Bytes;
  amount: bigint;
  fee: bigint;
  memo: Bytes;
  signature: Bytes;
}

// Type 4: a release from the reserve in the backup era.
export interface BackupReleaseTx {
  version: 1;
  type: 4;
  nonce: number;
  fromKeyHash: Bytes;
  fromBackupPubKey: Bytes;
  to: Bytes;
  amount: bigint;
  burnId: Bytes;
  burnTickets: bigint;
  signature: Bytes;
}

// Type 5: launch a token. Everyday era. Shows the everyday key like a type 0.
// The whole supply is minted to the issuer. `to` is the issuer. `amount` is the supply.
export interface TokenCreateTx {
  version: 1;
  type: 5 | 11;
  nonce: number;
  fromPubKey: Bytes;
  fromBackupHash: Bytes;
  to: Bytes;
  amount: bigint;
  fee: bigint;
  ticker: Bytes;
  name: Bytes;
  decimals: number;
  // Empty on a type 5 launch. Type 11 stores this on the token.
  metadata: Bytes;
  signature: Bytes;
}

// Type 6: a token transfer that shows the everyday key, like a type 0.
export interface TokenTransferTx {
  version: 1;
  type: 6;
  nonce: number;
  fromPubKey: Bytes;
  fromBackupHash: Bytes;
  to: Bytes;
  amount: bigint;
  fee: bigint;
  tokenId: Bytes;
  memo: Bytes;
  signature: Bytes;
}

// Type 7: a token transfer from an address whose everyday key the chain already stores.
export interface KnownKeyTokenTransferTx {
  version: 1;
  type: 7;
  nonce: number;
  from: Bytes;
  to: Bytes;
  amount: bigint;
  fee: bigint;
  tokenId: Bytes;
  memo: Bytes;
  signature: Bytes;
}

// Type 8: add liquidity to the LMEOW/token pool. Creates the pool when it is missing.
// `to` is the sender. `amount` is the LMEOW offered. Unused LMEOW and tokens come back.
export interface PoolLiquidityTx {
  version: 1;
  type: 8;
  nonce: number;
  fromPubKey: Bytes;
  fromBackupHash: Bytes;
  to: Bytes;
  amount: bigint;
  fee: bigint;
  tokenId: Bytes;
  tokenAmount: bigint;
  minLp: bigint;
  signature: Bytes;
}

// Type 9: swap against the pool. side 0 spends LMEOW, side 1 spends the token.
export interface SwapTx {
  version: 1;
  type: 9;
  nonce: number;
  fromPubKey: Bytes;
  fromBackupHash: Bytes;
  to: Bytes;
  amount: bigint;
  fee: bigint;
  tokenId: Bytes;
  side: number;
  minOut: bigint;
  signature: Bytes;
}

// Type 10: burn LP and take LMEOW and tokens back.
export interface RemoveLiquidityTx {
  version: 1;
  type: 10;
  nonce: number;
  fromPubKey: Bytes;
  fromBackupHash: Bytes;
  to: Bytes;
  amount: bigint;
  fee: bigint;
  tokenId: Bytes;
  minLmeow: bigint;
  minToken: bigint;
  signature: Bytes;
}

export type Tx =
  | TransferTx
  | ReserveReleaseTx
  | KnownKeyTransferTx
  | BackupTransferTx
  | BackupReleaseTx
  | TokenCreateTx
  | TokenTransferTx
  | KnownKeyTokenTransferTx
  | PoolLiquidityTx
  | SwapTx
  | RemoveLiquidityTx;

export interface Pool {
  tokenId: Bytes;
  lmeow: bigint;
  token: bigint;
  lpSupply: bigint;
}

export interface Token {
  id: Bytes;
  issuer: Bytes;
  ticker: Bytes;
  name: Bytes;
  decimals: number;
  supply: bigint;
  createdHeight: number;
  metadata: Bytes;
}

export interface BlockHeader {
  version: number;
  height: number;
  prevId: Bytes;
  txRoot: Bytes;
  timestamp: number;
  difficulty: bigint;
  miner: Bytes;
  extra: Bytes;
  nonce: bigint;
}

export interface Block {
  header: BlockHeader;
  txs: Tx[];
  // The merged mining proof, exactly the bytes a pool hands in. Present only in a merge mined
  // block. It is not part of the block id.
  auxpow?: Bytes;
}

export interface Account {
  balance: bigint;
  nonce: number;
}

export interface Checkpoint {
  height: number;
  blockId: Bytes;
  keySerial: number;
  signature: Bytes;
}

export interface CheckpointKeyCert {
  serial: number;
  checkpointPubKey: Bytes;
  validFromHeight: number;
  signature: Bytes;
}

// Storage-agnostic view of the ledger before a block is applied.
export interface StateReader {
  getAccount(addressHash: Bytes): Account | undefined;
  hasBurn(burnId: Bytes): boolean;
  // The key registry: the public key stored for an address hash by its first applied type 0 transfer.
  getPubKey(addressHash: Bytes): Bytes | undefined;
  // Token methods are optional so older test doubles keep working. A missing method means no tokens.
  getToken?(tokenId: Bytes): Token | undefined;
  getTokenByTicker?(ticker: Bytes): Token | undefined;
  getTokenBalance?(addressHash: Bytes, tokenId: Bytes): bigint;
  getPool?(tokenId: Bytes): Pool | undefined;
  getLpBalance?(addressHash: Bytes, tokenId: Bytes): bigint;
}

// Everything a block changes. Keys are lowercase hex.
export interface StateDelta {
  accounts: Map<string, Account>;
  burns: string[];
  // Keys this block stored in the registry, address hash hex to public key. Undoing the block deletes exactly these.
  keys: Map<string, Bytes>;
  tokens: Map<string, Token>;
  // `${addressHex}:${tokenIdHex}` to the balance after this block.
  tokenBalances: Map<string, bigint>;
  // Pool after this block. undefined means the pool was emptied and removed.
  pools: Map<string, Pool | undefined>;
  lpBalances: Map<string, bigint>;
  subsidy: bigint;
  fees: bigint;
  released: bigint;
}

// prevHeaders: the most recent headers before the one being checked, oldest first, at most 91.
export interface HeaderContext {
  prevHeaders: BlockHeader[];
  now: number;
}
