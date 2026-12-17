// 群组知识库文档创建路由处理器（POST /api/v2/groups/:id/knowledge-docs）。
// 职责：委托 `groupKnowledgeDocsHandler('create')` 执行 B23 草稿开关校验、严格 UTF-8/JSON 载荷校验、
// “群组->成员”顺序加锁与会话复核，并在事务内新建初始版本号 `revision=1` 的知识文档。
import { groupKnowledgeDocsHandler } from '~/server/services/v2/group-knowledge-docs';

export default groupKnowledgeDocsHandler('create');
