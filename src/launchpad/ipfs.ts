// Content-addressed image store for the launchpad. Files are named by CIDv1
// so token metadata can keep a short ipfs:// URI.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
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

export function ipfsDir(repoRoot: string): string {
  const dir = join(repoRoot, 'data', 'ipfs');
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function storeImage(root: string, bytes: Uint8Array): { cid: string; uri: string; type: string } {
  if (bytes.length === 0) throw new Error('choose an image file');
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error('image must be 2 MB or smaller');
  const type = imageType(bytes);
  if (!type) throw new Error('use a PNG, JPG, WEBP, or GIF image');
  const cid = cidV1Raw(bytes);
  const path = join(ipfsDir(root), cid);
  if (!existsSync(path)) writeFileSync(path, bytes);
  return { cid, uri: 'ipfs://' + cid, type };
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
