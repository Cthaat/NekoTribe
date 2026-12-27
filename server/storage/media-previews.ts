import sharp from 'sharp';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { StorageHttpError } from './http';

const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~';
function base83(number: number, places: number) {
  let result = '';
  for (let i = places - 1; i >= 0; i--) result += alphabet[Math.floor(number / 83 ** i) % 83];
  return result;
}
const linear = Array.from({ length: 256 }, (_, i) => {
  const n = i / 255;
  return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
});
function srgb(n: number) {
  return Math.round(255 * (n <= 0.0031308 ? 12.92 * n : 1.055 * n ** (1 / 2.4) - 0.055));
}
export function thumbnailHash(rgb: Buffer, width: number, height: number) {
  const coefficients: number[][] = [];
  for (let j = 0; j < 3; j++) {
    for (let i = 0; i < 4; i++) {
      const sum = [0, 0, 0];
      const scale = (i || j ? 2 : 1) / (width * height);
      const horizontal = Array.from({ length: width }, (_, x) => Math.cos(Math.PI * i * x / width));
      for (let y = 0; y < height; y++) {
        const row = scale * Math.cos(Math.PI * j * y / height);
        for (let x = 0; x < width; x++) {
          const weight = row * horizontal[x]!;
          for (let c = 0; c < 3; c++) sum[c] = sum[c]! + weight * linear[rgb[3 * (y * width + x) + c]!]!;
        }
      }
      coefficients.push(sum);
    }
  }
  const [r,g,b] = coefficients.shift()!.map(srgb);
  const max = Math.max(...coefficients.flat().map(Math.abs));
  const q = Math.min(82, Math.max(0, Math.floor(max * 166 - 0.5)));
  const ac = (v: number) => Math.max(0, Math.min(18, Math.floor(9.5 + 9 * Math.sign(v) * Math.sqrt(Math.abs(v) * 166 / (q+1)))));
  return base83(21,1) + base83(q,1) + base83((r! << 16) + (g! << 8) + b!,4) +
    coefficients.map(([x,y,z]) => base83(ac(x!)*361 + ac(y!)*19 + ac(z!),2)).join('');
}

async function permitsPreview(source: string) {
  const file = await open(source, 'r');
  try {
    const header = Buffer.alloc(8);
    if ((await file.read(header,0,8,0)).bytesRead !== 8) return false;
    if (header.toString('hex') !== '89504e470d0a1a0a') return true;
    const size = (await file.stat()).size;
    let sawData = false;
    let offset = 8;
    for (let i = 0; i < 4096; i++) {
      if ((await file.read(header,0,8,offset)).bytesRead !== 8) return false;
      const chunk = header.toString('ascii',4);
      const length = header.readUInt32BE(0);
      if (offset + 12 + length > size) return false;
      if (chunk === 'acTL') return false;
      if (chunk === 'IEND') return sawData && length === 0;
      if (chunk === 'IDAT') sawData ||= length > 0;
      offset += 12 + length;
    }
    return false;
  } finally { await file.close(); }
}

export async function renderPreviews(source: string, dir: string) {
  try {
    return await renderImage(source, dir);
  } catch {
    throw new StorageHttpError(503, '媒体存储暂不可用');
  }
}

// Only recognized decoder failures make a preview optional. Encoding, file
// access and output writes must remain retryable infrastructure errors.
async function decode<T>(operation: () => Promise<T>): Promise<T | null> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof Error && !('code' in error) &&
      /unsupported image format|pixel limit|corrupt header|premature end|unexpected end|invalid (?:PNG|JPEG)|bad (?:header|Huffman)|IDAT.*(?:error|invalid)|not enough (?:image )?data|libspng read error|vipspng:.*libpng read error|VipsJpeg:.*(?:corrupt|truncated)/i.test(error.message)) return null;
    throw error;
  }
}

async function renderImage(source: string, dir: string) {
  if (!await permitsPreview(source)) return null;
  const input = sharp(source, {limitInputPixels: 40_000_000, failOn:'warning'});
  const meta = await decode(() => input.metadata());
  if (!meta) return null;
  if (!['png','jpeg'].includes(meta.format ?? '') || (meta.pages ?? 1) !== 1 || !meta.width || !meta.height) return null;
  const rotated = (meta.orientation ?? 1) >= 5;
  const width = rotated ? meta.height : meta.width, height = rotated ? meta.width : meta.height;
  const pipeline = (limit: number) => {
    const scale = Math.min(1, limit / Math.max(width, height));
    return input.clone().rotate().flatten({background:'#ffffff'}).toColourspace('srgb')
      .resize(Math.max(1, Math.round(width*scale)), Math.max(1, Math.round(height*scale)), {fit:'fill'});
  };
  const raw = (limit: number) => decode(() => pipeline(limit).removeAlpha().raw().toBuffer({resolveWithObject:true}));
  const small = await raw(320);
  if (!small) return null;
  const large = await raw(1280);
  if (!large) return null;
  const {data,info} = small;
  const thumb = join(dir, randomUUID()+'.jpg'), medium = join(dir, randomUUID()+'.jpg');
  await sharp(data,{raw:info}).jpeg().toFile(thumb);
  await sharp(large.data,{raw:large.info}).jpeg().toFile(medium);
  return { thumb, medium, blurhash:thumbnailHash(data,info.width,info.height) };
}
