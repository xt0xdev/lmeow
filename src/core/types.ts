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
// Type 12 is the same launch for a mintable token. It also names the mint authority.
export interface TokenCreateTx {
  version: 1;
  type: 5 | 11 | 12;
  nonce: number;
  fromPubKey: Bytes;
  fromBackupHash: Bytes;
  to: Bytes;
  amount: bigint;
  fee: bigint;
  ticker: Bytes;
  name: Bytes;
  decimals: number;
  // Empty on a type 5 launch. Type 11 and type 12 store this on the token.
  metadata: Bytes;
  // Empty unless this is a type 12 mintable launch.
  mintAuthority?: Bytes;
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

// Type 13: mint a mintable token. Signed by the mint authority. `to` is the recipient.
// `amount` is the minted token amount. `mintId` is 64 bytes and cannot be reused.
export interface TokenMintTx {
  version: 1;
  type: 13;
  nonce: number;
  fromPubKey: Bytes;
  fromBackupHash: Bytes;
  to: Bytes;
  amount: bigint;
  fee: bigint;
  tokenId: Bytes;
  mintId: Bytes;
  signature: Bytes;
}

// Type 14: burn a mintable token the sender holds. `to` is the sender.
// `amount` is the burned token amount. `burnId` is 64 bytes and cannot be reused.
export interface TokenBurnTx {
  version: 1;
  type: 14;
  nonce: number;
  fromPubKey: Bytes;
  fromBackupHash: Bytes;
  to: Bytes;
  amount: bigint;
  fee: bigint;
  tokenId: Bytes;
  burnId: Bytes;
  signature: Bytes;
}

export interface MultiSendOutput {
  to: Bytes;
  amount: bigint;
}

// Type 15: one LMEOW send to many addresses. `to` is the first recipient.
// `amount` is the sum of the outputs.
export interface LmeowMultiSendTx {
  version: 1;
  type: 15;
  nonce: number;
  fromPubKey: Bytes;
  fromBackupHash: Bytes;
  to: Bytes;
  amount: bigint;
  fee: bigint;
  outputs: MultiSendOutput[];
  signature: Bytes;
}

// Type 16: one token send to many addresses. `to` is the first recipient.
// `amount` is the sum of the outputs.
export interface TokenMultiSendTx {
  version: 1;
  type: 16;
  nonce: number;
  fromPubKey: Bytes;
  fromBackupHash: Bytes;
  to: Bytes;
  amount: bigint;
  fee: bigint;
  tokenId: Bytes;
  outputs: MultiSendOutput[];
  signature: Bytes;
}

// Type 17: claim a frozen holder reward. `to` is the sender. `amount` must equal the entitlement.
export interface TokenRewardClaimTx {
  version: 1;
  type: 17;
  nonce: number;
  fromPubKey: Bytes;
  fromBackupHash: Bytes;
  to: Bytes;
  amount: bigint;
  fee: bigint;
  tokenId: Bytes;
  // Solana LMEOW holder that the oracle snapshot named.
  solanaOwner: Bytes;
  solanaSignature: Bytes;
  signature: Bytes;
}

export interface RewardSnapshotHolder {
  owner: Bytes;
  platformBalance: bigint;
}

export interface TokenRewardSnapshotTx {
  version: 1;
  type: 18;
  nonce: number;
  fromPubKey: Bytes;
  fromBackupHash: Bytes;
  to: Bytes;
  amount: bigint;
  fee: bigint;
  tokenId: Bytes;
  slot: bigint;
  supply: bigint;
  holders: RewardSnapshotHolder[];
  signature: Bytes;
}

// Type 19: bind a Solana Legendary holder to one LMEOW address. `to` is the sender.
export interface TokenRewardBindTx {
  version: 1;
  type: 19;
  nonce: number;
  fromPubKey: Bytes;
  fromBackupHash: Bytes;
  to: Bytes;
  amount: bigint;
  fee: bigint;
  solanaOwner: Bytes;
  solanaSignature: Bytes;
  signature: Bytes;
}

export interface RewardBind {
  solanaOwner: Bytes;
  lmeow: Bytes;
}

export interface RewardHolder {
  // 32-byte Solana owner from the oracle snapshot.
  address: Bytes;
  platformBalance: bigint;
  amount: bigint;
  claimed: boolean;
}

export interface RewardBook {
  tokenId: Bytes;
  remaining: bigint;
  graduatedHeight: number | null;
  openHeight: number | null;
  eligibleTotal: bigint;
  vaultAtOpen: bigint;
  holders: RewardHolder[];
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
  | RemoveLiquidityTx
  | TokenMintTx
  | TokenBurnTx
  | LmeowMultiSendTx
  | TokenMultiSendTx
  | TokenRewardClaimTx
  | TokenRewardSnapshotTx
  | TokenRewardBindTx;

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
  // False for an ordinary launch. True when the token was launched as type 12.
  mintable: boolean;
  // The address that may mint. Empty when the token is not mintable.
  mintAuthority: Bytes;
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
  // Mint and burn ids of mintable tokens. Separate from LMEOW reserve burn ids.
  hasTokenMint?(mintId: Bytes): boolean;
  hasTokenBurn?(burnId: Bytes): boolean;
  getReward?(tokenId: Bytes): RewardBook | undefined;
  getBind?(solanaOwner: Bytes): Bytes | undefined;
  getBindByLmeow?(lmeow: Bytes): Bytes | undefined;
  listAccounts?(): { address: Bytes; balance: bigint }[];
  listPools?(): Pool[];
}

// Everything a block changes. Keys are lowercase hex.
export interface StateDelta {
  accounts: Map<string, Account>;
  burns: string[];
  // Keys this block stored in the registry, address hash hex to public key. Undoing the block deletes exactly these.
  keys: Map<string, Bytes>;
  tokens: Map<string, Token>;
  tokenMints: string[];
  tokenBurns: string[];
  rewards: Map<string, RewardBook>;
  // Solana owner hex to the bound LMEOW address after this block. undefined means the bind was removed.
  binds: Map<string, Bytes | undefined>;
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
