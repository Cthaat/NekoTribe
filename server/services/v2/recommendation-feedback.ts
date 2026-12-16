// 本文件实现推荐内容反馈（如“不感兴趣”“减少推荐”等）的接收、校验与持久化服务。
// 同时兼容旧版帖子专用字段（post_id / feedback）与新版多资源字段（resource_type / resource_id / action）。
// SQL 策略、允许动作与目标校验语句统一源自 specifications/requirements/recommendation-feedback.json。

import { createError, setResponseHeader, type H3Event } from 'h3';
import type { Connection } from 'oracledb';
import sql from '../../../specifications/requirements/recommendation-feedback.json';
import { v2Auth, v2BadRequest, v2Body, v2Execute, v2Forbidden, v2NotFound, v2Ok, v2One, v2ServerError } from '~/server/utils/v2';

// 策略文件中支持接收推荐反馈的资源类型集合
type ResourceType = keyof typeof sql.targets;

/**
 * 接收并记录用户对推荐内容的反馈。
 * 流程：解析兼容格式 -> 白名单校验字段与可选原因文本 -> 校验 schema 就绪 ->
 * 事务内锁定操作者并验证反馈目标有效/可见 -> 幂等落库并提交。
 */
export async function v2RecommendationFeedback(event: H3Event, connection: Connection) {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const actor_id = v2Auth(event).userId;
  const body = await v2Body(event);
  // 识别旧版客户端仅针对帖子的参数形态，并映射到统一的三元组模型
  const legacy = Object.hasOwn(body, 'post_id') || Object.hasOwn(body, 'feedback');
  const allowed = legacy ? ['post_id', 'feedback', 'reason'] : ['resource_type', 'resource_id', 'action', 'reason'];
  const resource_type = legacy ? 'post' : body.resource_type;
  const resource_id = legacy ? body.post_id : body.resource_id;
  const action = legacy ? body.feedback : body.action;
  // 严格拒绝未知字段以及非法资源类型、ID、动作或原因类型
  if (Object.keys(body).some(key => !allowed.includes(key)) || typeof resource_type !== 'string' ||
      !Object.hasOwn(sql.targets, resource_type) || typeof resource_id !== 'number' ||
      !Number.isSafeInteger(resource_id) || resource_id <= 0 || typeof action !== 'string' ||
      !sql.actions.includes(action) || (body.reason !== undefined && typeof body.reason !== 'string')) {
    v2BadRequest('推荐反馈参数错误');
  }
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  // 限制补充说明的 UTF-8 字节上限并拒绝空字节
  if (Buffer.byteLength(reason) > 500 || reason.includes('\0')) v2BadRequest('推荐反馈参数错误');
  // 反馈相关数据库表未安装时返回明确 503 服务暂不可用
  if (!await v2One(connection, sql.schema)) {
    throw createError({ statusCode: 503, statusMessage: 'Service temporarily unavailable',
      data: { code: 50301, message: '服务暂不可用，请稍后重试。', data: null, meta: null } });
  }
  try {
    // 锁定并核验操作者账号仍处于可用状态
    if (!await v2One(connection, sql.lockActor, { actor_id })) v2Forbidden('账号不可用');
    // 标签为全局公共维度无需结合 actor_id 鉴权，其余目标需按查看者权限核验可见性
    const scope = resource_type === 'tag' ? { resource_id } : { resource_id, actor_id };
    if (!await v2One(connection, sql.targets[resource_type as ResourceType], scope)) v2NotFound('反馈目标不存在');
    if (await v2Execute(connection, sql.save, { actor_id, resource_type, resource_id, action, reason: reason || null }, false) !== 1) {
      v2ServerError();
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  }
  return v2Ok({ accepted: true });
}
