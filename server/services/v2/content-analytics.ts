// V2 内容数据分析服务：提供帖子统计、用户汇总统计及用户按日趋势统计。
// 所有接口均设置 private, no-store 响应头防止私有数据被缓存，并结合 SQL 侧校验执行作者/本人权限隔离。
// 上游由 server/api/v2 下的 analytics 路由调用，SQL 定义统一维护在 specifications/requirements/content-analytics.json。

import { setResponseHeader, type H3Event } from 'h3';
import type { Connection } from 'oracledb';
import sql from '../../../specifications/requirements/content-analytics.json';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { v2Auth, v2NotFound, v2Number, v2Ok, v2One, v2QueryNumber, v2Rows, v2String, v2Unprocessable } from '~/server/utils/v2';

/**
 * 统一初始化统计查询作用域：禁用响应缓存，并提取当前登录用户 ID 与路由目标 ID。
 */
function analyticsScope(event: H3Event) {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return { viewer_id: v2Auth(event).userId, target_id: v2SafeRouterId(event, 'id') };
}

/**
 * 查询单个帖子的互动统计数据（浏览、点赞、评论、回复、转发、互动分与点赞率）。
 * 仅允许帖子作者本人查看；帖子不存在或缺少统计记录返回 404，非作者返回 422。
 */
export async function v2PostAnalytics(event: H3Event, connection: Connection): Promise<V2Response<V2PostAnalytics>> {
  const row = await v2One(connection, sql.post, analyticsScope(event));
  if (!row) v2NotFound('帖子不存在');
  // 校验所有权：避免向非作者暴露帖子私密曝光与转化指标
  if (v2Number(row.IS_OWNER) !== 1) v2Unprocessable('只能查看自己帖子的统计');
  // 二次确认关联统计行存在（防止主表存在但统计视图/子查询无有效记录）
  if (!v2Number(row.STATS_POST_ID)) v2NotFound('帖子不存在');
  return v2Ok({
    post_id: v2Number(row.POST_ID), views_count: v2Number(row.VIEWS_COUNT), likes_count: v2Number(row.LIKES_COUNT),
    comments_count: v2Number(row.COMMENTS_COUNT), replies_count: v2Number(row.REPLIES_COUNT),
    retweets_count: v2Number(row.RETWEETS_COUNT), engagement_score: v2Number(row.ENGAGEMENT_SCORE),
    like_rate: v2Number(row.LIKE_RATE)
  });
}

/**
 * 查询指定用户的汇总内容统计数据（总发帖量、周/月发帖、获赞与互动统计等）。
 * 可见性与账号有效性过滤由 `sql.summary` 中的 SQL 条件统一保证。
 */
export async function v2GetUserAnalytics(event: H3Event, connection: Connection): Promise<V2Response<V2UserAnalytics>> {
  const row = await v2One(connection, sql.summary, analyticsScope(event));
  if (!row) v2NotFound('用户不存在');
  return v2Ok({
    user_id: v2Number(row.USER_ID), total_posts: v2Number(row.TOTAL_POSTS), posts_this_week: v2Number(row.POSTS_THIS_WEEK),
    posts_this_month: v2Number(row.POSTS_THIS_MONTH), total_likes_received: v2Number(row.TOTAL_LIKES_RECEIVED),
    avg_likes_per_post: v2Number(row.AVG_LIKES_PER_POST), total_likes_given: v2Number(row.TOTAL_LIKES_GIVEN),
    total_comments_made: v2Number(row.TOTAL_COMMENTS_MADE), engagement_score: v2Number(row.ENGAGEMENT_SCORE)
  });
}

/**
 * 查询当前用户最近 N 天的按日互动趋势统计。
 * 严格限定仅本人可查（他人访问返回 404 以避免探测账号存在性），天数范围钳制在 [7, 90]（默认 14 天）。
 */
export async function v2GetUserDailyAnalytics(event: H3Event, connection: Connection): Promise<V2Response<V2UserDailyAnalytics[]>> {
  const scope = analyticsScope(event);
  // 仅允许查看自身日统计，非本人时伪装为 404 防止越权探测
  if (scope.viewer_id !== scope.target_id) v2NotFound('用户不存在');
  // 将请求天数截断为整数并限制在 7~90 天区间，控制查询窗口开销
  const days = Math.trunc(Math.min(90, Math.max(7, v2QueryNumber(event, 'days', 14))));
  const rows = await v2Rows(connection, sql.daily, { ...scope, days });
  if (!rows.length) v2NotFound('用户不存在');
  return v2Ok(rows.map(row => ({
    day: v2String(row.DAY), posts_count: v2Number(row.POSTS_COUNT), likes_received: v2Number(row.LIKES_RECEIVED),
    comments_received: v2Number(row.COMMENTS_RECEIVED), retweets_received: v2Number(row.RETWEETS_RECEIVED),
    likes_given: v2Number(row.LIKES_GIVEN), comments_made: v2Number(row.COMMENTS_MADE),
    engagement_score: v2Number(row.ENGAGEMENT_SCORE)
  })), 'user daily analytics');
}
