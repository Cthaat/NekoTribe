import sharp from 'sharp';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { StorageProvider } from './types';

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

async function staticPng(source: string) {
  const file = await open(source, 'r');
  try {
    const header = Buffer.alloc(8);
    let offset = 8;
    for (let i = 0; i < 4096; i++) {
      if ((await file.read(header,0,8,offset)).bytesRead !== 8) return false;
      const chunk = header.toString('ascii',4);
      if (chunk === 'acTL') return false;
      if (chunk === 'IDAT') return true;
      offset += 12 + header.readUInt32BE(0);
    }
    return false;
  } finally { await file.close(); }
}

export async function renderPreviews(source: string, dir: string) {
  const input = sharp(source, {limitInputPixels: 40_000_000, failOn:'warning'});
  const meta = await input.metadata();
  if (!['png','jpeg'].includes(meta.format ?? '') || (meta.pages ?? 1) !== 1 || !meta.width || !meta.height) return null;
  const rotated = (meta.orientation ?? 1) >= 5;
  if (meta.format === 'png' && !await staticPng(source)) return null;
  const width = rotated ? meta.height : meta.width, height = rotated ? meta.width : meta.height;
  const pipeline = (limit: number) => {
    const scale = Math.min(1, limit / Math.max(width, height));
    return input.clone().rotate().flatten({background:'#ffffff'}).toColourspace('srgb')
      .resize(Math.max(1, Math.round(width*scale)), Math.max(1, Math.round(height*scale)), {fit:'fill'});
  };
  const {data,info} = await pipeline(320).removeAlpha().raw().toBuffer({resolveWithObject:true});
  const thumb = join(dir, randomUUID()+'.jpg'), medium = join(dir, randomUUID()+'.jpg');
  await sharp(data,{raw:info}).jpeg().toFile(thumb);
  await pipeline(1280).jpeg().toFile(medium);
  return { thumb, medium, blurhash:thumbnailHash(data,info.width,info.height) };
}

export async function savePreviews(provider: StorageProvider, key: string, preview: NonNullable<Awaited<ReturnType<typeof renderPreviews>>>) {
  const thumb = await provider.saveFromPath({key:key+'.thumb.jpg',sourcePath:preview.thumb,contentType:'image/jpeg'});
  try {
    const medium = await provider.saveFromPath({key:key+'.medium.jpg',sourcePath:preview.medium,contentType:'image/jpeg'});
    return {thumb,medium,blurhash:preview.blurhash};
  } catch (err) {
    await provider.deleteObject(thumb.key).catch(()=>console.warn('owned preview cleanup pending'));
    throw err;
  }
}
