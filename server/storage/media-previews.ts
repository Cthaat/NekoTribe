// 图片预览图集与 BlurHash 生成模块：对单帧公开 PNG/JPEG 生成 320px 缩略图、
// 1280px 中等图（自动按 EXIF 旋转并白底平铺为 sRGB JPEG）及 4x3 DCT BlurHash 占位串。
// 上游由普通上传门面（index.ts）与 S3 分片对象校验模块（multipart-objects.ts）调用。
import sharp from 'sharp';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { StorageHttpError } from './http';

// BlurHash Base83 编码字符表及定长编码辅助函数。
const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~';
function base83(number: number, places: number) {
  let result = '';
  for (let i = places - 1; i >= 0; i--) result += alphabet[Math.floor(number / 83 ** i) % 83];
  return result;
}
// sRGB 字节值（0..255）到线性光强的预计算查找表，用于 DCT 颜色空间转换。
const linear = Array.from({ length: 256 }, (_, i) => {
  const n = i / 255;
  return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
});
// 将线性光强分量还原为 0..255 sRGB 整数（供 DC 直流分量编码）。
function srgb(n: number) {
  return Math.round(255 * (n <= 0.0031308 ? 12.92 * n : 1.055 * n ** (1 / 2.4) - 0.055));
}
// 对 3 通道原始 RGB 像素缓冲计算 4x3 维（sizeFlag = 3 + 2*9 = 21）BlurHash 字符串。
export function thumbnailHash(rgb: Buffer, width: number, height: number) {
  const coefficients: number[][] = [];
  // 计算 4 列 x 3 行二维离散余弦变换（DCT）分量，首个分量为 DC 均值，其余为 AC 高频系数。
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
  // 计算 AC 系数最大绝对值并量化为 0..82 的缩放因子，压缩各通道高频分量至 0..18 区间。
  const max = Math.max(...coefficients.flat().map(Math.abs));
  const q = Math.min(82, Math.max(0, Math.floor(max * 166 - 0.5)));
  const ac = (v: number) => Math.max(0, Math.min(18, Math.floor(9.5 + 9 * Math.sign(v) * Math.sqrt(Math.abs(v) * 166 / (q+1)))));
  return base83(21,1) + base83(q,1) + base83((r! << 16) + (g! << 8) + b!,4) +
    coefficients.map(([x,y,z]) => base83(ac(x!)*361 + ac(y!)*19 + ac(z!),2)).join('');
}

// 预检源文件是否允许生成静态预览：
// 非 PNG 文件直接放行；PNG 文件逐块扫描（上限 4096 块），拒绝含 acTL 动画块（APNG）、
// 越界块或缺失有效 IDAT / 异常 IEND 的畸形文件，避免将动图静态化或触发解码器异常。
async function permitsPreview(source: string) {
  const file = await open(source, 'r');
  try {
    const header = Buffer.alloc(8);
    if ((await file.read(header,0,8,0)).bytesRead !== 8) return false;
    // 魔数不是 PNG 签名（89 50 4E 47 0D 0A 1A 0A）时直接允许进入 sharp 解码阶段。
    if (header.toString('hex') !== '89504e470d0a1a0a') return true;
    const size = (await file.stat()).size;
    let sawData = false;
    let offset = 8;
    for (let i = 0; i < 4096; i++) {
      if ((await file.read(header,0,8,offset)).bytesRead !== 8) return false;
      const chunk = header.toString('ascii',4);
      const length = header.readUInt32BE(0);
      // 每个 PNG 块占用 4 字节长度 + 4 字节类型 + length 字节数据 + 4 字节 CRC（共 12 + length）。
      if (offset + 12 + length > size) return false;
      if (chunk === 'acTL') return false;
      if (chunk === 'IEND') return sawData && length === 0;
      if (chunk === 'IDAT') sawData ||= length > 0;
      offset += 12 + length;
    }
    return false;
  } finally { await file.close(); }
}

// 对外预览渲染入口：将非解码器类的底层读写/编码故障统一转为可重试的 503 存储不可用错误。
export async function renderPreviews(source: string, dir: string) {
  try {
    return await renderImage(source, dir);
  } catch {
    throw new StorageHttpError(503, '媒体存储暂不可用');
  }
}

// Only recognized decoder failures make a preview optional. Encoding, file
// access and output writes must remain retryable infrastructure errors.
// 仅对明确匹配的图片解码失败（格式不支持、超像素上限、文件损坏或截断等）返回 null 以跳过预览；
// 携带系统错误码（errno）的 I/O 异常或未知编码错误继续抛出，保证基础设施故障不被静默吞没。
async function decode<T>(operation: () => Promise<T>): Promise<T | null> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof Error && !('code' in error) &&
      /unsupported image format|pixel limit|corrupt header|premature end|unexpected end|invalid (?:PNG|JPEG)|bad (?:header|Huffman)|IDAT.*(?:error|invalid)|not enough (?:image )?data|libspng read error|VipsJpeg:.*(?:corrupt|truncated)/i.test(error.message)) return null;
    throw error;
  }
}

// 执行实际的图片解码与双尺寸（320px / 1280px）预览文件输出；不符合预览条件时返回 null。
async function renderImage(source: string, dir: string) {
  if (!await permitsPreview(source)) return null;
  // 限制输入总像素不超过 4000 万防像素炸弹，并开启 warning 级严格解码校验。
  const input = sharp(source, {limitInputPixels: 40_000_000, failOn:'warning'});
  const meta = await decode(() => input.metadata());
  if (!meta) return null;
  if (!['png','jpeg'].includes(meta.format ?? '') || (meta.pages ?? 1) !== 1 || !meta.width || !meta.height) return null;
  // EXIF 方向值为 5..8 时包含 90/270 度旋转，需交换逻辑宽高以准确计算等比缩放尺寸。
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
  // 在工作目录写入独立 UUID 命名的 JPEG 预览文件，并复用 320px 原始 RGB 计算 BlurHash。
  const thumb = join(dir, randomUUID()+'.jpg'), medium = join(dir, randomUUID()+'.jpg');
  await sharp(data,{raw:info}).jpeg().toFile(thumb);
  await sharp(large.data,{raw:large.info}).jpeg().toFile(medium);
  return { thumb, medium, blurhash:thumbnailHash(data,info.width,info.height) };
}
