// Content-addressed image store for the launchpad. Files are named by CIDv1
// so token metadata can keep a short ipfs:// URI.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export const IMAGE_SIZES = {
  image: { width: 512, height: 512 },
  banner: { width: 1500, height: 500 },
} as const;
export type ImageKind = keyof typeof IMAGE_SIZES;
const CID_RE = /^b[a-z2-7]{50,120}$/;

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

function base32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function cidV1Raw(bytes: Uint8Array): string {
  const digest = createHash('sha256').update(bytes).digest();
  const cid = Buffer.concat([
    Buffer.from([0x01, 0x55, 0x12, 0x20]),
    digest,
  ]);
  return 'b' + base32(cid);
}

export function imageType(bytes: Uint8Array): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  return null;
}

function u16be(bytes: Uint8Array, at: number): number {
  return (bytes[at] << 8) | bytes[at + 1];
}

function u16le(bytes: Uint8Array, at: number): number {
  return bytes[at] | (bytes[at + 1] << 8);
}

function u32be(bytes: Uint8Array, at: number): number {
  return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}

function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  const width = u32be(bytes, 16);
  const height = u32be(bytes, 20);
  if (!width || !height) return null;
  return { width, height };
}

function gifSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 10) return null;
  const width = u16le(bytes, 6);
  const height = u16le(bytes, 8);
  if (!width || !height) return null;
  return { width, height };
}

function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4) return null;
  let i = 2;
  while (i + 3 < bytes.length) {
    if (bytes[i] !== 0xff) {
      i += 1;
      continue;
    }
    while (i < bytes.length && bytes[i] === 0xff) i += 1;
    if (i >= bytes.length) return null;
    const marker = bytes[i];
    i += 1;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (i + 1 >= bytes.length) return null;
    const len = u16be(bytes, i);
    if (len < 2 || i + len > bytes.length) return null;
    const sof = marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3
      || marker === 0xc5 || marker === 0xc6 || marker === 0xc7
      || marker === 0xc9 || marker === 0xca || marker === 0xcb
      || marker === 0xcd || marker === 0xce || marker === 0xcf;
    if (sof) {
      if (len < 7) return null;
      const height = u16be(bytes, i + 3);
      const width = u16be(bytes, i + 5);
      if (!width || !height) return null;
      return { width, height };
    }
    if (marker === 0xda) return null;
    i += len;
  }
  return null;
}

function webpSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 30) return null;
  const fourcc = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  if (fourcc === 'VP8X') {
    const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
    const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
    if (!width || !height) return null;
    return { width, height };
  }
  if (fourcc === 'VP8 ') {
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    const width = u16le(bytes, 26) & 0x3fff;
    const height = u16le(bytes, 28) & 0x3fff;
    if (!width || !height) return null;
    return { width, height };
  }
  if (fourcc === 'VP8L') {
    if (bytes.length < 25 || bytes[20] !== 0x2f) return null;
    const bits = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height };
  }
  return null;
}

export function imageSize(bytes: Uint8Array): { width: number; height: number } | null {
  const type = imageType(bytes);
  if (type === 'image/png') return pngSize(bytes);
  if (type === 'image/jpeg') return jpegSize(bytes);
  if (type === 'image/gif') return gifSize(bytes);
  if (type === 'image/webp') return webpSize(bytes);
  return null;
}

export function parseImageKind(value: string | null): ImageKind {
  if (value === 'image' || value === 'banner') return value;
  throw new Error('choose a token image or a banner');
}

export function sizeError(kind: ImageKind): string {
  const size = IMAGE_SIZES[kind];
  return kind === 'banner'
    ? `banner must be ${size.width}×${size.height} pixels`
    : `token image must be ${size.width}×${size.height} pixels`;
}

export function ipfsDir(repoRoot: string): string {
  const dir = join(repoRoot, 'data', 'ipfs');
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function storeImage(root: string, bytes: Uint8Array, kind: ImageKind): { cid: string; uri: string; type: string; width: number; height: number } {
  if (bytes.length === 0) throw new Error('choose an image file');
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error('image must be 2 MB or smaller');
  const type = imageType(bytes);
  if (!type) throw new Error('use a PNG, JPG, WEBP, or GIF image');
  const size = imageSize(bytes);
  if (!size) throw new Error('could not read the image size');
  const want = IMAGE_SIZES[kind];
  if (size.width !== want.width || size.height !== want.height) throw new Error(sizeError(kind));
  const cid = cidV1Raw(bytes);
  const path = join(ipfsDir(root), cid);
  if (!existsSync(path)) writeFileSync(path, bytes);
  return { cid, uri: 'ipfs://' + cid, type, width: size.width, height: size.height };
}

export function readImage(root: string, cid: string): { body: Buffer; type: string } | null {
  if (!CID_RE.test(cid)) return null;
  const path = join(ipfsDir(root), cid);
  if (!existsSync(path)) return null;
  const body = readFileSync(path);
  const type = imageType(body);
  if (!type) return null;
  return { body, type };
}

export function cidFromUri(uri: string): string | null {
  const text = String(uri || '').trim();
  const match = /^ipfs:\/\/(b[a-z2-7]{50,120})$/i.exec(text);
  return match ? match[1].toLowerCase() : null;
}
