/**
 * 内容发布权限审核策略守卫模块。
 * 在发帖、评论等写事务中对用户账号行加锁并核验其当前未被禁言或封禁，
 * 与审核处罚事务争夺同一行锁，避免用户并发穿透刚刚生效的处罚。
 */
import type { Connection } from 'oracledb';
import policy from '../../../specifications/requirements/moderation-publish-policy.json';
import { v2Forbidden, v2Number, v2One } from '~/server/utils/v2';

/**
 * 锁定并校验指定用户的发布权限；行锁持续至调用方外层事务提交或回滚。
 * 若账号不存在或策略 SQL 判定 `ALLOWED !== 1`，立即抛出 403 禁止发布。
 */
/** Hold the same account row that moderation updates until the caller commits or rolls back. */
export async function requirePublishAccess(connection: Connection, userId: number) {
  const binds = {user_id:userId};
  // 先锁定账号行再判定权限，确保与审核禁言/封禁写入串行化。
  if (!await v2One(connection,policy.sql.lock,binds)) v2Forbidden(policy.message);
  const row = await v2One(connection,policy.sql.allowed,binds);
  if (v2Number(row?.ALLOWED) !== 1) v2Forbidden(policy.message);
}
