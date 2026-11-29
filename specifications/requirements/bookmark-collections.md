# 收藏夹分组（Bookmark Collections）

已登录账号可将自己收藏的帖子组织到自定义书签合集中，支持多对多归类（同一篇帖子可同时属于多个合集）以及按合集或未分类视图浏览。

1. **合集读写与限制（`/api/v2/users/me/bookmark-collections`）**
   - `GET /api/v2/users/me/bookmark-collections` 返回当前账号拥有的全部合集，按 `sort_order ASC, collection_id ASC` 排序，每项包含仅统计当前仍未删除、当前账号有权查看且仍在主书签中的 `item_count`。若提供可选查询参数 `post_id`（正安全整数），每项额外返回布尔字段 `contains_post`。
   - `POST /api/v2/users/me/bookmark-collections` 创建新合集：对所属账号行加锁（`owner`）后校验：每个账号最多 `50` 个合集（超出返回 `409 / 40901`）；`name` 经首尾空白裁剪后为 `1..40` 个 Unicode 码点且不含 ASCII 控制字符；同一账号下 `name` 唯一（重复返回 `409 / 40901`）；`description` 可选，经首尾裁剪后空串存为 `null`，非空最多 `160` 个 Unicode 码点；`icon_key` 默认 `bookmark`，允许值仅限 `bookmark | sparkles | code | book | heart | folder`；`sort_order` 默认 `0`（整数区间 `-100000..100000`）。
   - `PATCH /api/v2/users/me/bookmark-collections/{id}` 仅限所有者更新 `name`、`description`、`icon_key` 或 `sort_order`（至少提供一个合法字段），合集不存在或不属于当前账号返回 `404 / 40401`，重名返回 `409 / 40901`。
   - `DELETE /api/v2/users/me/bookmark-collections/{id}` 仅限所有者删除合集及其归属映射行，**保留 `n_post_bookmarks` 主书签**，不影响帖子在「全部收藏」中的记录。

2. **多对多归类与主书签联动（`/api/v2/posts/{id}/bookmark-collections/{collection_id}` & `/api/v2/posts/{id}/bookmarks`）**
   - `PUT /api/v2/posts/{id}/bookmark-collections/{collection_id}` 校验当前账号拥有该合集（不存在返回 `404`）且目标帖子存在未删除并满足 `fn_can_view_post(:user_id, :post_id) = 1`（不可见或已删除返回 `404`）；若尚未加入 `n_post_bookmarks`，同一事务内幂等插入主书签并幂等写入 `n_bookmark_collection_items`。
   - `DELETE /api/v2/posts/{id}/bookmark-collections/{collection_id}` 校验当前账号拥有该合集（不存在返回 `404`），幂等移除映射行并保留主书签。成功一律返回 post_id、collection_id、in_collection:false。目标帖不可见、已删除或不在归属时仍返回同一形状，不带 is_bookmarked。
   - 既有 `DELETE /api/v2/posts/{id}/bookmarks` 在 `bookmark-collections` 结构就绪时，于同一事务内级联删除当前账号在该帖上的全部 `n_bookmark_collection_items` 记录；仅在确认 T28 对象完全缺席时沿用旧 DML。若结构部分存在或状态无法确认，取消收藏在删除主行及映射前返回 50301。普通未筛选收藏列表继续使用既有查询。

3. **按合集筛选书签列表（`GET /api/v2/users/me/bookmarks?collection_id=`）**
   - 未传 `collection_id` 时保持原有全量书签查询，且不依赖 `t28` 迁移。
   - 传入 `collection_id=unassigned` 时仅返回已收藏但未归入任何合集的帖子；传入正安全整数时校验当前账号拥有该合集（不存在返回 `404`）并返回该合集下的书签帖子；参数格式非法（含重复键、非正整数、非 `unassigned`）返回 `400 / 40001`。

4. **显式迁移与私有响应策略**
   - `N_BOOKMARK_COLLECTIONS`、`N_BOOKMARK_COLLECTION_ITEMS`、`SEQ_BOOKMARK_COLLECTION_ID`、`IDX_BM_COLL_OWNER` 与 `IDX_BM_ITEM_OWNER_POST`（`t28` 迁移组）仅由 Nuxt 显式迁移 CLI 创建；三条后端在运行时仅做只读就绪检查，结构未就绪时新接口与带 `collection_id` 的筛选请求统一返回 `HTTP 503`（`code: 50301`）且不修改数据库。
   - 所有接口要求已登录会话并统一返回 `Cache-Control: private, no-store`。

5. **跨端事务顺序**
   - 对同一用户，三端对普通收藏 POST/DELETE、合集写和归类写先取得同一 N_USERS 账号行锁，再取得合集或业务行锁。每个事务在写入前验证身份及当前可见性。旧取消收藏对不可见或软删目标返回 40401，对仍可见且主收藏已不存在的目标保持幂等 200。提交前若发现撤权即回滚。每次提交后的映射必须指向仍存在的本人主收藏。按合集统计和筛选时同时核验当前帖子可见性及主收藏。运行时对 schema 只读取字典和迁移账本。

6. **资源域、筛选与启用顺序**
   - 收藏夹第一版覆盖 N_POSTS 和既有 fn_can_view_post 谓词。N_GROUP_POSTS 使用独立身份及权限，范围待另行定义。关注关系、访问许可或黑名单变化以同一当前可见关系约束 item_count、contains_post、结果集和 total。
   - collection_id 只接受单键。既有列表 q、sort、timeline、page、page_size 均保留，包括有效的小数页值及原窗口。筛选后 meta.total 和内容共用可见性及主收藏条件，has_next 沿用 page × page_size < total。错误查询返回 40001，并使用既有 JSON 业务封套。
   - 启用归类写入前，所有接收收藏写流量的实例须能遵守同一 N_USERS 锁顺序及映射删除规则。旧写端先升级或从收藏写流量撤出，再启用归类。在仍接收请求的 Rust 实例同步能识别五个新增 T28 账本 ID 的目录后再执行显式迁移。运行时不调用 NEXTVAL 验证就绪。若预置序列可能落后，由管理员在隔离的显式迁移锁内校准，高于已存在的 collection_id 且遵守 v2 安全整数上界，其后用真实插入与账本回执验收。
   - 新接口和筛选请求的成功及业务错误使用 private, no-store。JSON 传输保持既有 v2 外壳和 40901、50301、42901 等业务码。六个新增非分页操作的 meta 为 null。

## 首版单帖归类

事项 23 e490。复用单帖 PUT/DELETE，重复提交保持幂等。逐帖调用各自独立确认。首版契约无原子批量路径或请求体。
