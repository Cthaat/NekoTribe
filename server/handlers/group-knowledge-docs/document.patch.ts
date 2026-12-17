// 群组知识库文档局部更新路由处理器（PATCH /api/v2/groups/:id/knowledge-docs/:doc_id）。
// 职责：委托 `groupKnowledgeDocsHandler('update')` 执行 B23 草稿开关、群主顺序加锁与会话复核，
// 按请求体中的 `revision` 乐观锁条件执行 CAS 更新并递增版本号后回读最新文档。
import { groupKnowledgeDocsHandler } from '~/server/services/v2/group-knowledge-docs';

export default groupKnowledgeDocsHandler('update');
