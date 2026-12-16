/**
 * 视觉 AI 图片二进制加载、魔数签名验真与审核配图装配服务：
 * 按存储作用域从对象存储有界读取图片字节流，校验文件大小与 JPEG/PNG/WebP 魔数后编码为 Base64，
 * 并为审核场景在总字节预算内批量筛选可推理配图。
 */
import type { Connection } from 'oracledb';
import policy from '../../../specifications/requirements/ai-vision.json';
import { getStorageProvider } from '~/server/storage';
import { StorageHttpError } from '../../storage/http';
import { v2Rows } from '~/server/utils/v2';
import { imageReference, mediaFromRow, type ImageReference, type VisionMedia } from './vision-image-record';

/** 提交给多模态模型的 Base64 图片载荷。 */
export type VisionImage = { mime_type: string; data: string };

/** 校验原始字节头部魔数是否与声明的 MIME（JPEG/PNG/WebP）一致，防止伪造图片类型。 */
export function hasImageSignature(bytes: Buffer, mime: string): boolean {
  if (mime === 'image/jpeg') return bytes.length >= 3 && bytes.subarray(0,3).equals(Buffer.from([255,216,255]));
  if (mime === 'image/png') return bytes.length >= 8 && bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  return mime === 'image/webp' && bytes.length >= 12 &&
    bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WEBP';
}

/**
 * 从对象存储流式读取指定 `VisionMedia` 并转换为 `VisionImage`。
 * 严格约束实际字节数与数据库登记的 `media.size` 完全相等且通过魔数校验；
 * 存储返回 404 时视作不可用返回 null，其余存储异常向上透传，同时响应 `AbortSignal` 立即销毁流。
 */
export async function readImage(media: VisionMedia, signal: AbortSignal): Promise<VisionImage | null> {
  signal.throwIfAborted();
  try {
    const storage = getStorageProvider();
    // 依据媒体作用域路由到私有或公开读取接口，防止越权访问私有桶对象。
    const result = media.scope === 'post' ? await storage.readPrivateObject(media.key,{}) : await storage.readObject(media.key,{});
    const {stream} = result;
    const stop = () => stream.destroy();
    const chunks: Buffer[] = [];
    let size = 0;
    signal.addEventListener('abort', stop, {once:true});
    try {
      signal.throwIfAborted();
      if (result.statusCode !== 200) return null;
      for await (const chunk of stream) {
        if (!Buffer.isBuffer(chunk)) return null;
        size += chunk.length;
        // 流式字节超出登记大小立即中止，防止存储对象被篡改扩容耗尽内存。
        if (size > media.size) return null;
        chunks.push(chunk);
      }
      if (size !== media.size) return null;
      const bytes = Buffer.concat(chunks, size);
      if (!hasImageSignature(bytes, media.mime)) return null;
      return {mime_type:media.mime,data:bytes.toString('base64')};
    } finally {
      signal.removeEventListener('abort', stop);
      stream.destroy();
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof StorageHttpError && error.statusCode === 404) return null;
    throw error;
  }
}

/** 查询审核目标帖子或群组帖下可供多模态审核读取的公开图片元数据列表。 */
export async function readModerationImageMedia(connection: Connection, actorId: number, kind: 'post' | 'group_post', postId: number): Promise<VisionMedia[]> {
  const query = kind === 'group_post' ? policy.sql.moderation_group_images : policy.sql.moderation_images;
  const rows = await v2Rows(connection, query, {viewer_id:actorId,post_id:postId});
  return rows.map(mediaFromRow).filter((row): row is VisionMedia => row?.scope === 'public');
}

/**
 * 在 `policy.max_total_image_bytes` 总体积配额内依次加载审核图片并生成对应版本引用。
 * 单张图片读取失败（非主动中止）将被跳过，以尽量保留其余有效配图证据。
 */
export async function prepareModerationImages(media: VisionMedia[], signal: AbortSignal) {
  const images: VisionImage[] = [];
  const refs: ImageReference[] = [];
  let bytes = 0;
  for (const item of media) {
    if (bytes + item.size > policy.max_total_image_bytes) continue;
    const image = await readImage(item, signal).catch(() => {
      // 保留主动取消信号的传播，仅吞并单张图片自身的存储读故障。
      signal.throwIfAborted();
      return null;
    });
    if (image) {
      images.push(image);
      refs.push(imageReference(item));
      bytes += item.size;
    }
  }
  return {images,refs};
}
