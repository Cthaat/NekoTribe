// 群组知识库文档删除路由处理器（DELETE /api/v2/groups/:id/knowledge-docs/:doc_id）。
// 职责：委托 `groupKnowledgeDocsHandler('remove')` 执行 B23 草稿开关与群主鉴权，
// 基于查询参数 `revision` 对文档行加锁并执行乐观锁条件原子删除（版本冲突返回 409）。
import { groupKnowledgeDocsHandler } from '~/server/services/v2/group-knowledge-docs';

export default groupKnowledgeDocsHandler('remove');
