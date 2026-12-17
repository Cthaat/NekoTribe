// 群组知识库文档列表查询路由处理器（GET /api/v2/groups/:id/knowledge-docs）。
// 职责：委托 `groupKnowledgeDocsHandler('list')` 执行 B23 草稿开关校验、私有禁缓存、
// 会话与群主权限核验及只读快照下按 `doc_id DESC` 的键集分页（仅返回元数据，不含 CLOB 正文）。
import { groupKnowledgeDocsHandler } from '~/server/services/v2/group-knowledge-docs';

export default groupKnowledgeDocsHandler('list');
