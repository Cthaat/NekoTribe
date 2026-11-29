# 收藏夹分组（Bookmark Collections）

已登录账号可将自己收藏的帖子组织到自定义书签合集中，支持多对多归类（同一篇帖子可同时属于多个合集）以及按合集或未分类视图浏览。

1. **合集读写与限制（`/api/v2/users/me/bookmark-collections`）**
   - `GET /api/v2/users/me/bookmark-collections` 返回当前账号拥有的全部合集，按 `sort_order ASC, collection_id ASC` 排序，每项包含仅统计当前仍未删除、当前账号有权查看且仍在主书签中的 `item_count`。若提供可选查询参数 `post_id`（正安全整数），每项额外返回布尔字段 `contains_post`。
   - `POST /api/v2/users/me/bookmark-collections` 创建新合集：对所属账号行加锁（`owner`）后校验：每个账号最多 `50` 个合集（超出返回 `409 / 40901`）；`name` 经首尾空白裁剪后为 `1..40` 个 Unicode 码点且不含 ASCII 控制字符；同一账号下 `name` 唯一（重复返回 `409 / 40901`）；`description` 可选，经首尾裁剪后空串存为 `null`，非空最多 `160` 个 Unicode 码点；`icon_key` 默认 `bookmark`，允许值仅限 `bookmark | sparkles | code | book | heart | folder`；`sort_order` 默认 `0`（整数区间 `-100000..100000`）。
   - `PATCH /api/v2/users/me/bookmark-collections/{id}` 仅限所有者更新 `name`、`description`、`icon_key` 或 `sort_order`（至少提供一个合法字段），合集不存在或不属于当前账号返回 `404 / 40401`，重名返回 `409 / 40901`。
   - `DELETE /api/v2/users/me/bookmark-collections/{id}` 仅限所有者删除合集及其归属映射行，**保留 `n_post_bookmarks` 主书签**，不影响帖子在「全部收藏」中的记录。

2. **多对多归类与主书签联动（`/api/v2/posts/{id}/bookmark-collections/{collection_id}` & `/api/v2/posts/{id}/bookmarks`）**
   - `PUT /api/v2/posts/{id}/bookmark-collections/{collection_id}` 校验当前账号拥有该合集（不存在返回 `404`）且目标帖子存在未删除并满足 `fn_can_view_post(:user_id, :post_id) = 1`（不可见或已删除返回 `404`）；若尚未加入 `n_post_bookmarks`，同一事务内幂等插入主书签并幂等写入 `n_bookmark_collection_items`。
   - `DELETE /api/v2/posts/{id}/bookmark-collections/{collection_id}` 校验当前账号拥有该合集（不存在返回 `404`），幂等移除映射行，**不取消主书签**。
   - 既有 `DELETE /api/v2/posts/{id}/bookmarks` 在 `bookmark-collections` 结构就绪时，于同一事务内级联删除当前账号在该帖上的全部 `n_bookmark_collection_items` 记录；若数据库尚未执行 `t28` 迁移，普通收藏与取消收藏保持向后兼容，不发生崩溃。

3. **按合集筛选书签列表（`GET /api/v2/users/me/bookmarks?collection_id=`）**
   - 未传 `collection_id` 时保持原有全量书签查询，且不依赖 `t28` 迁移。
   - 传入 `collection_id=unassigned` 时仅返回已收藏但未归入任何合集的帖子；传入正安全整数时校验当前账号拥有该合集（不存在返回 `404`）并返回该合集下的书签帖子；参数格式非法（含重复键、非正整数、非 `unassigned`）返回 `400 / 40001`。

4. **显式迁移与私有响应策略**
   - `N_BOOKMARK_COLLECTIONS`、`N_BOOKMARK_COLLECTION_ITEMS`、`SEQ_BOOKMARK_COLLECTION_ID`、`IDX_BM_COLL_OWNER` 与 `IDX_BM_ITEM_OWNER_POST`（`t28` 迁移组）仅由 Nuxt 显式迁移 CLI 创建；三条后端在运行时仅做只读就绪检查，结构未就绪时新接口与带 `collection_id` 的筛选请求统一返回 `HTTP 503`（`code: 50301`）且不修改数据库。
   - 所有接口要求已登录会话并统一返回 `Cache-Control: private, no-store`。

5. **跨端事务顺序**
   - 对同一用户，将主收藏删除与归类放在同一个串行域内，完成所有身份和可见性校验后再提交。每次提交后的映射必须指向仍存在的本人主收藏。按合集统计和筛选时同时核验当前帖子可见性及主收藏。运行时对 schema 只读取字典和迁移账本。
