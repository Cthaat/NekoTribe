/**
 * 视觉 AI 图片记录元数据校验与版本摘要服务：
 * 校验数据库媒体行的路径规范性与公开/私有作用域隔离，生成不可变版本哈希，
 * 并在审核建议等写前阶段二次核验目标图片仍有效且未被篡改。
 */
import { createHash } from 'node:crypto';
import type { Connection } from 'oracledb';
import policy from '../../../specifications/requirements/ai-vision.json';
import { normalizeLocalStorageKey } from '../../storage/local-path';
import { v2One } from '~/server/utils/v2';

/** 视觉图片不可变版本引用（媒体 ID + 元数据 SHA-256 摘要）。 */
export type ImageReference = { media_id: number; version: string };
/** 经数据库校验后的标准视觉媒体描述。 */
export type VisionMedia = { id: number; key: string; scope: 'public' | 'post'; mime: string; size: number };
/** 校验正安全整数标识（媒体 ID 或文件字节数）。 */
const validId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/**
 * 校验客户端或持久化层传入的图片引用列表：
 * 要求条数处于 `[1, policy.max_images]`、严格包含 `media_id` 与 64 位哈希 `version` 两字段且无重复 ID。
 */
export function validImageReferences(value: unknown): value is ImageReference[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > policy.max_images) return false;
  const ids = new Set<number>();
  for (const ref of value) {
    if (!ref || typeof ref !== 'object' || Object.keys(ref).length !== 2 || !validId(ref.media_id) ||
        typeof ref.version !== 'string' || !/^[0-9a-f]{64}$/.test(ref.version) || ids.has(ref.media_id)) return false;
    ids.add(ref.media_id);
  }
  return true;
}

/**
 * 将数据库查询行解析为 `VisionMedia`，严格执行 MIME 白名单、单图大小上限、
 * 路径规范化（防目录穿越）以及存储前缀与 `ACCESS_SCOPE` 的强隔离校验。
 */
export function mediaFromRow(row: Record<string, unknown>): VisionMedia | null {
  const {MEDIA_ID:id, STORAGE_KEY:key, ACCESS_SCOPE:scope, MIME_TYPE:mime, FILE_SIZE:size} = row;
  if (!validId(id) || typeof key !== 'string' || (scope !== 'public' && scope !== 'post') ||
      typeof mime !== 'string' || !policy.mime_types.includes(mime) ||
      !validId(size) || size > policy.max_image_bytes) return null;
  try {
    // 确保存储键本身已处于规范形态，防止编码/斜杠变体绕过前缀校验。
    if (normalizeLocalStorageKey(key) !== key) return null;
  } catch { return null; }
  // `post` 作用域必须位于 `private/post/` 下，`public` 作用域禁止指向任何 `private/` 路径。
  if (scope === 'post' ? !key.startsWith('private/post/') : key.toLowerCase().startsWith('private/')) return null;
  return {id,key,scope,mime,size};
}

/** 基于 `(id, key, mime, size)` 计算图片版本 SHA-256，用于检测推理前后的元数据漂移。 */
export function imageReference(media: VisionMedia): ImageReference {
  return {media_id:media.id,version:createHash('sha256')
    .update([media.id,media.key,media.mime,media.size].join('\n')).digest('hex')};
}

/**
 * 复核审核对象（普通帖或群组帖）引用的所有图片是否仍为当前审核员可见的公开媒体且版本一致。
 * 任一图片失效、权限变更或版本漂移即返回 `false`。
 */
export async function moderationImagesCurrent(connection: Connection, actorId: number, kind: 'post' | 'group_post', postId: number, refs: ImageReference[]) {
  const query = kind === 'group_post' ? policy.sql.moderation_group_image : policy.sql.moderation_image;
  for (const ref of refs) {
    const row = await v2One(connection, query, {viewer_id:actorId,post_id:postId,media_id:ref.media_id});
    const media = row && mediaFromRow(row);
    if (media?.scope !== 'public' || media.id !== ref.media_id || imageReference(media).version !== ref.version) return false;
  }
  return true;
}
