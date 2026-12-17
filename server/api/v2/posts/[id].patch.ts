// PATCH /api/v2/posts/:id
// 更新当前登录用户自己的指定帖子内容、可见性与关联附表（同一事务原子提交）。
// 经 `defineV2Handler` 与 `safeAuthEntry` 托管连接并清洗异常，禁止缓存并校验 `id`；若同时开启修订历史编译与写入开关，则动态注入 `stagePostRevision` 在覆写前归档旧快照。
import { v2UpdatePost } from '~/server/services/v2/posts';
import { defineV2Handler } from '~/server/utils/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { setResponseHeader } from 'h3';

export default defineV2Handler(safeAuthEntry(async (event, connection) => {
  // 帖子编辑结果包含个人私有字段与最新内容，禁止缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const postId = v2SafeRouterId(event, 'id');
  // 仅当修订历史已编入构建且运行时写入开关开启时，按需加载修订快照暂存函数
  const stageRevision = process.env.NEKO_POST_REVISIONS_COMPILED === '1' &&
    process.env.NEKO_POST_REVISION_WRITES === '1'
    ? (await import('~/server/services/v2/post-revision-write')).stagePostRevision
    : undefined;
  return await v2UpdatePost(event, connection, postId, stageRevision);
}));
