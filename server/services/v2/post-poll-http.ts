// 本文件负责普通帖子与群组帖子投票（Poll）的 HTTP 读取与投票提交入口。
// 核心流程：解析路由参数 -> 校验 schema 与帖子可见性/写权限 -> 在行锁或群组写锁下完成防重复选票写入 -> 返回最新聚合结果。
// 上游对接 v2 投票 API 路由，下游依赖 post-polls.ts 的查询/写入 SQL 与 groups.ts 的群组写事务协调。

import { setResponseHeader, type H3Event } from 'h3';
import type { Connection } from 'oracledb';
import { requireFeatureSchema } from '~/server/database/readiness';
import { v2Auth, v2BadRequest, v2Body, v2Boolean, v2Conflict, v2Execute, v2Forbidden, v2NotFound, v2Ok,
  v2One, v2OptionalAuth, v2RouterParam, v2ServerError } from '~/server/utils/v2';
import { v2RequireGroupPostRow, withGroupContentWrite } from './groups';
import { postPollSql, readPostPoll, type PostPollKind } from './post-polls';

// 区分普通帖投票与群组帖投票的目标定位标识
type Target = { kind:'post'; postId:number } | { kind:'group'; postId:number; groupId:number };

/**
 * 从 H3 路由参数中提取并严格校验投票目标 ID（必须为无前导零的正安全整数）。
 * 群组帖子需要同时提供群组 `id` 与帖子 `post_id`，普通帖子仅需 `id`。
 */
function pollTarget(event: H3Event, kind: PostPollKind): Target {
  function id(name: 'id' | 'post_id') {
    const raw = v2RouterParam(event, name);
    const value = Number(raw);
    if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(value)) v2BadRequest(`${name} 参数错误`);
    return value;
  }
  return kind === 'group' ? {kind,groupId:id('id'),postId:id('post_id')} : {kind,postId:id('id')};
}

/**
 * 校验查看者对目标帖子的访问权限；当 `lock = true`（准备写入投票）时同步施加写前保护：
 * - 群组帖子：要求已登录、帖子归属该群且对当前用户可见，写前额外校验 `fn_can_post_in_group` 发言权限。
 * - 普通帖子：校验未删除、仍在信息流视图中且通过 `fn_can_view_post`，写前使用 `FOR UPDATE OF p.post_id` 行锁防并发删帖/变更。
 */
async function requireVisiblePost(connection: Connection, viewerId: number | null, target: Target, lock = false) {
  if (target.kind === 'group') {
    // 群组投票不支持游客访问
    if (viewerId === null) v2Forbidden('无权访问群组');
    await v2RequireGroupPostRow(connection, viewerId, target.groupId, target.postId);
    if (lock) {
      // 投票属于群组内容写入行为，需确认用户未被禁言或受限于只读权限
      const access = await v2One(connection, 'SELECT fn_can_post_in_group(:user_id,:group_id) AS allowed FROM dual', {
        user_id: viewerId, group_id: target.groupId,
      });
      if (!v2Boolean(access?.ALLOWED)) v2Forbidden('无权参与群组投票');
    }
    return;
  }
  // 普通帖子通过数据库函数与 feed 视图统一判定可见性，写入路径附加行级锁序列化并发操作
  const row = await v2One(connection, `SELECT p.post_id FROM n_posts p WHERE p.post_id=:post_id AND p.is_deleted=0
    AND EXISTS (SELECT 1 FROM v_post_feed_item v WHERE v.post_id=p.post_id)
    AND fn_can_view_post(:viewer_id,p.post_id)=1${lock ? ' FOR UPDATE OF p.post_id' : ''}`,
  {post_id:target.postId,viewer_id:viewerId});
  if (!row) v2NotFound('帖子不存在');
}

/**
 * 读取指定普通帖或群组帖的投票详情与当前用户的已选状态。
 * 响应头强制设为 `private, no-store`，避免包含个人选票信息的结果被中间层缓存。
 */
export async function v2ReadPostPoll(event: H3Event, connection: Connection, kind: PostPollKind) {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 群组投票必须登录；普通帖允许未登录用户以游客身份读取公开统计
  const viewer = kind === 'group' ? v2Auth(event).userId : v2OptionalAuth(event)?.userId ?? null;
  const target = pollTarget(event, kind);
  await requireFeatureSchema(connection, 'post-polls');
  await requireVisiblePost(connection, viewer, target);
  const poll = await readPostPoll(connection, viewer, kind, target.postId);
  if (!poll) v2NotFound('投票不存在');
  return v2Ok(poll);
}

/** 判断数据库异常是否为 Oracle 唯一约束冲突（ORA-00001），用于捕获并发重复投票。 */
function isDuplicateBallot(error: unknown): boolean {
  return typeof error === 'object' && error !== null &&
    (('errorNum' in error && error.errorNum === 1) || ('code' in error && error.code === 'ORA-00001'));
}

/**
 * 提交用户投票并回传最新票数统计。
 * 写路径保证：请求体仅含合法去重 `option_ids` -> 持锁核验未截止/未投过票/单多选约束 -> 先落选票主表再落选项明细 -> 统一提交或回滚。
 */
export async function v2VotePostPoll(event: H3Event, connection: Connection, kind: PostPollKind) {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const {userId} = v2Auth(event);
  const target = pollTarget(event, kind);
  const body = await v2Body(event);
  const choices = body.option_ids;
  // 严格白名单校验请求体：仅允许 option_ids 单键，元素为 1~6 之间不重复的整数
  if (Object.keys(body).length !== 1 || !Array.isArray(choices) || choices.length < 1 || choices.length > 6 ||
      choices.some(id => typeof id !== 'number' || !Number.isInteger(id) || id < 1 || id > 6) ||
      new Set(choices).size !== choices.length) v2BadRequest('option_ids 参数错误');
  await requireFeatureSchema(connection, 'post-polls');

  // 事务内核心投票逻辑，由外层根据普通帖或群组帖选择合适的锁与事务包装器执行
  const vote = async () => {
    await requireVisiblePost(connection, userId, target, true);
    const poll = await readPostPoll(connection, userId, kind, target.postId);
    if (!poll) v2NotFound('投票不存在');
    if (poll.closed) v2Conflict('投票已截止');
    if (poll.my_option_ids.length) v2Conflict('已提交选票');
    // 校验单选限制以及所有提交的 option_id 均存在于当前投票定义中
    if (!poll.multiple && choices.length !== 1 || choices.some(id => !poll.options.some(option => option.option_id === id))) {
      v2BadRequest('投票选项与原帖不匹配');
    }
    const binds = {poll_id:poll.poll_id,user_id:userId};
    let affected: number;
    // 先插入选票主记录：唯一键防止并发重复投票，SQL 中的截止时间条件防止临界点超时落库
    try { affected = await v2Execute(connection,postPollSql.insert_ballot,binds,false); }
    catch (error) { if (isDuplicateBallot(error)) v2Conflict('已提交选票'); throw error; }
    if (affected === 0) v2Conflict('投票已截止');
    if (affected !== 1) v2ServerError();
    // 逐条写入所选选项的投票明细，所有写入随外层事务原子提交
    for (const option_id of choices) {
      if (await v2Execute(connection,postPollSql.insert_vote,{...binds,option_id},false) !== 1) v2ServerError();
    }
    const result = await readPostPoll(connection,userId,kind,target.postId);
    if (!result) v2ServerError();
    return v2Ok(result,'vote recorded');
  };

  // 群组投票复用群组内容写事务（含群组级并发控制）；普通帖直接在本连接上显式提交/回滚
  if (target.kind === 'group') return withGroupContentWrite(connection, userId, target.groupId, vote);
  try {
    const result = await vote();
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  }
}
