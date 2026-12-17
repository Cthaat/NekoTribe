// 群组知识库文档详情查询路由处理器（GET /api/v2/groups/:id/knowledge-docs/:doc_id）。
// 职责：委托 `groupKnowledgeDocsHandler('detail')` 执行 B23 草稿开关、群主权限核验，
// 在 Oracle 只读事务快照内读取指定文档的完整元数据与 CLOB 正文内容。
import { groupKnowledgeDocsHandler } from '~/server/services/v2/group-knowledge-docs';

export default groupKnowledgeDocsHandler('detail');
