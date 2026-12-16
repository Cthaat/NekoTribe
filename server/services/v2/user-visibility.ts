// 本文件实现用户社交关系与可见性管理服务：包括拉黑/解除拉黑、静音/解除静音（含过期时间）、
// 关注/取关以及粉丝/关注/互关/拉黑/静音列表的分页查询。
// 关键不变量：成对用户写操作严格按 user_id 升序加行锁防死锁；SQL 定义统一源自 user-visibility-sql.json。

import { getRouterParam, readBody, setResponseHeader } from 'h3';
import type { H3Event } from 'h3';
import type { Connection } from 'oracledb';
import sql from '../../../specifications/requirements/user-visibility-sql.json';
import { v2MapPublicUser } from '~/server/models/v2';
import {
  v2Auth, v2BadRequest, v2Execute, v2Forbidden, v2NotFound, v2Number, v2Ok, v2One, v2Page, v2PageMeta,
  v2Record, v2Rows, v2ServerError, v2String, v2Unprocessable
} from '~/server/utils/v2';
import { v2CreateNotification } from './notifications';

// 匹配带显式时区（Z 或 ±HH:MM）且年份非 0000 的 RFC3339 截止时间
const zonedExpiry = /^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,9})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$/;

/**
 * 解析并校验静音操作的 `expires_at` 参数：空值表示永久静音（返回 `null`），
 * 非空值必须满足带时区 RFC3339 且为真实日历日期，最终统一转为 UTC ISO 字符串。
 */
export function muteExpiry(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !zonedExpiry.test(value)) v2BadRequest('expires_at 参数错误');
  // 校验日期部分不会因非法日历日期（如 2 月 30 日）发生自动进位
  const calendar = new Date(value.slice(0, 10) + 'T00:00:00Z');
  const expiry = new Date(value);
  if (!Number.isFinite(calendar.getTime()) || !Number.isFinite(expiry.getTime()) ||
      calendar.toISOString().slice(0, 10) !== value.slice(0, 10) ||
      expiry.getUTCFullYear() < 1 || expiry.getUTCFullYear() > 9999) v2BadRequest('expires_at 参数错误');
  return expiry.toISOString();
}

// 负向可见性控制类型：拉黑或静音
type Kind = 'blocks' | 'mutes';
// 正向社交关系列表类型：粉丝、关注中、互相关注
type FollowList = 'followers' | 'following' | 'mutual-following';

/** 从路由参数解析并校验目标用户的正安全整数 ID。 */
function relationshipTarget(event: H3Event, param: 'id' | 'target_id'): number {
  const raw = getRouterParam(event, param, { decode: true }) ?? '';
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) v2BadRequest(`${param} 参数错误`);
  return id;
}

/**
 * 按升序依次对 `actor` 与 `target` 两个用户行施加行锁，消除双向并发操作（如互拉黑、互关）引发的数据库死锁。
 * 任一用户行不存在时返回 `false`。
 */
async function lockUserPair(connection: Connection, actor: number, target: number): Promise<boolean> {
  for (const id of new Set([Math.min(actor, target), Math.max(actor, target)])) {
    if (!await v2One(connection, sql.lockUser, { user_id: id })) return false;
  }
  return true;
}

/**
 * 分页查询用户的拉黑、静音列表或指定主页的粉丝/关注/互关列表。
 * 对静音列表额外附带 `expires_at` 过期时间戳；禁止缓存以保护私人关系状态。
 */
export async function v2VisibilityList(event: H3Event, connection: Connection, kind: Kind | FollowList) {
  const { userId } = v2Auth(event);
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const page = v2Page(event);
  // 拉黑与静音列表始终查询当前登录用户本人；粉丝/关注类列表针对路由参数 id 指定的目标用户
  const target = kind === 'blocks' || kind === 'mutes' ? {} : { target_id: relationshipTarget(event, 'id') };
  const rows = await v2Rows(connection, sql[kind], {
    viewer_id: userId, start_row: page.start, end_row: page.end, ...target
  });
  // 过滤总计数占位空行，并映射为标准公开用户资料视图
  const data = rows.filter(row => Number(row.USER_ID) > 0).map(row => ({
    ...v2MapPublicUser(row),
    ...(kind === 'mutes' ? { expires_at: row.EXPIRES_AT ?? null } : {})
  }));
  return v2Ok(data, 'success', v2PageMeta(page.page, page.page_size, Number(rows[0]?.TOTAL ?? 0)));
}

/**
 * 创建或解除拉黑（`blocks`）/静音（`mutes`）关系。
 * 新增拉黑会在同一事务内级联清除双方互相关注记录；新增静音支持传入可选 `expires_at` 截止时间。
 */
export async function v2VisibilityWrite(
  event: H3Event, connection: Connection, kind: Kind, remove: boolean
) {
  const { userId } = v2Auth(event);
  const targetId = relationshipTarget(event, 'target_id');
  const binds = { actor_id: userId, target_id: targetId };
  // 解除拉黑或静音允许幂等直接删除，不依赖目标账号是否仍活跃
  if (remove) {
    await v2Execute(connection, kind === 'blocks' ? sql.unblock : sql.unmute, binds);
    return v2Ok({ target_user_id: targetId, relationship: 'none' });
  }
  if (userId === targetId) v2Unprocessable(kind === 'blocks' ? '不能屏蔽自己' : '不能静音自己');
  let expiresAt: string | null = null;
  if (kind === 'mutes') {
    const rawBody = await readBody(event);
    expiresAt = muteExpiry(rawBody === undefined ? undefined : v2Record(rawBody).expires_at);
  }
  try {
    // 有序锁定双用户并核验目标账号仍处于活跃态，随后写入关系并在拉黑时双向解除关注
    if (!await lockUserPair(connection, userId, targetId)) v2NotFound('用户不存在');
    if (!await v2One(connection, sql.activeTarget, { target_id: targetId })) v2NotFound('用户不存在');
    if (kind === 'blocks') {
      await v2Execute(connection, sql.block, binds, false);
      await v2Execute(connection, sql.cancelFollows, binds, false);
    } else {
      // Oracle TIMESTAMP WITH TIME ZONE 解析兼容将末尾 Z 转为显式 +00:00 偏移
      await v2Execute(connection, sql.mute, {
        ...binds, expires_at: expiresAt?.replace('Z', '+00:00') ?? null
      }, false);
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  }
  return kind === 'blocks'
    ? v2Ok({ target_user_id: targetId, relationship: 'blocking' })
    : v2Ok({ target_user_id: targetId, relationship: 'muted', expires_at: expiresAt });
}

/**
 * 关注或取消关注指定用户，并返回最新的目标粉丝数。
 * 新增关注会校验双方不存在双向拉黑；事务提交后仅在确实新增了一条关注边时尽力发送关注通知。
 */
export async function v2WriteFollow(event: H3Event, connection: Connection, remove: boolean) {
  const actor = v2Auth(event).userId;
  const target = relationshipTarget(event, 'id');
  if (!remove && actor === target) v2Unprocessable('不能关注自己');
  const binds = { actor_id: actor, target_id: target };
  let changed = 0;
  let count = 0;
  try {
    const locked = await lockUserPair(connection, actor, target);
    if (!remove) {
      if (!locked || !await v2One(connection, sql.activeTarget, { target_id: target })) v2NotFound('用户不存在');
      // 任意一方存在拉黑关系均禁止建立关注
      if (v2Number((await v2One(connection, sql.blocked, binds))?.TOTAL) > 0) v2Forbidden('无法关注该用户');
    }
    if (locked) {
      changed = await v2Execute(connection, remove ? sql.unfollow : sql.follow, binds, false);
      if (changed > 1) v2ServerError();
      count = v2Number((await v2One(connection, sql.followCount, { target_id: target }))?.FOLLOWERS_COUNT);
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  }
  // 事务提交后再异步尽力发送关注通知，避免重复关注刷通知或通知故障拖垮主操作
  if (!remove && changed === 1) {
    try {
      const name = await v2One(connection, sql.followActor, { actor_id: actor });
      await v2CreateNotification(connection, {
        userId: target, actorId: actor, type: 'follow',
        title: `${v2String(name?.NAME, '有人')} 关注了你`, message: '你收到了一个新的关注。',
        resourceType: 'user', resourceId: actor, metadata: { target_user_id: actor, event: 'user_follow' }
      });
    } catch {
      console.warn('follow notification unavailable');
    }
  }
  return v2Ok({ target_user_id: target, relationship: remove ? 'none' : 'following', followers_count: count });
}
