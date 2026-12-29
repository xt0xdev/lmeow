import type { Bytes, Token } from './types.ts';
import type { Params } from './params.ts';
import { HASH_BYTES } from './params.ts';
import { Writer } from './bytes.ts';
import { tagged } from './hash.ts';
import { ConsensusError } from './errors.ts';

const TICKER_OK = /^[A-Z0-9]+$/;

function fail(code: string, message: string): never {
  throw new ConsensusError(code, message);
}

export function tokenBalanceKey(addressHex: string, tokenIdHex: string): string {
  return `${addressHex}:${tokenIdHex}`;
}

// The id of a token is fixed by the issuer, the issuer's nonce and the ticker.
// A later DEX names a pool by this id and the quote asset.
export function tokenIdOf(issuer: Bytes, nonce: number, ticker: Bytes): Bytes {
  if (issuer.length !== HASH_BYTES) fail('bad-token', `issuer must be ${HASH_BYTES} bytes`);
  return tagged('LMEOW-TOKEN-v1', issuer, new Writer().u64(nonce).finish(), ticker);
}

export function checkTicker(params: Params, ticker: Bytes): void {
  if (ticker.length < 2 || ticker.length > params.maxTokenTickerBytes) {
    fail('bad-ticker', `ticker must be 2 to ${params.maxTokenTickerBytes} bytes`);
  }
  let text = '';
  for (const b of ticker) {
    if (b < 0x20 || b > 0x7e) fail('bad-ticker', 'ticker must be printable ASCII');
    text += String.fromCharCode(b);
  }
  if (!TICKER_OK.test(text)) fail('bad-ticker', 'ticker must be A-Z or 0-9');
}

export function checkTokenName(params: Params, name: Bytes): void {
  if (name.length < 1 || name.length > params.maxTokenNameBytes) {
    fail('bad-token-name', `name must be 1 to ${params.maxTokenNameBytes} bytes`);
  }
  for (const b of name) {
    if (b < 0x20 || b === 0x7f) fail('bad-token-name', 'name must not contain control bytes');
  }
}

export function checkDecimals(params: Params, decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > params.maxTokenDecimals) {
    fail('bad-decimals', `decimals must be a whole number from 0 to ${params.maxTokenDecimals}`);
  }
}

export function checkMetadata(params: Params, metadata: Bytes): void {
  if (!(metadata instanceof Uint8Array) || metadata.length > params.maxTokenMetadataBytes) {
    fail('bad-token-metadata', `metadata must be 0 to ${params.maxTokenMetadataBytes} bytes`);
  }
  if (metadata.length === 0) return;
  let text = '';
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(metadata);
  } catch {
    fail('bad-token-metadata', 'metadata must be UTF-8 text');
  }
  for (const b of metadata) {
    if (b < 0x20 || b === 0x7f) fail('bad-token-metadata', 'metadata must not contain control bytes');
  }
  if (text.trim() === '') fail('bad-token-metadata', 'metadata must not be blank');
}

export function tokensEqual(a: Token, b: Token): boolean {
  return tokenIdentityEqual(a, b) && a.supply === b.supply;
}

// True when every field except supply matches. Mint and burn may change supply only.
export function tokenIdentityEqual(a: Token, b: Token): boolean {
  return a.decimals === b.decimals
    && a.createdHeight === b.createdHeight
    && Boolean(a.mintable) === Boolean(b.mintable)
    && Buffer.from(a.id).equals(Buffer.from(b.id))
    && Buffer.from(a.issuer).equals(Buffer.from(b.issuer))
    && Buffer.from(a.ticker).equals(Buffer.from(b.ticker))
    && Buffer.from(a.name).equals(Buffer.from(b.name))
    && Buffer.from(a.metadata ?? []).equals(Buffer.from(b.metadata ?? []))
    && Buffer.from(a.mintAuthority ?? []).equals(Buffer.from(b.mintAuthority ?? []));
}

export function tokenFromCreate(
  issuer: Bytes,
  nonce: number,
  ticker: Bytes,
  name: Bytes,
  decimals: number,
  supply: bigint,
  height: number,
  metadata: Bytes = new Uint8Array(0),
  mintable = false,
  mintAuthority: Bytes = new Uint8Array(0),
): Token {
  return {
    id: tokenIdOf(issuer, nonce, ticker),
    issuer,
    ticker,
    name,
    decimals,
    supply,
    createdHeight: height,
    metadata,
    mintable,
    mintAuthority: mintable ? mintAuthority : new Uint8Array(0),
  };
}
