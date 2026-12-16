// AI 会话访问控制模块。
// 统一校验会话归属权以及不同业务用途（知识库、写作、群运营、审核）下的动态成员或管理员权限，
// 被 `conversation-store.ts` 在读取、列举与写事务提交前后重复调用。

import type { H3Event } from 'h3';
import type oracledb from 'oracledb';
import { v2Auth, v2BadRequest, v2Forbidden, v2NotFound } from '~/server/utils/v2';
import { v2GroupPermission } from '~/server/services/v2/groups';
import { requireModerationAccess } from '~/server/services/v2/moderation';
import { requireKnowledgeMembership, type KnowledgeScope } from './knowledge-scope';

/** AI 会话支持的业务用途枚举。 */
export type ConversationPurpose = 'knowledge' | 'writing' | 'group' | 'moderation';
/** 授权判定所需的会话作用域描述符。 */
export interface ConversationScope {
  ownerUserId: number;
  purpose: ConversationPurpose;
  groupId: number | null;
  knowledgeScope?: KnowledgeScope;
}

/**
 * 校验当前登录用户是否有权访问指定作用域的 AI 会话。
 * 非所有者统一返回 404 避免泄露存在性；不同用途按实时群成员/群管理员/审核员权限放行。
 */
export async function authorizeConversationScope(
  event: H3Event,
  connection: oracledb.Connection,
  scope: ConversationScope
): Promise<void> {
  const actor = v2Auth(event);
  // Do not reveal whether a different owner's conversation exists.
  if (scope.ownerUserId !== actor.userId) v2NotFound('会话不存在');
  // 群知识库会话：必须携带有效群组 ID 并验证活跃群成员身份。
  if (scope.purpose === 'knowledge' && scope.knowledgeScope === 'group') {
    const id = scope.groupId;
    if (id === null || !Number.isSafeInteger(id) || id < 1) v2BadRequest('群组参数错误');
    await requireKnowledgeMembership(connection, actor.userId, id);
    return;
  }
  // 群运营会话：必须具备目标群组的 admin 及以上权限。
  if (scope.purpose === 'group') {
    if (!Number.isSafeInteger(scope.groupId) || (scope.groupId ?? 0) <= 0) v2BadRequest('群组参数错误');
    if (!(await v2GroupPermission(connection, actor.userId, scope.groupId!, 'admin'))) {
      v2Forbidden('需要群管理员权限');
    }
    return;
  }
  // 其余用途（公开知识库、写作、审核）不允许绑定群组 ID。
  if (scope.groupId !== null) v2BadRequest('群组参数错误');
  if (scope.purpose === 'moderation') {
    await requireModerationAccess(event, connection);
    return;
  }
  if (scope.purpose !== 'knowledge' && scope.purpose !== 'writing') v2BadRequest('会话用途错误');
}
