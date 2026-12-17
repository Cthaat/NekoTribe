// DELETE /api/v2/groups/:id/posts/:post_id
// 软删除指定群组下的单条帖子。
// 通过 `defineV2Handler` 托管数据库连接，由 `v2DeleteGroupPost` 禁用缓存、校验帖主或群组管理层权限并在群组写锁事务内完成删除。
import { v2DeleteGroupPost } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2DeleteGroupPost);
