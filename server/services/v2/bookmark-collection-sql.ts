/**
 * 收藏夹服务的集中式 Oracle SQL 字典（v2）。
 * 供 `bookmark-collections.ts` 和 `bookmark-collection-items.ts` 复用，涵盖用户级行锁、配额/重名校验、
 * 收藏夹增删改以及严格结合主收藏表与 `fn_can_view_post` 可见性规则的条目计数/列表查询。
 */
// Nuxt query implementation for #184's owner, visibility and paging rules.
export const bookmarkCollectionSql = {
  // 锁定活跃用户行，用于串行化同一用户下的收藏夹增删改与条目操作
  "owner": "SELECT user_id FROM n_users WHERE user_id = :user_id AND is_active = 1 FOR UPDATE",
  // 统计当前用户已创建的收藏夹总数（用于执行上限配额校验）
  "countOwned": "SELECT COUNT(*) AS total FROM n_bookmark_collections WHERE owner_id = :user_id",
  // 按用户+名称精确查重
  "findByName": "SELECT collection_id FROM n_bookmark_collections WHERE owner_id = :user_id AND name = :name",
  // 从 Oracle 序列分配新收藏夹 ID
  "nextId": "SELECT seq_bookmark_collection_id.NEXTVAL AS id FROM dual",
  // 插入新收藏夹，创建与更新时间均取数据库 UTC 时间
  "insert": "INSERT INTO n_bookmark_collections (collection_id, owner_id, name, description, icon_key, sort_order, created_at, updated_at) VALUES (:collection_id, :user_id, :name, :description, :icon_key, :sort_order, SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP))",
  // 行级锁定归属当前用户的目标收藏夹并读取当前字段值
  "lockOwned": "SELECT collection_id, name, description, icon_key, sort_order FROM n_bookmark_collections WHERE collection_id = :collection_id AND owner_id = :user_id FOR UPDATE",
  // 轻量级校验收藏夹是否存在且归属当前用户（无行锁，用于读过滤）
  "existsOwned": "SELECT collection_id FROM n_bookmark_collections WHERE collection_id = :collection_id AND owner_id = :user_id",
  // 全字段回写更新收藏夹元数据并刷新 UTC 更新时间
  "update": "UPDATE n_bookmark_collections SET name = :name, description = :description, icon_key = :icon_key, sort_order = :sort_order, updated_at = SYS_EXTRACT_UTC(SYSTIMESTAMP) WHERE collection_id = :collection_id AND owner_id = :user_id",
  // 删除归属当前用户的指定收藏夹
  "deleteOwned": "DELETE FROM n_bookmark_collections WHERE collection_id = :collection_id AND owner_id = :user_id",
  // 读取单个收藏夹详情，动态统计仍存在主收藏、未删除且当前用户可见的去重帖子数
  "readOne": "SELECT c.collection_id, c.name, c.description, c.icon_key, c.sort_order, (SELECT COUNT(DISTINCT i.post_id) FROM n_bookmark_collection_items i JOIN n_post_bookmarks b ON b.post_id = i.post_id AND b.user_id = i.owner_id JOIN n_posts p ON p.post_id = i.post_id AND p.is_deleted = 0 WHERE i.collection_id = c.collection_id AND i.owner_id = :user_id AND fn_can_view_post(:user_id, i.post_id) = 1) AS item_count, TO_CHAR(c.created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS.FF3\"Z\"') AS created_at, TO_CHAR(c.updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS.FF3\"Z\"') AS updated_at FROM n_bookmark_collections c WHERE c.collection_id = :collection_id AND c.owner_id = :user_id",
  // 按 sort_order 与 collection_id 稳定升序读取当前用户全部收藏夹及其可见条目数
  "list": "SELECT c.collection_id, c.name, c.description, c.icon_key, c.sort_order, (SELECT COUNT(DISTINCT i.post_id) FROM n_bookmark_collection_items i JOIN n_post_bookmarks b ON b.post_id = i.post_id AND b.user_id = i.owner_id JOIN n_posts p ON p.post_id = i.post_id AND p.is_deleted = 0 WHERE i.collection_id = c.collection_id AND i.owner_id = :user_id AND fn_can_view_post(:user_id, i.post_id) = 1) AS item_count, TO_CHAR(c.created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS.FF3\"Z\"') AS created_at, TO_CHAR(c.updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS.FF3\"Z\"') AS updated_at FROM n_bookmark_collections c WHERE c.owner_id = :user_id ORDER BY c.sort_order ASC, c.collection_id ASC",
  // 在列表查询基础上附加 contains_post 标志，指示指定帖子是否处于该收藏夹且仍满足可见性条件
  "listWithPost": "SELECT c.collection_id, c.name, c.description, c.icon_key, c.sort_order, (SELECT COUNT(DISTINCT i.post_id) FROM n_bookmark_collection_items i JOIN n_post_bookmarks b ON b.post_id = i.post_id AND b.user_id = i.owner_id JOIN n_posts p ON p.post_id = i.post_id AND p.is_deleted = 0 WHERE i.collection_id = c.collection_id AND i.owner_id = :user_id AND fn_can_view_post(:user_id, i.post_id) = 1) AS item_count, CASE WHEN EXISTS (SELECT 1 FROM n_bookmark_collection_items i JOIN n_post_bookmarks b ON b.post_id = i.post_id AND b.user_id = i.owner_id JOIN n_posts p ON p.post_id = i.post_id AND p.is_deleted = 0 WHERE i.collection_id = c.collection_id AND i.owner_id = :user_id AND i.post_id = :post_id AND fn_can_view_post(:user_id, i.post_id) = 1) THEN 1 ELSE 0 END AS contains_post, TO_CHAR(c.created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS.FF3\"Z\"') AS created_at, TO_CHAR(c.updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS.FF3\"Z\"') AS updated_at FROM n_bookmark_collections c WHERE c.owner_id = :user_id ORDER BY c.sort_order ASC, c.collection_id ASC"
};
