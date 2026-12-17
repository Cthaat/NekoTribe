// 帖子编辑修订历史列表查询路由处理器（GET /api/v2/posts/:id/revisions）。
// 职责：经 `defineV2Handler` 托管数据库连接与 `safeAuthEntry` 白名单错误清洗后，
// 通过 `v2SafeRouterId` 校验帖子 ID 并委托 `v2ReadPostRevisions` 在只读快照内按 90 天窗口分页返回修订记录（仅限作者或受派审核员）。
import { v2ReadPostRevisions } from '~/server/services/v2/post-revision-read';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2ReadPostRevisions(event, connection, v2SafeRouterId(event, 'id'))
));
