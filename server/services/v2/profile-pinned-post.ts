// 本文件实现个人主页置顶帖（Profile Pinned Post）的读取、设置与取消接口服务。
// 核心流程：统一校验登录态与 feature schema，读取时按查看者权限过滤并补全帖子详情；写入时在事务内校验账号与帖子资格后原子更新。
// SQL 语句与约束定义源自 specifications/requirements/profile-pinned-post.json。

import { setResponseHeader, type H3Event } from 'h3';
import type { Connection } from 'oracledb';
import policy from '../../../specifications/requirements/profile-pinned-post.json';
import { requireFeatureSchema } from '~/server/database/readiness';
import { v2GetPostById } from '~/server/models/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { v2Auth, v2BadRequest, v2Body, v2Execute, v2NotFound, v2Number, v2Ok, v2One, v2ServerError } from '~/server/utils/v2';

// 置顶帖操作类型：读取、设置置顶、取消置顶
type PinAction = 'read' | 'set' | 'clear';
// 不同操作对应的返回载荷形态
type PinResponse = { post: V2Post | null } | { post_id: number } | null;
const { sql } = policy;

/**
 * 在单一数据库事务内更新当前用户的置顶帖配置。
 * `postId` 为 `null` 时移除置顶；否则先核验目标帖子符合置顶条件（归属本人、未删除、类型合法等）再落库。
 */
async function writePin(connection: Connection, userId: number, postId: number | null) {
  const owner = { user_id: userId };
  try {
    // 先锁定/核验账号有效性，避免已注销或异常账号写入孤立记录
    if (!await v2One(connection, sql.owner, owner)) v2NotFound('账号不存在');
    if (postId === null) {
      await v2Execute(connection, sql.remove, owner, false);
    } else {
      const target = {...owner,post_id:postId};
      if (!await v2One(connection, sql.eligible, target)) v2NotFound('帖子不存在');
      if (await v2Execute(connection, sql.write, target, false) !== 1) v2ServerError();
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  }
}

/**
 * 主页置顶帖统一 HTTP 服务入口，根据 `action` 分发读取、取消置顶或设置置顶流程。
 */
export async function v2ProfilePin(event: H3Event, connection: Connection, action: PinAction): Promise<V2Response<PinResponse>> {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const { userId } = v2Auth(event);
  if (action === 'read') {
    const profileId = v2SafeRouterId(event, 'id');
    await requireFeatureSchema(connection, 'profile-pinned-post');
    // 结合查看者权限查询目标主页的有效置顶帖 ID，随后复用帖子模型组装完整卡片
    const row = await v2One(connection, sql.read, {profile_id:profileId,viewer_id:userId});
    return v2Ok({post:row ? await v2GetPostById(connection,userId,v2Number(row.POST_ID)) : null});
  }
  if (action === 'clear') {
    await requireFeatureSchema(connection, 'profile-pinned-post');
    await writePin(connection,userId,null);
    return v2Ok(null,'post unpinned');
  }
  // 设置置顶：严格校验请求体仅含合法正整数 post_id
  const body = await v2Body(event);
  const { post_id } = body;
  if (Object.keys(body).length !== 1 || typeof post_id !== 'number' || !Number.isSafeInteger(post_id) || post_id < 1) {
    v2BadRequest('post_id 参数错误');
  }
  await requireFeatureSchema(connection, 'profile-pinned-post');
  await writePin(connection,userId,post_id);
  return v2Ok({post_id},'post pinned');
}
