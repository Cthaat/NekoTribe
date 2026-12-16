// 本文件负责私有媒体对象的绑定资格核验与帖子私有附件留存检测。
// 关键不变量：私有媒体严格按 private/{chat|post}/ 作用域隔离，且禁止与私信直链跨场景复用。
// 上游由发帖/改帖（posts.ts）与聊天发消息逻辑在锁定媒体行后调用，SQL 规则源自 media-private-bind.json。

import type oracledb from 'oracledb';
import { normalizeLocalStorageKey } from '~/server/storage/local-path';
import { v2One } from '~/server/utils/v2';
import policy from '../../../specifications/requirements/media-private-bind.json';
import { referencedByDirectMessage } from './direct-media-links';

// 私有媒体允许绑定的目标作用域（聊天或指定帖子）
type PrivateTarget = { scope: 'chat' } | { scope: 'post'; postId: number };

// Called after locking the media row. A separate query sees associations
// committed while this transaction was waiting to acquire the row lock.
/**
 * 判定已锁定的媒体对象能否绑定到指定目标。
 * 非 `private/` 开头的公开媒体直接允许；私有媒体须满足路径前缀与目标作用域一致、
 * 未被私信引用且通过策略 SQL 校验，若依赖表缺失（ORA-00904/00942）则 fail-closed 拒绝绑定。
 */
export async function canBindMedia(
  connection: oracledb.Connection,
  mediaId: number,
  storageKey: unknown,
  target: PrivateTarget | null
): Promise<boolean> {
  if (typeof storageKey !== 'string' || !storageKey) return false;
  // 兼容反斜杠路径分隔并统一按首段判断：非 private/ 命名空间的公开媒体无需私有绑定校验
  if (storageKey.replaceAll('\\', '/').split('/')[0]?.toLowerCase() !== 'private') return true;
  if (!target) return false;

  // 规范化本地存储路径以拦截 ../ 等路径穿越，并强制要求路径前缀匹配目标 scope
  let key: string;
  try { key = normalizeLocalStorageKey(storageKey); }
  catch { return false; }
  if (!key.startsWith(`private/${target.scope}/`)) return false;

  try {
    // 已被私信消息引用的媒体不可再被绑定到其它目标，防止跨会话泄露
    if (await referencedByDirectMessage(connection,mediaId)) return false;
    const row = await v2One(connection, policy[target.scope], {
      media_id: mediaId,
      ...(target.scope === 'post' ? { post_id: target.postId } : {})
    });
    return row !== null;
  } catch (error) {
    // 关联表尚未安装时安全拒绝绑定，避免绕过权限隔离
    if (typeof error === 'object' && error !== null && (
      ('errorNum' in error && (error.errorNum === 904 || error.errorNum === 942)) ||
      ('code' in error && (error.code === 'ORA-00904' || error.code === 'ORA-00942'))
    )) return false;
    throw error;
  }
}

/**
 * 检查指定帖子当前是否仍绑定有私有媒体附件，用于变更帖子可见性等需要限制公开化的场景。
 */
export async function postRetainsPrivateMedia(
  connection: oracledb.Connection,
  postId: number
): Promise<boolean> {
  return (await v2One(connection, policy.retained, { post_id: postId })) !== null;
}
