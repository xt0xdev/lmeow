import { fail } from './errors.ts';

// Token ids on LMEOW are 32-byte tagged hashes. See docs/TOKENS.md.
export const TOKEN_ID_BYTES = 32;
export const ACCOUNT_ID_BYTES = 32;

export type Asset =
  | { readonly kind: 'lmeow' }
  | { readonly kind: 'token'; readonly id: Uint8Array };

export const LMEOW: Asset = { kind: 'lmeow' };

export function tokenAsset(id: Uint8Array): Asset {
  if (id.length !== TOKEN_ID_BYTES) {
    fail('bad-token-id', `token id must be ${TOKEN_ID_BYTES} bytes`);
  }
  return { kind: 'token', id: Uint8Array.from(id) };
}

export function accountId(id: Uint8Array): Uint8Array {
  if (id.length !== ACCOUNT_ID_BYTES) {
    fail('bad-account', `account id must be ${ACCOUNT_ID_BYTES} bytes`);
  }
  return Uint8Array.from(id);
}

export function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

export function assetKey(asset: Asset): string {
  if (asset.kind === 'lmeow') return 'lmeow';
  if (asset.id.length !== TOKEN_ID_BYTES) {
    fail('bad-token-id', `token id must be ${TOKEN_ID_BYTES} bytes`);
  }
  return `token:${toHex(asset.id)}`;
}

export function assetsEqual(a: Asset, b: Asset): boolean {
  return assetKey(a) === assetKey(b);
}

export function compareAssets(a: Asset, b: Asset): number {
  const left = assetKey(a);
  const right = assetKey(b);
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function orderAssets(a: Asset, b: Asset): readonly [Asset, Asset] {
  const cmp = compareAssets(a, b);
  if (cmp === 0) fail('same-asset', 'a pool needs two different assets');
  return cmp < 0 ? [cloneAsset(a), cloneAsset(b)] : [cloneAsset(b), cloneAsset(a)];
}

export function cloneAsset(asset: Asset): Asset {
  if (asset.kind === 'lmeow') return LMEOW;
  return tokenAsset(asset.id);
}

// A later pool is named by the token id and the quote asset.
export function poolId(tokenId: Uint8Array, quote: Asset = LMEOW): string {
  return `${assetKey(tokenAsset(tokenId))}/${assetKey(quote)}`;
}

export function accountKey(id: Uint8Array): string {
  return toHex(accountId(id));
}
