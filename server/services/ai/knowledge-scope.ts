// 知识库作用域定义与群组成员访问/行锁控制模块。
// 封装 `ai-knowledge-scope.json` 契约 SQL，为公开、个人与群组三种知识作用域提供统一类型及成员资格校验，
// 并在群知识库写事务中通过群行锁与成员行锁串行化权限变更。

import type { Connection } from 'oracledb';
import contract from '../../../specifications/requirements/ai-knowledge-scope.json';
import { v2Conflict, v2Forbidden, v2One } from '~/server/utils/v2';

/** 知识库支持的作用域类型：公开社区、个人笔记/内容、指定群组。 */
export type KnowledgeScope = 'public' | 'personal' | 'group';

/** 知识检索与水合时透传的作用域过滤条件（审批模式下可额外约束允许的数据类别集合）。 */
export interface KnowledgeFilter {
  kind: KnowledgeScope;
  groupId: number | null;
  categories?: ReadonlySet<string>;
}

/** 默认的公开知识库作用域常量。 */
export const publicKnowledge: KnowledgeFilter = { kind: 'public', groupId: null };
/** 由契约导出的作用域 SQL 模板集合。 */
export const scopedKnowledgeSql = contract.sql;

/** 校验值是否为契约声明的合法知识库作用域。 */
export function isKnowledgeScope(value: unknown): value is KnowledgeScope {
  return typeof value === 'string' && contract.scopes.includes(value);
}

/** 校验用户当前是否属于目标活跃群组的有效成员，否则抛出 403。 */
export async function requireKnowledgeMembership(connection: Connection, user: number, group: number) {
  if (!await v2One(connection, contract.sql.membership, { viewer_id: user, group_id: group })) {
    v2Forbidden('权限不足');
  }
}

/** Serialize the commit with status changes to both the group and its membership. */
// 在写事务中先锁群组再锁成员行；若遭遇 Oracle ORA-00054（NOWAIT 资源忙）则映射为 409 冲突提示重试。
export async function lockKnowledgeMembership(connection: Connection, user: number, group: number) {
  try {
    if (!await v2One(connection, contract.sql.lock_group, { group_id: group }) ||
        !await v2One(connection, contract.sql.lock_membership, { viewer_id: user, group_id: group })) {
      v2Forbidden('权限不足');
    }
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'errorNum' in error && error.errorNum === 54) {
      v2Conflict('会话已变更，请重试');
    }
    throw error;
  }
}
