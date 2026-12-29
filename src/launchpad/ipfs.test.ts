import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { IMAGE_SIZES, imageSize, parseImageKind, storeImage } from './ipfs.ts';

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}

function png(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const GIF_1X1 = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const JPEG_1X1 = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/aAAgBAQABPxA=', 'base64');
const WEBP_1X1 = Buffer.from('UklGRhoAAABXRUJQVlA4WAoAAAAQAAAAAAAAAAAA', 'base64');

test('reads PNG, JPEG, GIF and WEBP pixel sizes', () => {
  assert.deepEqual(imageSize(png(12, 8)), { width: 12, height: 8 });
  assert.deepEqual(imageSize(GIF_1X1), { width: 1, height: 1 });
  assert.deepEqual(imageSize(JPEG_1X1), { width: 1, height: 1 });
  assert.deepEqual(imageSize(WEBP_1X1), { width: 1, height: 1 });
});

test('stores only the required token image and banner sizes', () => {
  const root = mkdtempSync(join(tmpdir(), 'lmeow-ipfs-'));
  try {
    const image = png(IMAGE_SIZES.image.width, IMAGE_SIZES.image.height);
    const banner = png(IMAGE_SIZES.banner.width, IMAGE_SIZES.banner.height);
    const stored = storeImage(root, image, 'image');
    assert.equal(stored.width, 512);
    assert.equal(stored.height, 512);
    assert.match(stored.uri, /^ipfs:\/\/b/);
    const storedBanner = storeImage(root, banner, 'banner');
    assert.equal(storedBanner.width, 1500);
    assert.equal(storedBanner.height, 500);
    assert.throws(() => storeImage(root, image, 'banner'), /1500×500/);
    assert.throws(() => storeImage(root, banner, 'image'), /512×512/);
    assert.throws(() => storeImage(root, png(64, 64), 'image'), /512×512/);
    assert.equal(parseImageKind('image'), 'image');
    assert.throws(() => parseImageKind(null), /token image or a banner/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
