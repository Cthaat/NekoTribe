// 会话与核心业务仓储实现模块。
// 承担 Rust 后端在 Oracle 数据库上的统一持久化适配职责：
// 1. 定义认证会话、密码重置、资料、帖子、评论、通知与标签等领域的 SQL 常量及 `OnceLock` 缓存变体；
// 2. 通过 `SessionExecutor` 抽象解耦仓储逻辑与底层 `OraclePool`，便于单元测试注入替身；
// 3. 实现 `OracleSessions<E>` 对 `SessionRepository` 的完整契约，并将复杂事务通过 `OraclePool::run_blocking` 委派给各领域事务模块。
// 关键不变式：读写均严格遵循 `fn_can_view_post`、双向拉黑过滤、用户活跃态与 `revoked_at IS NULL` 等可见性/权限约束。

use crate::{
    auth::{
        sessions::{
            SessionCredential, SessionRepository, SessionRotation, SessionStoreError, StoreFuture,
        },
        TokenClaims,
    },
    db::{oracle::BindMap, pool::OraclePool, row::DbRow, value::DbValue},
};

/// 刷新活跃会话的最近访问时间（心跳续活）。
/// 校验 `access_jti` 匹配、会话未撤销、访问令牌未过期，且所属用户处于激活正常状态。
pub const TOUCH_SQL:&str="UPDATE n_auth_sessions SET last_accessed_at = CURRENT_TIMESTAMP WHERE user_id = :user_id AND session_id = :session_id AND access_jti = :access_jti AND revoked_at IS NULL AND access_token_expires_at > CURRENT_TIMESTAMP AND EXISTS (SELECT 1 FROM n_users u WHERE u.user_id = n_auth_sessions.user_id AND u.is_active = 1 AND u.status = 'active')";
/// 撤销指定用户的单个活跃会话（幂等条件 `revoked_at IS NULL`）。
pub const REVOKE_SQL:&str="UPDATE n_auth_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = :user_id AND session_id = :session_id AND revoked_at IS NULL";
/// 撤销指定用户除当前会话外的所有其他活跃会话。
pub const REVOKE_OTHERS_SQL:&str="UPDATE n_auth_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = :user_id AND session_id <> :session_id AND revoked_at IS NULL";
/// 按 `access_jti` 精确注销当前会话，防止使用过期或错配令牌撤销他人会话。
pub const LOGOUT_ACCESS_SQL: &str = "UPDATE n_auth_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE session_id = :session_id AND user_id = :user_id AND revoked_at IS NULL AND access_jti = :access_jti";
/// 按 `refresh_token_hash` 精确注销当前会话，用于刷新令牌登出场景。
pub const LOGOUT_REFRESH_SQL: &str = "UPDATE n_auth_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE session_id = :session_id AND user_id = :user_id AND revoked_at IS NULL AND refresh_token_hash = :refresh_token_hash";
/// 启动期会话表结构预检语句：通过 `WHERE 1 = 0` 零行验证 `n_auth_sessions` 必需列均存在。
pub const PREFLIGHT_SQL:&str="SELECT user_id, session_id, access_jti, access_token_expires_at, refresh_token_hash, refresh_token_expires_at, last_refresh_at, revoked_at, last_accessed_at FROM n_auth_sessions WHERE 1 = 0";
/// 分页查询用户未撤销会话列表的 CTE 语句：单次查询同时返回总数 `total` 与目标页记录，按最近访问时间倒序排列。
const SESSION_LIST_SQL: &str = "WITH eligible AS (
  SELECT session_id, device_info, ip_address, last_accessed_at, created_at,
         ROW_NUMBER() OVER (ORDER BY last_accessed_at DESC, session_id ASC) AS rn
  FROM n_auth_sessions
  WHERE user_id = :user_id AND revoked_at IS NULL
)
SELECT t.total, e.session_id, e.device_info, e.ip_address, e.last_accessed_at, e.created_at
FROM (SELECT COUNT(*) AS total FROM eligible) t
LEFT JOIN eligible e ON e.rn BETWEEN :start_row AND :end_row
ORDER BY e.rn";
/// 刷新令牌轮换语句：以旧 `refresh_token_hash` 作为 CAS 条件原子替换新凭据与过期时间，
/// 并校验会话未撤销、刷新令牌未过期及用户仍处于活跃状态，防止并发重放。
pub const ROTATE_SQL: &str = "UPDATE n_auth_sessions SET access_jti = :access_jti, refresh_token_hash = :refresh_token_hash, access_token_expires_at = CAST(TO_TIMESTAMP_TZ(:access_expires_at, 'YYYY-MM-DD\"T\"HH24:MI:SS.FF3TZH:TZM') AT LOCAL AS TIMESTAMP), refresh_token_expires_at = CAST(TO_TIMESTAMP_TZ(:refresh_expires_at, 'YYYY-MM-DD\"T\"HH24:MI:SS.FF3TZH:TZM') AT LOCAL AS TIMESTAMP), last_refresh_at = CURRENT_TIMESTAMP, last_accessed_at = CURRENT_TIMESTAMP WHERE session_id = :session_id AND user_id = :user_id AND refresh_token_hash = :old_refresh_hash AND revoked_at IS NULL AND refresh_token_expires_at > CURRENT_TIMESTAMP AND EXISTS (SELECT 1 FROM n_users u WHERE u.user_id = n_auth_sessions.user_id AND u.is_active = 1 AND u.status = 'active')";
/// 密码重置第 1 步：原子抢占并作废未过期的一次性重置 OTP（将哈希覆写为哨兵 `'!consumed!'` 且立刻过期），防止重复消费。
pub const RESET_CLAIM_SQL: &str = "UPDATE n_auth_otp_events SET verified_at = CURRENT_TIMESTAMP, expires_at = CURRENT_TIMESTAMP, verification_code_hash = '!consumed!' WHERE account = :account AND otp_type = 'password_reset' AND verification_id = :verification_id AND verification_code_hash = :code_hash AND expires_at > CURRENT_TIMESTAMP";
/// 密码重置第 2 步：按邮箱更新账号的 `password_hash`。
pub const RESET_PASSWORD_SQL: &str =
    "UPDATE n_users SET password_hash = :password_hash WHERE email = :email";
/// 密码重置安全清理：强制撤销该账号所有活跃登录会话。
pub const RESET_REVOKE_SQL: &str = "UPDATE n_auth_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id IN (SELECT user_id FROM n_users WHERE email = :email) AND revoked_at IS NULL";
/// 密码重置安全清理：作废该账号所有尚未消费的 2FA 登录挑战。
pub const RESET_CHALLENGES_SQL: &str = "UPDATE n_auth_two_factor_challenges SET consumed_at = CURRENT_TIMESTAMP WHERE user_id IN (SELECT user_id FROM n_users WHERE email = :email) AND consumed_at IS NULL";
/// 密码重置安全清理：吊销该账号所有 2FA 受信任设备，要求重新完成双因素验证。
pub const RESET_DEVICES_SQL: &str = "UPDATE n_user_two_factor_trusted_devices SET revoked_at = CURRENT_TIMESTAMP WHERE user_id IN (SELECT user_id FROM n_users WHERE email = :email) AND revoked_at IS NULL";

/// 根据字段更新位掩码返回缓存的 `UPDATE n_users` 静态 SQL。
/// `mask` 的每一位对应 `PROFILE_KEYS`（共 6 个可编辑资料字段，覆盖 0..64 组合），
/// 其中 `birth_date` 支持空值清空或按 `YYYY-MM-DD` 转换为 Oracle `DATE`。
fn profile_update_sql(mask: usize) -> &'static str {
    static QUERIES: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
    &QUERIES.get_or_init(|| (0..64).map(|bits| {
        let clauses = crate::users::self_profile::PROFILE_KEYS.iter().enumerate().filter_map(|(i, key)| {
            if bits & (1 << i) == 0 { return None; }
            Some(if *key == "birth_date" { "birth_date = CASE WHEN :birth_date IS NULL THEN NULL ELSE TO_DATE(:birth_date, 'YYYY-MM-DD') END".to_owned() } else { format!("{key} = :{key}") })
        }).collect::<Vec<_>>().join(", ");
        format!("UPDATE n_users SET {clauses} WHERE user_id = :user_id")
    }).collect())[mask]
}
/// 公开用户资料查询语句：联合用户设置计算 90 秒窗口在线状态（关闭在线可见时同时隐藏 `last_seen_at`），
/// 并通过 `fn_get_user_relationship` 计算访问者与目标用户的社交关系。
pub const PUBLIC_PROFILE_SQL: &str = "SELECT u.user_id,u.username,u.avatar_url,u.display_name,u.bio,u.location,u.website,u.is_verified,u.followers_count,u.following_count,u.posts_count,u.likes_count,CASE WHEN NVL(us.show_online_status,1)=0 THEN 'hidden' WHEN EXISTS (SELECT 1 FROM n_auth_sessions s WHERE s.user_id=u.user_id AND s.revoked_at IS NULL AND s.last_accessed_at >= CURRENT_TIMESTAMP - NUMTODSINTERVAL(90,'SECOND')) THEN 'online' ELSE 'offline' END AS online_status,CASE WHEN NVL(us.show_online_status,1)=0 THEN NULL ELSE (SELECT MAX(s.last_accessed_at) FROM n_auth_sessions s WHERE s.user_id=u.user_id AND s.revoked_at IS NULL) END AS last_seen_at,fn_get_user_relationship(:viewer_id,u.user_id) AS relation FROM v_user_profile_public u LEFT JOIN n_user_settings us ON us.user_id=u.user_id WHERE u.user_id=:user_id AND u.is_active=1";
/// 单条可见帖子详情查询语句：由 `fn_can_view_post` 兜底鉴权，正文 CLOB 截取前 4000 字符，并附带当前访问者的点赞/收藏状态。
pub const POST_DETAIL_SQL: &str = "SELECT v.post_id,v.author_id,DBMS_LOB.SUBSTR(v.content,4000,1) AS content,v.post_type,v.visibility,v.language,v.location,v.reply_to_post_id,v.repost_of_post_id,v.quoted_post_id,v.likes_count,v.comments_count,v.replies_count,v.retweets_count,v.views_count,v.engagement_score,CASE WHEN EXISTS (SELECT 1 FROM n_post_likes pl WHERE pl.post_id=v.post_id AND pl.user_id=:viewer_id) THEN 1 ELSE 0 END AS is_liked,CASE WHEN EXISTS (SELECT 1 FROM n_post_bookmarks pb WHERE pb.post_id=v.post_id AND pb.user_id=:viewer_id) THEN 1 ELSE 0 END AS is_bookmarked,v.created_at,v.updated_at FROM v_post_feed_item v WHERE fn_can_view_post(:viewer_id,v.post_id)=1 AND v.post_id=:post_id";
/// 按媒体预览特性开关动态选择帖子附件查询语句：
/// 开启预览时使用 `ma.*` 一并拉取 `blurhash` 与变体路径列，关闭时回退到固定基础列以兼容未迁移的库结构。
pub(crate) fn post_media_sql() -> &'static str {
    if crate::media::preview::enabled() {
        "SELECT ma.* FROM n_post_media pm JOIN n_media_assets ma ON ma.media_id=pm.media_id WHERE pm.post_id=:post_id ORDER BY pm.sort_order"
    } else {POST_MEDIA_SQL}
}
/// 未启用预览扩展列时的帖子关联媒体基础查询语句，按 `sort_order` 升序排列。
pub const POST_MEDIA_SQL: &str = "SELECT ma.media_id,ma.media_type,ma.file_name,ma.public_url,ma.file_size,ma.mime_type,ma.width,ma.height,ma.duration,ma.thumbnail_url,ma.alt_text,ma.description,ma.status,ma.created_at FROM n_post_media pm JOIN n_media_assets ma ON ma.media_id=pm.media_id WHERE pm.post_id=:post_id ORDER BY pm.sort_order";
/// 查询帖子关联标签名称列表（按名称升序）。
pub const POST_TAGS_SQL: &str = "SELECT t.name FROM n_post_tags pt JOIN n_tags t ON t.tag_id=pt.tag_id WHERE pt.post_id=:post_id ORDER BY t.name";
/// 查询帖子中 `@` 提及的公开用户信息列表，附带访问者关系并按用户名升序。
pub const POST_MENTIONS_SQL: &str = "SELECT u.user_id,u.username,u.avatar_url,u.display_name,u.bio,u.location,u.website,u.is_verified,u.followers_count,u.following_count,u.posts_count,u.likes_count,fn_get_user_relationship(:viewer_id,u.user_id) AS relation FROM n_post_mentions pm JOIN v_user_profile_public u ON u.user_id=pm.mentioned_user_id WHERE pm.post_id=:post_id ORDER BY u.username";
/// 原子递增帖子浏览量并刷新统计时间戳。
pub const POST_VIEWS_SQL: &str = "UPDATE n_post_stats SET views_count=views_count+1,updated_at=CURRENT_TIMESTAMP WHERE post_id=:post_id";

/// 编译期拼接统一评论可见性作用域的辅助宏。
/// 强制要求：评论与所属帖子均未删除、帖子作者与评论作者均为激活态、访问者对帖子可见（`fn_can_view_post = 1`），
/// 且访问者与评论作者之间不存在任一方向的拉黑记录。
macro_rules! visible_comment_scope_sql {
    ($before:literal $(, $after:literal)?) => {
        concat!(
            $before,
            " FROM n_comments c
              JOIN n_posts p ON p.post_id=c.post_id
              JOIN n_users post_author ON post_author.user_id=p.author_id AND post_author.is_active=1
              JOIN n_users comment_author ON comment_author.user_id=c.user_id AND comment_author.is_active=1
              WHERE c.is_deleted=0 AND p.is_deleted=0
                AND fn_can_view_post(:viewer_id,c.post_id)=1
                AND NOT EXISTS (
                  SELECT 1 FROM n_user_blocks b
                  WHERE (b.user_id=:viewer_id AND b.target_user_id=c.user_id)
                     OR (b.target_user_id=:viewer_id AND b.user_id=c.user_id)
                )"
            $(, $after)?
        )
    };
}

/// 根据帖子列表查询维度返回缓存的 `(总数 SQL, 分页 SQL)` 静态语句对。
/// - 当处于 `all + recommended + 无搜索词` 场景时，转交首页推荐流专用 SQL（`recommended_post_list_sql`）；
/// - 其余场景通过 `OnceLock` 预先展开 `mode(8) × timeline(3) × search(2) × sort(3) × personalize(2)` 全组合缓存。
fn post_list_sql(
    query: &crate::posts::list::PostListQuery,
    authenticated: bool,
    personalize: bool,
) -> (&'static str, &'static str) {
    // 首页推荐时间线且无关键词搜索时使用专用推荐排序与反馈过滤 SQL
    if query.mode == "all" && query.timeline == "recommended" && query.search.is_empty() {
        return recommended_post_list_sql(authenticated, personalize);
    }
    static QUERIES: std::sync::OnceLock<Vec<(String, String)>> = std::sync::OnceLock::new();
    let sql = QUERIES.get_or_init(|| {
        let mut variants = Vec::new();
        for mode in 0..8 {
          for timeline in 0..3 {
            for search in 0..2 {
                for sort in 0..3 {
                    let mut filter = POST_LIST_VISIBILITY.to_owned();
                    if mode == 1 { filter.push_str(" AND v.author_id=:viewer_id"); }
                    if mode == 2 { filter.push_str(" AND EXISTS (SELECT 1 FROM n_post_bookmarks b WHERE b.post_id=v.post_id AND b.user_id=:viewer_id)"); }
                    if mode == 3 { filter.push_str(" AND EXISTS (SELECT 1 FROM n_post_likes l WHERE l.post_id=v.post_id AND l.user_id=:viewer_id)"); }
                    if mode == 4 { filter.push_str(" AND v.author_id=:author_id"); }
                    if mode == 5 { filter.push_str(" AND EXISTS (SELECT 1 FROM n_post_tags pt JOIN n_tags t ON t.tag_id=pt.tag_id WHERE pt.post_id=v.post_id AND t.name_lower=LOWER(:tag_name))"); }
                    if mode == 6 { filter.push_str(" AND v.reply_to_post_id=:target_post_id"); }
                    if mode == 7 { filter.push_str(" AND v.repost_of_post_id=:target_post_id"); }
                    append_post_list_conditions(&mut filter, timeline, search == 1);
                    // 「我点赞的帖子」(mode == 3) 在非热门排序下按当前用户的点赞时间排序，而非帖子发布时间
                    let order = if mode == 3 && sort != 2 {
                        if sort == 1 { "(SELECT MAX(l.created_at) FROM n_post_likes l WHERE l.post_id=v.post_id AND l.user_id=:viewer_id) ASC" }
                        else { "(SELECT MAX(l.created_at) FROM n_post_likes l WHERE l.post_id=v.post_id AND l.user_id=:viewer_id) DESC" }
                    } else { match sort { 1 => "v.created_at ASC", 2 => "v.engagement_score DESC,v.created_at DESC", _ => "v.created_at DESC" } };
                    // 每个基础组合连续存放两条：偶数槽位为未启用推荐反馈，奇数槽位为叠加个性化反馈过滤与排序
                    variants.push(post_list_queries(&filter, order));
                    let feedback = crate::recommendation_feedback::feedback_sql();
                    let personalized = format!("{filter} {}", feedback.feed_filter);
                    let ranked = format!("{}, {order}", feedback.feed_order);
                    variants.push(post_list_queries(&personalized, &ranked));
                }
            }
          }
        }
        variants
    });
    let timeline = match query.timeline.as_str() {
        "following" => 1,
        "mentions" => 2,
        _ => 0,
    };
    let search = usize::from(!query.search.is_empty());
    let sort = match query.sort.as_str() {
        "oldest" => 1,
        "popular" => 2,
        _ => 0,
    };
    let mode = match query.mode.as_str() {
        "me" => 1,
        "bookmarks" => 2,
        "likes" => 3,
        "user" => 4,
        "tag" => 5,
        "replies" => 6,
        "retweets" => 7,
        _ => 0,
    };
    // 索引与初始化四层循环顺序 (mode, timeline, search, sort, personalize) 严格一一对应
    let index = (mode * 18 + timeline * 6 + search * 3 + sort) * 2 + usize::from(personalize);
    let (count, page) = &sql[index];
    (count, page)
}

/// 向帖子列表 `WHERE` 子句追加时间线范围（1=关注的人、2=提及我的）及正文/地点/标签模糊搜索条件。
pub(crate) fn append_post_list_conditions(filter: &mut String, timeline: usize, search: bool) {
    if timeline == 1 { filter.push_str(" AND EXISTS (SELECT 1 FROM n_user_follows f WHERE f.follower_id=:viewer_id AND f.following_id=v.author_id AND f.status='active')"); }
    if timeline == 2 { filter.push_str(" AND EXISTS (SELECT 1 FROM n_post_mentions pm WHERE pm.post_id=v.post_id AND pm.mentioned_user_id=:viewer_id)"); }
    if search { filter.push_str(" AND (LOWER(DBMS_LOB.SUBSTR(v.content,4000,1)) LIKE :q OR LOWER(NVL(v.location,'')) LIKE :q OR EXISTS (SELECT 1 FROM n_post_tags pt JOIN n_tags t ON t.tag_id=pt.tag_id WHERE pt.post_id=v.post_id AND t.name_lower LIKE :tag_q))"); }
}
/// 帖子列表查询的基础可见性过滤前缀。
const POST_LIST_VISIBILITY: &str = " WHERE fn_can_view_post(:viewer_id,v.post_id)=1";

/// 复用 `POST_DETAIL_SQL` 的投影列定义，根据过滤与排序子句构造配对的总数统计 SQL 与 `ROW_NUMBER()` 分页 SQL。
fn post_list_queries(filter: &str, order: &str) -> (String, String) {
    let columns = POST_DETAIL_SQL
        .split_once(" FROM v_post_feed_item v WHERE ")
        .expect("fixed SQL")
        .0;
    (
        format!("SELECT COUNT(*) AS total FROM v_post_feed_item v{filter}"),
        format!("SELECT * FROM ({columns},ROW_NUMBER() OVER (ORDER BY {order}) AS rn FROM v_post_feed_item v{filter}) WHERE rn BETWEEN :start_row AND :end_row"),
    )
}

/// 返回首页推荐流的 3 种缓存 SQL 变体：
/// - 槽位 0（游客）：仅按时效性排序；
/// - 槽位 1（已登录未启用反馈）：按综合推荐得分与时效排序；
/// - 槽位 2（已登录且启用推荐反馈）：先过滤负反馈内容，再叠加反馈权重与推荐得分排序。
fn recommended_post_list_sql(authenticated: bool, personalize: bool) -> (&'static str, &'static str) {
    static QUERIES: std::sync::OnceLock<[(String, String); 3]> = std::sync::OnceLock::new();
    let variants = QUERIES.get_or_init(|| {
        let feed = crate::home_feed::sql();
        let feedback = crate::recommendation_feedback::feedback_sql();
        let recency = &feed.recommendation_recency;
        let ranked = format!("({}) DESC, {recency}", feed.recommendation_score);
        [
            post_list_queries(POST_LIST_VISIBILITY, recency),
            post_list_queries(POST_LIST_VISIBILITY, &ranked),
            post_list_queries(
                &format!("{POST_LIST_VISIBILITY} {}", feedback.feed_filter),
                &format!("{}, {ranked}", feedback.feed_order),
            ),
        ]
    });
    let index = if authenticated {
        1 + usize::from(personalize)
    } else {
        0
    };
    let (count, page) = &variants[index];
    (count, page)
}
/// 会话与业务仓储的底层执行器抽象。
/// 将 `OracleSessions<E>` 的领域查询与业务编排同具体 `OraclePool` 解耦，
/// 以便单元测试通过轻量替身按需覆盖目标方法：
/// - 大多数领域事务方法默认返回 `Err(SessionStoreError)`，未覆盖即显式失败；
/// - `read_attached_post_polls` 与 `read_attached_post_markdown` 默认返回等长 `None` 列表，
///   使不涉及投票/Markdown 扩展表的帖子读取测试无需额外桩实现；
/// - 仅底层 `execute` 与 `preflight` 为必须实现的核心原语。
pub trait SessionExecutor: Send + Sync {
    // --- 第三方登录、通行密钥与个人 AI 提供商 ---

    /// 执行 GitHub OAuth 绑定、登录或状态查询事务。
    fn github_oauth(
        &self,
        _operation: crate::auth::github_oauth::Operation,
    ) -> StoreFuture<'_, crate::auth::github_oauth::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }

    /// 执行 WebAuthn / Passkey 凭据注册、认证与管理事务。
    fn passkey(
        &self,
        _operation: crate::auth::passkey::Operation,
    ) -> StoreFuture<'_, crate::auth::passkey::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 读取或变更指定用户的个人 AI 模型提供商配置。
    fn personal_ai_provider(
        &self,
        _user: u64,
        _operation: crate::ai::user_provider::Operation,
    ) -> StoreFuture<'_, Result<Option<crate::ai::user_provider::Record>, crate::ai::user_provider::Error>> {
        Box::pin(async { Err(SessionStoreError) })
    }

    // --- 推荐反馈、封禁到期恢复与受控评论写入 ---

    /// 持久化用户对推荐流的负反馈或偏好调整记录。
    fn write_recommendation_feedback(
        &self,
        _actor: u64,
        _input: crate::recommendation_feedback::FeedbackInput,
    ) -> StoreFuture<'_, crate::recommendation_feedback::FeedbackOutcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 检查并自动解除指定用户已过期的临时封禁状态。
    fn restore_expired_ban(&self, _user: u64) -> StoreFuture<'_, ()> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 在单事务内先校验 `actor` 的发帖/评论风控策略，再执行评论插入；
    /// 返回 `Ok(None)` 表示策略禁止发布，`Ok(Some(n))` 表示受影响行数。
    fn insert_post_comment(
        &self,
        _actor: i64,
        _sql: &'static str,
        _binds: BindMap,
    ) -> StoreFuture<'_, Option<u64>> {
        Box::pin(async { Err(SessionStoreError) })
    }

    // --- 内容与用户审核管理 ---

    /// 执行管理员对目标用户的处置操作（封禁、禁言、解封等）。
    fn moderate_user(
        &self,
        _viewer: u64,
        _input: crate::moderation::user_actions::Input,
        _storage: crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'_, crate::moderation::user_actions::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 执行管理员对帖子的批量或单条审核处置操作。
    fn moderate_posts(
        &self,
        _viewer: u64,
        _input: crate::moderation::post_actions::Input,
        _storage: crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'_, crate::moderation::post_actions::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 批量拉取待审内容的情感分析采样文本。
    fn moderation_sentiment_samples(
        &self,
        _viewer: u64,
        _ids: Vec<i64>,
    ) -> StoreFuture<'_, Vec<crate::moderation::content_queue::SentimentSample>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 按筛选条件分页查询内容审核队列及总数。
    fn moderation_content(
        &self,
        _viewer: u64,
        _filters: crate::moderation::content_queue::Filters,
    ) -> StoreFuture<'_, (Vec<serde_json::Value>, i64)> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 按筛选条件分页查询用户审核队列及总数。
    fn moderation_users(
        &self,
        _filters: crate::moderation::user_queue::Filters,
    ) -> StoreFuture<'_, (Vec<serde_json::Value>, i64)> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 读取或操作审核仪表盘统计与概览数据。
    fn moderation_dashboard(
        &self,
        _actor: u64,
        _operation: crate::moderation::dashboard::Operation,
    ) -> StoreFuture<'_, serde_json::Value> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 执行举报提交、查询与审核流转操作。
    fn moderation_report(
        &self,
        _viewer: u64,
        _operation: crate::moderation::reports::Operation,
    ) -> StoreFuture<'_, crate::moderation::reports::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 执行封禁/处罚申诉的提交、查询与裁决操作。
    fn moderation_appeal(
        &self,
        _viewer: u64,
        _operation: crate::moderation::appeals::Operation,
    ) -> StoreFuture<'_, crate::moderation::appeals::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }

    // --- 账号声明、社交关系与受保护登录写入 ---

    /// 写入或更新目标账号的公告/声明记录。
    fn write_account_statement(
        &self,
        _actor: u64,
        _target: u64,
        _write: crate::users::statements::StatementWrite,
    ) -> StoreFuture<'_, crate::users::statements::WriteOutcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 事务性创建或取消 `actor` 对 `target` 的关注关系并同步计数。
    fn write_user_follow(
        &self,
        _actor: u64,
        _target: u64,
        _remove: bool,
    ) -> StoreFuture<'_, crate::users::follow::FollowOutcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 事务性写入或移除用户拉黑/屏蔽关系（屏蔽可携带可选过期时间 `expiry`）。
    fn write_user_visibility(
        &self,
        _actor: u64,
        _target: u64,
        _kind: crate::users::visibility::Kind,
        _remove: bool,
        _expiry: Option<String>,
    ) -> StoreFuture<'_, bool> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 在单事务内校验已验证的密码哈希与可选 2FA 密钥未被并发篡改，
    /// 依次执行 `prerequisites` 前置语句和主写入语句 `write`，并依据设备指纹返回历史登录研判结果。
    fn guarded_login_write(
        &self,
        _user: u64,
        _verified_hash: String,
        _write: (&'static str, BindMap),
        _expected_factor: Option<crate::auth::login::EncryptedSecret>,
        _prerequisites: Vec<(&'static str, BindMap)>,
        _fingerprint: Option<String>,
    ) -> StoreFuture<'_, Option<crate::auth::login::LoginHistory>> {
        Box::pin(async { Err(SessionStoreError) })
    }

    // --- 群组邀请、账号注册与群组管理/内容/成员 ---

    /// 接受或拒绝指定群组邀请。
    fn respond_group_invite(
        &self,
        _viewer: u64,
        _invite: u64,
        _accept: bool,
    ) -> StoreFuture<'_, crate::group_invite_response::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 创建群组邀请记录。
    fn create_group_invite(
        &self,
        _viewer: u64,
        _group: u64,
        _input: crate::group_invite_create::Input,
    ) -> StoreFuture<'_, crate::group_invite_create::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 查询当前用户相关或指定群组的邀请列表。
    fn read_group_invites<'a>(
        &'a self,
        _viewer: u64,
        _request: crate::group_invite_reads::Request,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_invite_reads::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 在单事务内消费注册 OTP 并插入新用户记录与默认配置。
    fn registration_insert<'a>(
        &'a self,
        _record: &'a crate::auth::registration::RegistrationRecord,
        _verification_id: &'a str,
    ) -> StoreFuture<'a, crate::auth::registration::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 执行群组管理操作（角色变更、成员移除、禁言、置顶等）。
    fn group_administration<'a>(
        &'a self,
        _viewer: u64,
        _group: u64,
        _operation: crate::group_admin::Operation,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_admin::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 写入、编辑或删除群组帖子下的评论。
    fn write_group_comment<'a>(
        &'a self,
        _actor: u64,
        _input: crate::group_comment_write::Request,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_comment_write::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 发布、编辑或删除群组帖子。
    fn write_group_post<'a>(
        &'a self,
        _actor: u64,
        _input: crate::group_post_write::Request,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_post_write::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 读取群组内的帖子列表、详情或评论内容。
    fn read_group_content<'a>(
        &'a self,
        _viewer: u64,
        _request: crate::group_content::Request,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_content::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 分页聚合用户已加入群组的最新动态流。
    fn read_group_activity<'a>(
        &'a self,
        _viewer: u64,
        _page: crate::auth::session_list::SessionPage,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_content::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 创建新群组并初始化群主成员记录及默认聊天频道。
    fn create_group<'a>(
        &'a self,
        _actor: u64,
        _input: crate::group_settings::Patch,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, Option<serde_json::Value>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 按补丁更新群组名称、简介、头像、可见性等设置。
    fn patch_group_settings<'a>(
        &'a self,
        _viewer: u64,
        _group: u64,
        _patch: crate::group_settings::Patch,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_settings::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 解散群组（仅群主可执行）。
    fn dissolve_group(
        &self,
        _actor: u64,
        _group: u64,
    ) -> StoreFuture<'_, crate::group_dissolution::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 将群主所有权原子转让给目标活跃成员。
    fn transfer_group_ownership(
        &self,
        _actor: u64,
        _group: u64,
        _target: u64,
    ) -> StoreFuture<'_, crate::group_ownership::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 审批或拒绝用户的入群申请。
    fn manage_group_admission(
        &self,
        _viewer: u64,
        _group: u64,
        _target: u64,
        _action: crate::group_member_admission::Action,
    ) -> StoreFuture<'_, crate::group_member_admission::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 分页查询群组成员列表（含角色与状态筛选）。
    fn list_group_members<'a>(
        &'a self,
        _viewer: u64,
        _group: u64,
        _request: crate::group_member_list::Request,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_member_list::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 处理用户主动加入、申请加入或退出群组的成员状态变更。
    fn change_group_membership(
        &self,
        _user: u64,
        _group: u64,
        _change: crate::group_membership::Change,
    ) -> StoreFuture<'_, crate::group_membership::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 按发现/已加入等维度分页查询群组列表。
    fn list_groups<'a>(
        &'a self,
        _viewer: u64,
        _request: crate::group_list::Request,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_list::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 按群组 ID 或 slug 读取群组详情与访问者成员身份。
    fn group_detail<'a>(
        &'a self,
        _viewer: u64,
        _key: crate::group_detail::GroupLookup,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_detail::GroupDetail> {
        Box::pin(async { Err(SessionStoreError) })
    }

    // --- 群组频道聊天 ---

    /// 列出指定群组聊天可见成员（需满足群组访问权限）。
    fn list_chat_members<'a>(
        &'a self,
        _user: u64,
        _group: u64,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, Option<Vec<serde_json::Value>>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 编辑、撤回/删除或表态修改频道聊天消息。
    fn mutate_chat_message<'a>(
        &'a self,
        _user: u64,
        _id: u64,
        _change: crate::chat_message_mutation::Change,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::chat_message_mutation::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 向指定群聊频道发送新消息（含附件/引用校验）。
    fn send_chat_message<'a>(
        &'a self,
        _user: u64,
        _channel: u64,
        _input: crate::chat_message_send::Input,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::chat_message_send::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 分页或按关键词检索频道历史消息，并在适当时推进已读游标。
    fn list_chat_messages<'a>(
        &'a self,
        _user: u64,
        _channel: u64,
        _page: crate::auth::session_list::SessionPage,
        _search: crate::chat_message_search::Search,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::chat_message_history::History> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 变更聊天频道状态（如静音/归档/已读标记等）。
    fn set_chat_channel_status(
        &self,
        _user: u64,
        _channel: u64,
        _operation: crate::chat_channel_status::Operation,
    ) -> StoreFuture<'_, crate::chat_channel_status::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 创建、更新或删除群组聊天频道。
    fn write_chat_channel(
        &self,
        _user: u64,
        _id: u64,
        _change: crate::chat_channel_write::Change,
    ) -> StoreFuture<'_, Option<serde_json::Value>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 分页列出当前用户参与的群聊列表及未读概览。
    fn list_chat_groups(
        &self,
        _viewer: u64,
        _page: crate::auth::session_list::SessionPage,
    ) -> StoreFuture<'_, (Vec<serde_json::Value>, u64)> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 列出用户在指定群组中可见的聊天频道列表。
    fn list_chat_channels(
        &self,
        _user: u64,
        _group: u64,
    ) -> StoreFuture<'_, Option<Vec<serde_json::Value>>> {
        Box::pin(async { Err(SessionStoreError) })
    }

    // --- 一对一私信 ---

    /// 分页查询用户的私信会话列表（`conversation > 0` 时可定向拉取单条会话）。
    fn list_direct_conversations<'a>(
        &'a self,
        _viewer: u64,
        _conversation: u64,
        _page: crate::auth::session_list::SessionPage,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, (Vec<serde_json::Value>, u64)> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 查找或创建 `viewer` 与 `target` 之间的唯一私信会话（校验拉黑与私信隐私设置）。
    fn create_direct_conversation<'a>(
        &'a self,
        _viewer: u64,
        _target: u64,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::direct_conversations::ConversationCreation> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 发送支持附件、引用回复等扩展能力的私信消息。
    fn send_direct_message_with_extras<'a>(
        &'a self,
        _sender: u64,
        _conversation: u64,
        _input: crate::direct_send::Input,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::direct_send::DirectSend> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 执行私信消息的扩展操作（如表情回应、编辑等）。
    fn direct_message_extras(
        &self,
        _viewer: u64,
        _conversation: u64,
        _message: u64,
        _operation: crate::direct_extras::Operation,
    ) -> StoreFuture<'_, crate::direct_extras::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 软删除/撤回指定的私信消息。
    fn delete_direct_message(
        &self,
        _user: u64,
        _conversation: u64,
        _message: u64,
    ) -> StoreFuture<'_, crate::direct_delete::DirectDelete> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 分页或按关键词读取私信会话历史消息，可选在事务内顺带标记已读。
    fn list_direct_history(
        &self,
        _viewer: u64,
        _conversation: u64,
        _page: crate::auth::session_list::SessionPage,
        _mark_read: bool,
        _search: crate::chat_message_search::Search,
    ) -> StoreFuture<'_, crate::direct_history::DirectHistory> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 读取或推进私信会话的已读回执游标 `cursor`。
    fn direct_read_status(&self, _user: u64, _conversation: u64, _cursor: Option<u64>) -> StoreFuture<'_, crate::direct_read::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }

    // --- 安全凭据、账号生命周期、AI 对话与用户设置 ---

    /// 原子执行双因素认证（TOTP 启用/关闭、恢复码重生、受信任设备吊销）变更。
    fn apply_factor_mutation<'a>(
        &'a self,
        _user: u64,
        _m: &'a crate::auth::factor_management::FactorMutation,
    ) -> StoreFuture<'a, crate::auth::factor_management::FactorOutcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 在单事务内校验密码并执行账号注销脱敏与全量会话吊销。
    fn delete_account_atomic<'a>(
        &'a self,
        _user: u64,
        _old: &'a str,
        _new: &'a str,
    ) -> StoreFuture<'a, bool> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 在单事务内消费邮箱变更 OTP 并原子更新绑定邮箱。
    fn change_email_atomic<'a>(
        &'a self,
        _user: u64,
        _email: &'a str,
        _id: &'a str,
        _hash: &'a str,
    ) -> StoreFuture<'a, crate::users::email_change::EmailChange> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 执行 AI 助手对话的创建、消息追加、列表与删除事务。
    fn ai_conversation(
        &self,
        _user: u64,
        _operation: crate::ai::conversation_store::AiOperation,
        _policy: crate::ai::conversation_store::ModerationPolicy,
    ) -> StoreFuture<'_, Result<serde_json::Value, crate::ai::conversation_store::Error>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 事务性应用用户偏好设置补丁并返回最新完整设置。
    fn patch_user_settings<'a>(
        &'a self,
        _user: u64,
        _patch: &'a crate::users::settings_patch::SettingsPatch,
    ) -> StoreFuture<'a, crate::users::settings_read::SettingsRead> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 读取指定用户的偏好与通知设置（缺失时由底层补齐默认值）。
    fn get_user_settings(
        &self,
        _user: u64,
    ) -> StoreFuture<'_, crate::users::settings_read::SettingsRead> {
        Box::pin(async { Err(SessionStoreError) })
    }

    // --- 媒体上传、帖子事务、投票/Markdown/草稿/置顶与密码重置 ---

    /// 原子登记已上传媒体资产元数据，并按访问策略输出标准化媒体 JSON。
    fn create_media_atomic<'a>(
        &'a self,
        _input: &'a crate::media::upload_transaction::MediaUpload,
        _policy: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::media::upload_transaction::MediaUploadOutcome<serde_json::Value>>
    {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 原子写入新头像媒体记录并更新 `n_users.avatar_url`。
    fn replace_user_avatar(
        &self,
        _input: crate::users::avatar::AvatarUpload,
    ) -> StoreFuture<'_, crate::media::upload_transaction::MediaUploadOutcome<i64>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 事务性更新帖子正文、可见性、标签、提及与附件关联。
    fn update_post_atomic<'a>(
        &'a self,
        _actor: u64,
        _id: u64,
        _input: &'a crate::posts::update_request::PostUpdateInput,
    ) -> StoreFuture<'a, crate::posts::update_transaction::PostUpdate> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 事务性创建帖子并同步统计行、附件、标签、提及、投票与 Markdown 扩展记录。
    fn create_post_atomic<'a>(
        &'a self,
        _actor: u64,
        _input: &'a crate::posts::create_request::PostCreateInput,
    ) -> StoreFuture<'a, crate::posts::create_transaction::PostCreation> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 批量读取指定帖子 ID 列表挂载的投票详情（按输入顺序对齐）；
    /// 默认返回等长 `None` 切片以便不涉及投票表的轻量测试替身直接复用。
    fn read_attached_post_polls(
        &self,
        _viewer: Option<u64>,
        ids: Vec<u64>,
    ) -> StoreFuture<'_, crate::posts::polls::History> {
        Box::pin(async move {
            Ok(crate::posts::polls::History::Ready(ids.into_iter().map(|_| None).collect()))
        })
    }
    /// 批量读取指定帖子 ID 列表挂载的 Markdown 富文本扩展（按输入顺序对齐）；
    /// 默认返回等长 `None` 切片以便不涉及 Markdown 表的轻量测试替身直接复用。
    fn read_attached_post_markdown(
        &self,
        ids: Vec<u64>,
    ) -> StoreFuture<'_, crate::posts::markdown::History> {
        Box::pin(async move {
            Ok(crate::posts::markdown::History::Ready(ids.into_iter().map(|_| None).collect()))
        })
    }
    /// 执行帖子投票读取或投票提交事务。
    fn post_poll(
        &self,
        _viewer: Option<u64>,
        _target: crate::posts::polls::Target,
        _operation: crate::posts::polls::Operation,
    ) -> StoreFuture<'_, crate::posts::polls::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 执行帖子草稿的保存、列出、读取与删除事务。
    fn post_draft<'a>(
        &'a self,
        _owner: u64,
        _operation: crate::posts::draft_store::Operation,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::posts::draft_store::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 读取或变更用户主页置顶帖子。
    fn profile_pin(
        &self,
        _actor: u64,
        _operation: crate::users::profile_pin::Operation,
    ) -> StoreFuture<'_, crate::users::profile_pin::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 在单事务内抢占重置 OTP、更新密码哈希并吊销该账号全部会话、2FA 挑战与受信任设备。
    fn reset_password_atomic<'a>(
        &'a self,
        _email: &'a str,
        _id: &'a str,
        _otp_hash: &'a str,
        _new_hash: &'a str,
    ) -> StoreFuture<'a, u64> {
        Box::pin(async { Err(SessionStoreError) })
    }

    // --- 底层 SQL 执行、私有媒体/视觉识别与启动就绪探针 ---

    /// 执行单条写 SQL（DML）并返回受影响行数（必须由具体执行器实现）。
    fn execute(&self, sql: &'static str, binds: BindMap) -> StoreFuture<'_, u64>;
    /// 事务性校验所有权并删除指定媒体资产记录。
    fn delete_media_atomic(
        &self,
        _user: u64,
        _id: f64,
    ) -> StoreFuture<'_, crate::media::delete::MediaDeleteOutcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 鉴权并查询私有媒体的底层存储定位信息。
    fn lookup_private_media(
        &self,
        _viewer_id: i64,
        _media_id: i64,
    ) -> StoreFuture<'_, crate::media::private_read::Lookup> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 查询归属当前用户的图片媒体元数据，供 AI 视觉识别/替代文本生成使用。
    fn owned_vision_image(&self, _viewer: i64, _media_id: i64) -> StoreFuture<'_, Option<crate::media::vision::Asset>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 校验所有权并更新指定媒体的 `alt_text` 无障碍描述。
    fn update_media_alt_text(&self, _viewer: i64, _media_id: i64, _alt: Option<String>) -> StoreFuture<'_, crate::media::vision::AltTextUpdate> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 执行启动期零行或结构预检 SQL（必须由具体执行器实现）。
    fn preflight(&self, sql: &'static str) -> StoreFuture<'_, ()>;
    /// 校验媒体预览扩展列（`blurhash` / 变体路径列）是否已迁移就绪。
    fn preflight_media_preview_columns(&self) -> StoreFuture<'_, ()> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 执行只读查询 SQL 并返回结果行列表。
    fn query(&self, _sql: &'static str, _binds: BindMap) -> StoreFuture<'_, Vec<DbRow>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 采集媒体功能相关表结构的就绪度快照。
    fn media_readiness_snapshot(&self) -> StoreFuture<'_, serde_json::Value> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 采集用户设置功能相关表结构的就绪度快照。
    fn user_settings_readiness_snapshot(&self) -> StoreFuture<'_, serde_json::Value> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 采集双因素认证与核心会话表结构的就绪度快照。
    fn readiness_snapshot(&self) -> StoreFuture<'_, serde_json::Value> {
        Box::pin(async { Err(SessionStoreError) })
    }
}
/// 基于 `SessionExecutor` 的 Oracle 仓储门面结构体，向上层提供完整的 `SessionRepository` 契约实现。
pub struct OracleSessions<E> {
    /// 底层 SQL 与事务执行器（生产环境为 `OraclePool`，测试环境可替换为内存桩）。
    pub executor: E,
}
/// 持久化站内通知的输入载体。
pub struct NotificationInput<'a> {
    /// 通知接收方用户 ID（为 0 或与 `actor_id` 相同时会被静默忽略）。
    pub user_id: u64,
    /// 触发该通知的操作者用户 ID（系统告警等无触发者场景为 `None`）。
    pub actor_id: Option<u64>,
    /// 通知分类标识（如 `like`、`comment`、`follow`、`login_alert`），用于匹配用户偏好开关。
    pub kind: &'a str,
    /// 通知标题。
    pub title: &'a str,
    /// 通知正文摘要。
    pub message: &'a str,
    /// 关联业务资源类型（如 `post`、`comment`、`user`、`auth_session`）。
    pub resource_type: Option<&'a str>,
    /// 关联业务资源主键 ID。
    pub resource_id: Option<u64>,
    /// 通知优先级（如 `normal`、`high`）。
    pub priority: &'a str,
    /// 可选的序列化 JSON 元数据字符串，写入 CLOB 列 `metadata_json`。
    pub metadata_json: Option<&'a str>,
}
/// 通知入库成功后的最小回执，供上层决定是否触发实时推送。
#[derive(Debug, PartialEq, Eq)]
pub struct StoredNotification {
    /// Oracle 序列 `seq_notification_id` 分配的通知主键。
    pub id: u64,
    /// 接收方在 `n_user_settings` 中的推送通知总开关状态。
    pub push_enabled: bool,
}

/// 将 `n_notifications` 查询行转换为对外 JSON 结构。
/// `metadata_json` 采用三级回退解析：
/// 1. 优先反序列化为标准 `serde_json::Value`；
/// 2. 若反序列化受限但本身仍是合法原始 JSON（`RawValue` 校验通过），则置 `metadata` 为 `null`
///    并把原文暂存到 `RAW_METADATA_KEY`，由事件序列化层原样透出；
/// 3. 否则回退为普通 JSON 字符串，避免脏数据导致整条通知列表读取失败。
fn map_notification_row(row: &DbRow) -> serde_json::Value {
    let actor = if row
        .get("ACTOR_ID")
        .is_none_or(|v| matches!(v, DbValue::Null))
    {
        serde_json::Value::Null
    } else {
        serde_json::json!(row_number(row, "ACTOR_ID"))
    };
    let mut raw_metadata = None;
    let metadata = nullable_text(row, "METADATA_JSON")
        .map(|s| match serde_json::from_str(&s) {
            Ok(value) => value,
            Err(_) if serde_json::value::RawValue::from_string(s.clone()).is_ok() => {
                raw_metadata = Some(s);
                serde_json::Value::Null
            }
            Err(_) => serde_json::Value::String(s),
        })
        .unwrap_or(serde_json::Value::Null);
    let mut result = serde_json::json!({"notification_id":row_number(row,"NOTIFICATION_ID"),"actor_id":actor,"type":row_text(row,"TYPE"),"title":row_text(row,"TITLE"),"message":row_text(row,"MESSAGE"),"resource_type":nullable_text(row,"RESOURCE_TYPE"),"resource_id":nullable_number(row,"RESOURCE_ID"),"priority":row_text(row,"PRIORITY"),"is_read":row_number(row,"IS_READ"),"read_at":nullable_text(row,"READ_AT").map(|s|profile_date(&s)),"deleted_at":nullable_text(row,"DELETED_AT").map(|s|profile_date(&s)),"metadata":metadata,"created_at":nullable_text(row,"CREATED_AT").map(|s|profile_date(&s)).unwrap_or_default()});
    if let Some(raw) = raw_metadata {
        result[crate::notification_events::RAW_METADATA_KEY] = serde_json::Value::String(raw);
    }
    result
}
impl<E: SessionExecutor> OracleSessions<E> {
    /// 启动期校验 `n_auth_sessions` 会话表的核心列结构是否完备。
    pub async fn preflight(&self) -> Result<(), SessionStoreError> {
        self.executor.preflight(PREFLIGHT_SQL).await
    }

    /// 执行登录账号查询并在命中已到期临时封禁时惰性解封。
    /// 若账号当前处于 `suspended` 且 `is_active = 0`，先调用 `restore_expired_ban` 尝试恢复，
    /// 再重新执行同一查询以获取最新账号状态，避免用户因封禁已过但未后台扫描而无法登录。
    async fn read_login_account(
        &self,
        statement: &'static str,
        binds: BindMap,
    ) -> Result<Option<crate::auth::login::LoginAccount>, SessionStoreError> {
        let mut rows = self.executor.query(statement, binds.clone()).await?;
        // 惰性解封分支：仅当账号表现为停用封禁态时触发到期检查并重读最新状态
        if let Some(row) = rows.first().filter(|row| {
            row_text(row, "STATUS") == "suspended" && row_number(row, "IS_ACTIVE") == 0
        }) {
            self.executor.restore_expired_ban(row_id(row, "USER_ID")?).await?;
            rows = self.executor.query(statement, binds).await?;
        }
        rows.first()
            .map(|r| {
                Ok(crate::auth::login::LoginAccount {
                    user_id: row_id(r, "USER_ID")?,
                    username: row_text(r, "USERNAME"),
                    password_hash: row_text(r, "PASSWORD_HASH"),
                    status: row_text(r, "STATUS"),
                    active: row_number(r, "IS_ACTIVE") == 1,
                })
            })
            .transpose()
    }

    /// 读取未删除评论正文的前 4000 字符并格式化为通知元数据可用的 JSON 摘要字面量。
    async fn comment_notification_excerpt(&self, id: i64) -> Result<String, SessionStoreError> {
        let rows=self.executor.query(
            "SELECT user_id,post_id,DBMS_LOB.SUBSTR(content,4000,1) AS content FROM n_comments WHERE comment_id=:comment_id AND is_deleted=0",
            BindMap::from([("comment_id".into(),DbValue::I64(id))]),
        ).await?;
        Ok(crate::posts::like::excerpt_json(
            rows.first()
                .and_then(|row| nullable_text(row, "CONTENT"))
                .as_deref(),
        ))
    }

    /// Read only a notification owned by the requested recipient.
    /// 按接收者 `user_id` 与 `notification_id` 联合过滤单条通知，防止越权读取他人通知（`metadata_json` 截取前 4000 字符）。
    pub async fn notification_by_id(
        &self,
        user: u64,
        id: u64,
    ) -> Result<Option<serde_json::Value>, SessionStoreError> {
        let user = i64::try_from(user).map_err(|_| SessionStoreError)?;
        let id = i64::try_from(id).map_err(|_| SessionStoreError)?;
        let rows = self.executor.query(
            "SELECT notification_id,actor_id,type,title,message,resource_type,resource_id,priority,is_read,read_at,deleted_at,DBMS_LOB.SUBSTR(metadata_json,4000,1) AS metadata_json,created_at FROM n_notifications WHERE user_id=:user_id AND notification_id=:notification_id",
            BindMap::from([("user_id".into(), DbValue::I64(user)), ("notification_id".into(), DbValue::I64(id))]),
        ).await?;
        Ok(rows.first().map(map_notification_row))
    }
    /// 校验偏好并持久化一条站内通知。
    /// 关键规则：
    /// 1. 接收者无效（`user_id == 0`）或自己触发给自己（`actor_id == Some(user_id)`）时直接跳过并返回 `Ok(None)`；
    /// 2. 仅当接收者处于激活态且对应通知类型偏好 `is_enabled != 0` 时写入；
    /// 3. 写入成功后广播 `unread_events::owner_changed` 以刷新未读角标，并返回推送开关 `push_enabled`。
    pub async fn store_notification(
        &self,
        n: NotificationInput<'_>,
    ) -> Result<Option<StoredNotification>, SessionStoreError> {
        // 防自通知与空接收者拦截
        if n.user_id == 0 || n.actor_id == Some(n.user_id) {
            return Ok(None);
        }
        let user = i64::try_from(n.user_id).map_err(|_| SessionStoreError)?;
        let actor = n
            .actor_id
            .map(i64::try_from)
            .transpose()
            .map_err(|_| SessionStoreError)?;
        let resource = n
            .resource_id
            .map(i64::try_from)
            .transpose()
            .map_err(|_| SessionStoreError)?;
        // 读取接收者活跃状态、推送总开关及该通知分类的细分偏好（未配置时均默认开启 = 1）
        let mut binds = BindMap::from([("user_id".into(), DbValue::I64(user))]);
        binds.insert("notification_type".into(), DbValue::String(n.kind.into()));
        let rows = self.executor.query("SELECT NVL(us.push_notification_enabled,1) AS push_notification_enabled,NVL(np.is_enabled,1) AS type_enabled FROM n_users u LEFT JOIN n_user_settings us ON us.user_id=u.user_id LEFT JOIN n_notification_preferences np ON np.user_id=u.user_id AND np.notification_type=:notification_type WHERE u.user_id=:user_id AND u.is_active=1",binds).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        if row_number(row, "TYPE_ENABLED") == 0 {
            return Ok(None);
        }
        let push_enabled = row_number(row, "PUSH_NOTIFICATION_ENABLED") != 0;
        // 通过 Oracle 序列预取通知主键后写入 `n_notifications`
        let rows = self
            .executor
            .query(
                "SELECT seq_notification_id.NEXTVAL AS id FROM dual",
                BindMap::new(),
            )
            .await?;
        let id = row_id(rows.first().ok_or(SessionStoreError)?, "ID")?;
        let id_bind = i64::try_from(id).map_err(|_| SessionStoreError)?;
        let binds = BindMap::from([
            ("notification_id".into(), DbValue::I64(id_bind)),
            ("user_id".into(), DbValue::I64(user)),
            (
                "actor_id".into(),
                actor.map(DbValue::I64).unwrap_or(DbValue::Null),
            ),
            ("type".into(), DbValue::String(n.kind.into())),
            ("title".into(), DbValue::String(n.title.into())),
            ("message".into(), DbValue::String(n.message.into())),
            (
                "resource_type".into(),
                n.resource_type
                    .map(|v| DbValue::String(v.into()))
                    .unwrap_or(DbValue::Null),
            ),
            (
                "resource_id".into(),
                resource.map(DbValue::I64).unwrap_or(DbValue::Null),
            ),
            ("priority".into(), DbValue::String(n.priority.into())),
            (
                "metadata_json".into(),
                n.metadata_json
                    .map(|v| DbValue::String(v.into()))
                    .unwrap_or(DbValue::Null),
            ),
        ]);
        self.executor.execute("INSERT INTO n_notifications (notification_id,user_id,actor_id,type,title,message,resource_type,resource_id,priority,metadata_json) VALUES (:notification_id,:user_id,:actor_id,:type,:title,:message,:resource_type,:resource_id,:priority,:metadata_json)",binds).await?;
        // 触发未读汇总实时失效/推送事件
        crate::unread_events::owner_changed(n.user_id);
        Ok(Some(StoredNotification { id, push_enabled }))
    }
}
/// 为 `OracleSessions<E>` 实现完整的 `SessionRepository` 领域仓储契约。
/// - 简单/多步骤原子事务方法直接透传给 `self.executor`；
/// - 含可见性校验、分页空行哨兵过滤、实时推送权限判断、TOCTOU 并发重检与通知拼装的方法在此层编排。
impl<E: SessionExecutor> SessionRepository for OracleSessions<E> {
    // --- 未读汇总、第三方登录与审核管理 ---

    /// 查询指定未读事件受众在游标 `after` 之后的接收者用户 ID 列表。
    fn summary_recipients(
        &self,
        audience: crate::unread_events::Audience,
        after: u64,
    ) -> StoreFuture<'_, Vec<u64>> {
        Box::pin(crate::unread_events::recipients(
            &self.executor,
            audience,
            after,
        ))
    }
    /// 生成指定用户（及可选多账号上下文）的未读通知/私信/群聊角标快照。
    fn unread_summary(&self, viewer: u64, accounts: String) -> StoreFuture<'_, Option<serde_json::Value>> {
        Box::pin(crate::unread_summary::snapshot(&self.executor, viewer, accounts))
    }

    /// 透传执行 GitHub OAuth 事务操作。
    fn github_oauth(
        &self,
        operation: crate::auth::github_oauth::Operation,
    ) -> StoreFuture<'_, crate::auth::github_oauth::Outcome> {
        self.executor.github_oauth(operation)
    }

    /// 透传执行 Passkey/WebAuthn 事务操作。
    fn passkey(
        &self,
        operation: crate::auth::passkey::Operation,
    ) -> StoreFuture<'_, crate::auth::passkey::Outcome> {
        self.executor.passkey(operation)
    }

    /// 按用户 ID 查询登录账号信息；复用 `read_login_account`，命中到期临时封禁时自动触发解封重读。
    fn login_account_by_id(&self, user: u64) -> StoreFuture<'_, Option<crate::auth::login::LoginAccount>> {
        const SQL: &str = "SELECT user_id, username, password_hash, status, is_active FROM n_users WHERE user_id=:user_id";
        Box::pin(self.read_login_account(SQL, user_bind(user)))
    }
    /// 透传执行用户审核处置。
    fn moderate_user(
        &self,
        viewer: u64,
        input: crate::moderation::user_actions::Input,
        storage: crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'_, crate::moderation::user_actions::Outcome> {
        self.executor.moderate_user(viewer, input, storage)
    }
    /// 透传执行帖子审核处置。
    fn moderate_posts(
        &self,
        viewer: u64,
        input: crate::moderation::post_actions::Input,
        storage: crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'_, crate::moderation::post_actions::Outcome> {
        self.executor.moderate_posts(viewer, input, storage)
    }
    /// 透传查询内容审核队列。
    fn moderation_content(
        &self,
        viewer: u64,
        filters: crate::moderation::content_queue::Filters,
    ) -> StoreFuture<'_, (Vec<serde_json::Value>, i64)> {
        self.executor.moderation_content(viewer, filters)
    }
    /// 透传拉取待审内容情感采样样本。
    fn moderation_sentiment_samples(
        &self,
        viewer: u64,
        ids: Vec<i64>,
    ) -> StoreFuture<'_, Vec<crate::moderation::content_queue::SentimentSample>> {
        self.executor.moderation_sentiment_samples(viewer, ids)
    }
    /// 透传执行用户个人 AI 提供商配置操作。
    fn personal_ai_provider(
        &self,
        user: u64,
        operation: crate::ai::user_provider::Operation,
    ) -> StoreFuture<'_, Result<Option<crate::ai::user_provider::Record>, crate::ai::user_provider::Error>> {
        self.executor.personal_ai_provider(user, operation)
    }
    /// 透传查询用户审核队列。
    fn moderation_users(
        &self,
        filters: crate::moderation::user_queue::Filters,
    ) -> StoreFuture<'_, (Vec<serde_json::Value>, i64)> {
        self.executor.moderation_users(filters)
    }
    /// 透传执行审核仪表盘统计操作。
    fn moderation_dashboard(
        &self,
        actor: u64,
        operation: crate::moderation::dashboard::Operation,
    ) -> StoreFuture<'_, serde_json::Value> {
        self.executor.moderation_dashboard(actor, operation)
    }
    /// 透传执行举报处理操作。
    fn moderation_report(
        &self,
        viewer: u64,
        operation: crate::moderation::reports::Operation,
    ) -> StoreFuture<'_, crate::moderation::reports::Outcome> {
        self.executor.moderation_report(viewer, operation)
    }
    /// 透传执行申诉处理操作。
    fn moderation_appeal(
        &self,
        viewer: u64,
        operation: crate::moderation::appeals::Operation,
    ) -> StoreFuture<'_, crate::moderation::appeals::Outcome> {
        self.executor.moderation_appeal(viewer, operation)
    }

    // --- 账号声明、资源导出、AI 运营、用户发现与分析 ---

    /// 查询指定账号的声明记录列表与总数。
    fn account_statements(
        &self,
        actor: u64,
        query: crate::users::statements::StatementQuery,
    ) -> StoreFuture<'_, (Vec<serde_json::Value>, i64)> {
        Box::pin(async move {
            let (sql, binds) = query.bind(actor);
            let rows = self.executor.query(sql, binds).await?;
            Ok(crate::users::statements::map_rows(&rows))
        })
    }
    /// 按资源类型查询当前账号名下的持久化资源行。
    fn account_resources(
        &self,
        actor: u64,
        query: crate::users::account_resources::ResourceQuery,
    ) -> StoreFuture<'_, Vec<DbRow>> {
        let binds = BindMap::from([("user_id".into(), DbValue::I64(actor as i64))]);
        self.executor.query(query.sql(), binds)
    }
    /// 读取 AI 运营面板所需的反馈统计与全局技能配置；
    /// 技能配置表采用 `singleton_id = 1` 单例行，若表未初始化则通过 `unwrap_or_default()` 降级为空列表而不阻断反馈读取。
    fn ai_operations_data(&self) -> StoreFuture<'_, (Vec<DbRow>, Vec<DbRow>)> {
        Box::pin(async {
            let feedback = self.executor.query(crate::ai::operations::feedback_sql(), BindMap::new()).await?;
            let skills = self.executor.query(
                "SELECT generation, enabled_ids FROM n_ai_skill_config WHERE singleton_id = 1",
                BindMap::new(),
            ).await.unwrap_or_default();
            Ok((feedback, skills))
        })
    }
    /// 透传写入账号声明。
    fn write_account_statement(
        &self,
        actor: u64,
        target: u64,
        write: crate::users::statements::StatementWrite,
    ) -> StoreFuture<'_, crate::users::statements::WriteOutcome> {
        self.executor.write_account_statement(actor, target, write)
    }
    /// 执行用户发现/搜索分页查询并转换为公开资料列表。
    /// 单次 CTE `LEFT JOIN` 查询在当前页为空时仍会返回一行携带 `TOTAL` 且 `USER_ID` 为空的占位行，
    /// 因此需用 `row_number(row, "USER_ID") > 0` 剔除占位行。
    fn discover_users(
        &self,
        viewer: u64,
        query: crate::users::discovery::DiscoveryQuery,
    ) -> StoreFuture<'_, (Vec<serde_json::Value>, i64)> {
        Box::pin(async move {
            let (statement, binds) = query.oracle_query(viewer);
            let rows = self.executor.query(statement, binds).await?;
            let total = rows.first().map_or(0, |row| row_number(row, "TOTAL"));
            let items = rows
                .iter()
                .filter(|row| row_number(row, "USER_ID") > 0)
                .map(public_profile_json)
                .collect();
            Ok((items, total))
        })
    }
    /// 透传写入推荐反馈。
    fn write_recommendation_feedback(
        &self,
        actor: u64,
        input: crate::recommendation_feedback::FeedbackInput,
    ) -> StoreFuture<'_, crate::recommendation_feedback::FeedbackOutcome> {
        self.executor.write_recommendation_feedback(actor, input)
    }
    /// 按分析维度执行内容数据分析查询并映射结果。
    fn read_content_analytics(
        &self,
        viewer: u64,
        id: u64,
        kind: crate::content_analytics::AnalyticsKind,
    ) -> StoreFuture<'_, crate::content_analytics::AnalyticsOutcome> {
        Box::pin(async move {
            let (statement, binds) = kind.oracle_query(viewer, id);
            let rows = self.executor.query(statement, binds).await?;
            Ok(kind.map_rows(&rows))
        })
    }

    // --- 帖子点赞者、用户关注与拉黑/屏蔽列表 ---

    /// 分页查询帖子点赞用户列表。
    /// 返回 `Ok(None)` 表示帖子不存在或对 `viewer` 不可见（CTE 前置校验未产出汇总行）；
    /// 当帖子可见但该页无点赞者时，过滤 `LEFT JOIN` 空占位行（`USER_ID <= 0`）并返回 `Some((vec![], total))`。
    fn list_post_likers(
        &self,
        viewer: u64,
        post_id: u64,
        page: crate::auth::session_list::SessionPage,
    ) -> StoreFuture<'_, Option<(Vec<serde_json::Value>, i64)>> {
        Box::pin(async move {
            let binds = BindMap::from([
                ("viewer_id".into(), DbValue::I64(viewer as i64)),
                ("post_id".into(), DbValue::I64(post_id as i64)),
                ("start_row".into(), DbValue::F64(page.start)),
                ("end_row".into(), DbValue::F64(page.end)),
            ]);
            let rows = self
                .executor
                .query(crate::posts::likers::statement(), binds)
                .await?;
            // 无任何返回行说明目标帖子不可见或已被删除
            let Some(first) = rows.first() else {
                return Ok(None);
            };
            let users = rows
                .iter()
                .filter(|row| row_number(row, "USER_ID") > 0)
                .map(public_profile_json)
                .collect();
            Ok(Some((users, row_number(first, "TOTAL"))))
        })
    }
    /// 分页查询目标用户的关注/粉丝列表，剔除 `LEFT JOIN` 空页占位行后映射为公开资料。
    fn list_user_follows(
        &self,
        actor: u64,
        target: u64,
        kind: &'static str,
        page: crate::auth::session_list::SessionPage,
    ) -> StoreFuture<'_, (Vec<serde_json::Value>, i64)> {
        Box::pin(async move {
            let binds = BindMap::from([
                ("viewer_id".into(), DbValue::I64(actor as i64)),
                ("target_id".into(), DbValue::I64(target as i64)),
                ("start_row".into(), DbValue::F64(page.start)),
                ("end_row".into(), DbValue::F64(page.end)),
            ]);
            let rows = self
                .executor
                .query(crate::users::visibility::statement(kind), binds)
                .await?;
            let total = rows.first().map_or(0, |row| row_number(row, "TOTAL"));
            let items = rows
                .iter()
                .filter(|row| row_number(row, "USER_ID") > 0)
                .map(public_profile_json)
                .collect();
            Ok((items, total))
        })
    }
    /// 透传执行关注/取关事务。
    fn write_user_follow(
        &self,
        actor: u64,
        target: u64,
        remove: bool,
    ) -> StoreFuture<'_, crate::users::follow::FollowOutcome> {
        self.executor.write_user_follow(actor, target, remove)
    }
    /// 为新关注事件生成并入库站内通知。
    /// 仅当通知成功入库且接收者开启了实时推送开关（`push_enabled`）时返回 `Some(notification_id)`，供上层触发实时推送。
    fn prepare_follow_notification(&self, actor: u64, target: u64) -> StoreFuture<'_, Option<u64>> {
        Box::pin(async move {
            let rows = self
                .executor
                .query(
                    crate::users::visibility::statement("followActor"),
                    BindMap::from([("actor_id".into(), DbValue::I64(actor as i64))]),
                )
                .await?;
            let name = rows
                .first()
                .and_then(|row| nullable_text(row, "NAME"))
                .unwrap_or_else(|| "有人".into());
            let title = format!("{name} 关注了你");
            let metadata =
                serde_json::json!({"target_user_id":actor,"event":"user_follow"}).to_string();
            let stored = self
                .store_notification(NotificationInput {
                    user_id: target,
                    actor_id: Some(actor),
                    kind: "follow",
                    title: &title,
                    message: "你收到了一个新的关注。",
                    resource_type: Some("user"),
                    resource_id: Some(actor),
                    priority: "normal",
                    metadata_json: Some(&metadata),
                })
                .await?;
            Ok(stored.filter(|row| row.push_enabled).map(|row| row.id))
        })
    }
    /// 分页查询当前用户的拉黑或屏蔽名单；当类型为屏蔽（`Kind::Mutes`）时，在公开资料 JSON 上附加 `expires_at` 到期字段。
    fn list_user_visibility(
        &self,
        viewer: u64,
        kind: crate::users::visibility::Kind,
        page: crate::auth::session_list::SessionPage,
    ) -> StoreFuture<'_, (Vec<serde_json::Value>, i64)> {
        Box::pin(async move {
            let binds = BindMap::from([
                ("viewer_id".into(), DbValue::I64(viewer as i64)),
                ("start_row".into(), DbValue::F64(page.start)),
                ("end_row".into(), DbValue::F64(page.end)),
            ]);
            let rows = self.executor.query(kind.list_statement(), binds).await?;
            let total = rows.first().map_or(0, |row| row_number(row, "TOTAL"));
            let items = rows
                .iter()
                .filter(|row| row_number(row, "USER_ID") > 0)
                .map(|row| {
                    let mut profile = public_profile_json(row);
                    if kind == crate::users::visibility::Kind::Mutes {
                        profile["expires_at"] = nullable_text(row, "EXPIRES_AT").into();
                    }
                    profile
                })
                .collect();
            Ok((items, total))
        })
    }
    /// 透传执行拉黑/屏蔽写入或解除事务。
    fn write_user_visibility(
        &self,
        actor: u64,
        target: u64,
        kind: crate::users::visibility::Kind,
        remove: bool,
        expiry: Option<String>,
    ) -> StoreFuture<'_, bool> {
        self.executor
            .write_user_visibility(actor, target, kind, remove, expiry)
    }

    // --- 群组邀请、内容、成员与群聊透传 ---

    /// 透传响应群组邀请。
    fn respond_group_invite(
        &self,
        viewer: u64,
        invite: u64,
        accept: bool,
    ) -> StoreFuture<'_, crate::group_invite_response::Outcome> {
        self.executor.respond_group_invite(viewer, invite, accept)
    }
    /// 透传创建群组邀请。
    fn create_group_invite(
        &self,
        viewer: u64,
        group: u64,
        input: crate::group_invite_create::Input,
    ) -> StoreFuture<'_, crate::group_invite_create::Outcome> {
        self.executor.create_group_invite(viewer, group, input)
    }
    /// 透传读取群组邀请列表。
    fn read_group_invites<'a>(
        &'a self,
        viewer: u64,
        request: crate::group_invite_reads::Request,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_invite_reads::Outcome> {
        self.executor.read_group_invites(viewer, request, storage)
    }
    /// 透传执行群组管理操作。
    fn group_administration<'a>(
        &'a self,
        viewer: u64,
        group: u64,
        operation: crate::group_admin::Operation,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_admin::Outcome> {
        self.executor
            .group_administration(viewer, group, operation, storage)
    }
    /// 透传写入群组评论。
    fn write_group_comment<'a>(
        &'a self,
        actor: u64,
        input: crate::group_comment_write::Request,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_comment_write::Outcome> {
        self.executor.write_group_comment(actor, input, storage)
    }
    /// 解析群组评论通知的应送达接收者列表。
    fn group_comment_recipients(
        &self,
        actor: u64,
        group: u64,
        post: u64,
        comment: u64,
    ) -> StoreFuture<'_, Vec<crate::group_post_write::Recipient>> {
        Box::pin(crate::group_comment_write::recipients(
            &self.executor,
            actor,
            group,
            post,
            comment,
        ))
    }
    /// 透传写入群组帖子。
    fn write_group_post<'a>(
        &'a self,
        actor: u64,
        input: crate::group_post_write::Request,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_post_write::Outcome> {
        self.executor.write_group_post(actor, input, storage)
    }
    /// 解析群组帖子通知的应送达接收者列表。
    fn group_post_recipients(
        &self,
        actor: u64,
        group: u64,
        post: u64,
    ) -> StoreFuture<'_, Vec<crate::group_post_write::Recipient>> {
        Box::pin(crate::group_post_write::recipients(
            &self.executor,
            actor,
            group,
            post,
        ))
    }
    /// 透传读取群组内容。
    fn read_group_content<'a>(
        &'a self,
        viewer: u64,
        request: crate::group_content::Request,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_content::Outcome> {
        self.executor.read_group_content(viewer, request, storage)
    }
    /// 透传读取已加入群组的综合动态流。
    fn read_group_activity<'a>(
        &'a self,
        viewer: u64,
        page: crate::auth::session_list::SessionPage,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_content::Outcome> {
        self.executor.read_group_activity(viewer, page, storage)
    }
    /// 透传创建群组。
    fn create_group<'a>(
        &'a self,
        actor: u64,
        input: crate::group_settings::Patch,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, Option<serde_json::Value>> {
        self.executor.create_group(actor, input, storage)
    }
    /// 透传更新群组设置。
    fn patch_group_settings<'a>(
        &'a self,
        viewer: u64,
        group: u64,
        patch: crate::group_settings::Patch,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_settings::Outcome> {
        self.executor
            .patch_group_settings(viewer, group, patch, storage)
    }
    /// 透传解散群组。
    fn dissolve_group(
        &self,
        actor: u64,
        group: u64,
    ) -> StoreFuture<'_, crate::group_dissolution::Outcome> {
        self.executor.dissolve_group(actor, group)
    }
    /// 透传群主转让。
    fn transfer_group_ownership(
        &self,
        actor: u64,
        group: u64,
        target: u64,
    ) -> StoreFuture<'_, crate::group_ownership::Outcome> {
        self.executor.transfer_group_ownership(actor, group, target)
    }
    /// 透传审批入群申请。
    fn manage_group_admission(
        &self,
        viewer: u64,
        group: u64,
        target: u64,
        action: crate::group_member_admission::Action,
    ) -> StoreFuture<'_, crate::group_member_admission::Outcome> {
        self.executor
            .manage_group_admission(viewer, group, target, action)
    }
    /// 透传分页查询群组成员。
    fn list_group_members<'a>(
        &'a self,
        viewer: u64,
        group: u64,
        request: crate::group_member_list::Request,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_member_list::Outcome> {
        self.executor
            .list_group_members(viewer, group, request, storage)
    }
    /// 透传用户加入/退群成员关系变更。
    fn change_group_membership(
        &self,
        user: u64,
        group: u64,
        change: crate::group_membership::Change,
    ) -> StoreFuture<'_, crate::group_membership::Outcome> {
        self.executor.change_group_membership(user, group, change)
    }
    /// 透传分页查询群组列表。
    fn list_groups<'a>(
        &'a self,
        viewer: u64,
        request: crate::group_list::Request,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_list::Outcome> {
        self.executor.list_groups(viewer, request, storage)
    }
    /// 透传读取群组详情。
    fn group_detail<'a>(
        &'a self,
        viewer: u64,
        key: crate::group_detail::GroupLookup,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_detail::GroupDetail> {
        self.executor.group_detail(viewer, key, storage)
    }
    /// 透传读取群聊成员列表。
    fn list_chat_members<'a>(
        &'a self,
        user: u64,
        group: u64,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, Option<Vec<serde_json::Value>>> {
        self.executor.list_chat_members(user, group, storage)
    }
    /// 透传修改/撤回/表态群聊消息。
    fn mutate_chat_message<'a>(
        &'a self,
        user: u64,
        id: u64,
        change: crate::chat_message_mutation::Change,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::chat_message_mutation::Outcome> {
        self.executor.mutate_chat_message(user, id, change, storage)
    }
    /// 透传发送群聊消息。
    fn send_chat_message<'a>(
        &'a self,
        user: u64,
        channel: u64,
        input: crate::chat_message_send::Input,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::chat_message_send::Outcome> {
        self.executor
            .send_chat_message(user, channel, input, storage)
    }
    /// 透传查询群聊频道历史消息。
    fn list_chat_messages<'a>(
        &'a self,
        user: u64,
        channel: u64,
        page: crate::auth::session_list::SessionPage,
        search: crate::chat_message_search::Search,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::chat_message_history::History> {
        self.executor
            .list_chat_messages(user, channel, page, search, storage)
    }
    /// 透传更新群聊频道状态。
    fn set_chat_channel_status(
        &self,
        user: u64,
        channel: u64,
        operation: crate::chat_channel_status::Operation,
    ) -> StoreFuture<'_, crate::chat_channel_status::Outcome> {
        self.executor
            .set_chat_channel_status(user, channel, operation)
    }
    /// 透传创建/更新/删除群聊频道。
    fn write_chat_channel(
        &self,
        user: u64,
        id: u64,
        change: crate::chat_channel_write::Change,
    ) -> StoreFuture<'_, Option<serde_json::Value>> {
        self.executor.write_chat_channel(user, id, change)
    }
    /// 透传分页查询用户参与的群聊列表。
    fn list_chat_groups(
        &self,
        viewer: u64,
        page: crate::auth::session_list::SessionPage,
    ) -> StoreFuture<'_, (Vec<serde_json::Value>, u64)> {
        self.executor.list_chat_groups(viewer, page)
    }
    /// 透传列出指定群组的聊天频道。
    fn list_chat_channels(
        &self,
        user: u64,
        group: u64,
    ) -> StoreFuture<'_, Option<Vec<serde_json::Value>>> {
        self.executor.list_chat_channels(user, group)
    }

    // --- 私信会话与实时通道鉴权 ---

    /// 透传分页查询私信会话列表。
    fn list_direct_conversations<'a>(
        &'a self,
        viewer: u64,
        conversation: u64,
        page: crate::auth::session_list::SessionPage,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, (Vec<serde_json::Value>, u64)> {
        self.executor
            .list_direct_conversations(viewer, conversation, page, storage)
    }
    /// 透传查找或创建一对一私信会话。
    fn create_direct_conversation<'a>(
        &'a self,
        viewer: u64,
        target: u64,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::direct_conversations::ConversationCreation> {
        self.executor
            .create_direct_conversation(viewer, target, storage)
    }
    /// 发送纯文本私信的便捷封装：包装为 `Input::text` 后复用扩展发送通道。
    fn send_direct_message<'a>(
        &'a self,
        sender: u64,
        conversation: u64,
        content: &'a str,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::direct_send::DirectSend> {
        self.executor
            .send_direct_message_with_extras(sender, conversation, crate::direct_send::Input::text(content), storage)
    }
    /// 透传发送支持附件与引用的扩展私信。
    fn send_direct_message_with_extras<'a>(
        &'a self,
        sender: u64,
        conversation: u64,
        input: crate::direct_send::Input,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::direct_send::DirectSend> {
        self.executor.send_direct_message_with_extras(sender, conversation, input, storage)
    }
    /// 透传私信扩展操作（回应、编辑等）。
    fn direct_message_extras(
        &self,
        viewer: u64,
        conversation: u64,
        message: u64,
        operation: crate::direct_extras::Operation,
    ) -> StoreFuture<'_, crate::direct_extras::Outcome> {
        self.executor.direct_message_extras(viewer, conversation, message, operation)
    }
    /// 读取指定用户私信通知详情，复用 `notification_by_id` 的归属校验。
    fn direct_notification(
        &self,
        user: u64,
        id: u64,
    ) -> StoreFuture<'_, Option<serde_json::Value>> {
        Box::pin(self.notification_by_id(user, id))
    }
    /// 透传查询私信历史消息。
    fn list_direct_history(
        &self,
        viewer: u64,
        conversation: u64,
        page: crate::auth::session_list::SessionPage,
        mark_read: bool,
        search: crate::chat_message_search::Search,
    ) -> StoreFuture<'_, crate::direct_history::DirectHistory> {
        self.executor
            .list_direct_history(viewer, conversation, page, mark_read, search)
    }
    /// 透传读取或推进私信已读游标。
    fn direct_read_status(&self, user: u64, conversation: u64, cursor: Option<u64>) -> StoreFuture<'_, crate::direct_read::Outcome> {
        self.executor.direct_read_status(user, conversation, cursor)
    }
    /// 解析私信「正在输入」事件的目标对端用户 ID。
    /// 除通过契约 SQL 校验会话归属与有效性外，还强制校验对端 ID 合法且不等于当前用户本身，防止异常自环数据触发自推送。
    fn direct_typing_peer(&self, user: u64, conversation: u64) -> StoreFuture<'_, Option<u64>> {
        Box::pin(async move {
            use crate::direct_read::{actor_binds, contract, signed_id};
            let binds = actor_binds(signed_id(user).map_err(|_| SessionStoreError)?, signed_id(conversation).map_err(|_| SessionStoreError)?);
            let rows = self.executor.query(&contract().sql.direct_typing_peer, binds).await?;
            let Some(row) = rows.first() else { return Ok(None) };
            let peer = u64::try_from(row_number(row, "OTHER_USER_ID")).map_err(|_| SessionStoreError)?;
            signed_id(peer).map_err(|_| SessionStoreError)?;
            // 若数据库异常返回自身作为对端，视为数据不一致错误
            if peer == user { return Err(SessionStoreError); }
            Ok(Some(peer))
        })
    }
    /// 校验私信已读回执事件是否允许实时下发给目标用户 `user`。
    fn can_deliver_direct_read(&self, user: u64, conversation: u64, reader: u64, cursor: u64) -> StoreFuture<'_, bool> {
        Box::pin(async move {
            use crate::direct_read::{contract, signed_id};
            let mut binds = BindMap::new();
            for (name, id) in [("user_id", user), ("conversation_id", conversation), ("reader_id", reader), ("last_read_message_id", cursor)] {
                binds.insert(name.into(), DbValue::I64(signed_id(id).map_err(|_| SessionStoreError)?));
            }
            let rows = self.executor.query(&contract().sql.direct_read_delivery, binds).await?;
            Ok(!rows.is_empty())
        })
    }
    /// 校验单条私信消息事件（新建或撤回，由 `deleted` 区分）是否允许通过实时通道投递给 `user`。
    /// 鉴权 SQL 从共享契约文件 `contracts/requirements/direct-realtime-access.json` 经 `OnceLock` 惰性加载并缓存，
    /// 保证与多端实时权限契约完全一致。
    fn can_deliver_direct_message(
        &self,
        user: u64,
        conversation: u64,
        message: u64,
        deleted: bool,
    ) -> StoreFuture<'_, bool> {
        #[derive(serde::Deserialize)]
        struct Contract {
            #[serde(rename = "messageAccessSQL")]
            message_access_sql: String,
        }
        static CONTRACT: std::sync::OnceLock<Contract> = std::sync::OnceLock::new();
        Box::pin(async move {
            let contract = CONTRACT.get_or_init(|| {
                serde_json::from_str(include_str!(
                    "../../contracts/requirements/direct-realtime-access.json"
                ))
                .expect("valid direct realtime access contract")
            });
            let mut binds = BindMap::new();
            for (name, id) in [
                ("user_id", user),
                ("conversation_id", conversation),
                ("message_id", message),
            ] {
                binds.insert(
                    name.into(),
                    DbValue::I64(i64::try_from(id).map_err(|_| SessionStoreError)?),
                );
            }
            binds.insert(
                "is_deleted".into(),
                DbValue::I64(if deleted { 1 } else { 0 }),
            );
            let rows = self
                .executor
                .query(&contract.message_access_sql, binds)
                .await?;
            Ok(!rows.is_empty())
        })
    }
    /// 透传软删除私信消息。
    fn delete_direct_message(
        &self,
        user: u64,
        conversation: u64,
        message: u64,
    ) -> StoreFuture<'_, crate::direct_delete::DirectDelete> {
        self.executor
            .delete_direct_message(user, conversation, message)
    }
    /// 校验用户是否具备订阅/读取指定群聊频道的实时权限。
    /// 必须同时满足：频道未删除、所属群组激活且未删除、用户为 `active` 或 `muted` 成员，
    /// 且频道为公开频道（`is_private = 0`）或用户拥有管理角色（`owner`/`admin`/`moderator`）。
    fn can_read_chat_channel(&self, user_id: u64, channel_id: u64) -> StoreFuture<'_, bool> {
        Box::pin(async move {
            let user_id = i64::try_from(user_id).map_err(|_| SessionStoreError)?;
            let channel_id = i64::try_from(channel_id).map_err(|_| SessionStoreError)?;
            let rows = self
                .executor
                .query(
                    "SELECT 1 FROM n_chat_channels c
                 JOIN n_groups g ON g.group_id = c.group_id
                 JOIN n_group_members gm ON gm.group_id = c.group_id AND gm.user_id = :user_id
                 WHERE c.channel_id = :channel_id AND c.is_deleted = 0
                   AND g.is_active = 1 AND g.is_deleted = 0 AND gm.status IN ('active', 'muted')
                   AND (c.is_private = 0 OR gm.role IN ('owner', 'admin', 'moderator'))",
                    BindMap::from([
                        ("user_id".into(), DbValue::I64(user_id)),
                        ("channel_id".into(), DbValue::I64(channel_id)),
                    ]),
                )
                .await?;
            Ok(!rows.is_empty())
        })
    }

    // --- 账号安全凭据、在线状态、设置、媒体与帖子透传 ---

    /// 透传执行双因素认证配置变更。
    fn apply_factor_mutation<'a>(
        &'a self,
        user: u64,
        m: &'a crate::auth::factor_management::FactorMutation,
    ) -> StoreFuture<'a, crate::auth::factor_management::FactorOutcome> {
        self.executor.apply_factor_mutation(user, m)
    }
    /// 读取指定用户的密码哈希与激活态，供敏感操作二次鉴权使用。
    /// 与 `login_account_by_id` 不同，此处不触发过期封禁自动恢复且不回填 `username`。
    fn account_credential(
        &self,
        user: u64,
    ) -> StoreFuture<'_, Option<crate::auth::login::LoginAccount>> {
        Box::pin(async move {
            let rows = self
                .executor
                .query(
                    "SELECT password_hash, status, is_active FROM n_users WHERE user_id = :user_id",
                    user_bind(user),
                )
                .await?;
            Ok(rows.first().map(|r| crate::auth::login::LoginAccount {
                user_id: user,
                username: String::new(),
                password_hash: row_text(r, "PASSWORD_HASH"),
                status: row_text(r, "STATUS"),
                active: row_number(r, "IS_ACTIVE") == 1,
            }))
        })
    }
    /// 透传执行原子账号注销。
    fn delete_account_atomic<'a>(
        &'a self,
        user: u64,
        old: &'a str,
        new: &'a str,
    ) -> StoreFuture<'a, bool> {
        self.executor.delete_account_atomic(user, old, new)
    }
    /// 透传执行 AI 对话事务。
    fn ai_conversation(
        &self,
        user: u64,
        operation: crate::ai::conversation_store::AiOperation,
        policy: crate::ai::conversation_store::ModerationPolicy,
    ) -> StoreFuture<'_, Result<serde_json::Value, crate::ai::conversation_store::Error>> {
        self.executor.ai_conversation(user, operation, policy)
    }
    /// 查询目标用户的实时在线状态与最后活跃时间（90 秒心跳窗口）。
    /// - 用户不存在时降级返回 `offline` 且 `last_seen_at = null`；
    /// - 严格校验 `ONLINE_STATUS` 枚举值，并在 Rust 侧二次核验 `SHOW_ONLINE_STATUS == 1`：
    ///   隐私开关关闭时强制输出 `"hidden"` 并擦除 `last_seen_at`，防止泄露活跃轨迹。
    fn user_presence(&self, user: u64) -> StoreFuture<'_, serde_json::Value> {
        Box::pin(async move {
            let rows = self.executor.query("SELECT NVL(us.show_online_status,1) AS show_online_status, (SELECT MAX(s.last_accessed_at) FROM n_auth_sessions s WHERE s.user_id=u.user_id AND s.revoked_at IS NULL) AS last_seen_at, CASE WHEN NVL(us.show_online_status,1)<>1 THEN 'hidden' WHEN EXISTS (SELECT 1 FROM n_auth_sessions s WHERE s.user_id=u.user_id AND s.revoked_at IS NULL AND s.last_accessed_at >= CURRENT_TIMESTAMP - NUMTODSINTERVAL(90,'SECOND')) THEN 'online' ELSE 'offline' END AS online_status FROM n_users u LEFT JOIN n_user_settings us ON us.user_id=u.user_id WHERE u.user_id=:user_id", user_bind(user)).await?;
            let Some(row) = rows.first() else {
                return Ok(
                    serde_json::json!({"user_id":user,"online_status":"offline","last_seen_at":null}),
                );
            };
            let status = row_text(row, "ONLINE_STATUS");
            if !matches!(status.as_str(), "online" | "offline" | "hidden") {
                return Err(SessionStoreError);
            }
            // 兼容 Oracle 数值列可能以 I64/F64/String 形式返回的差异，二次兜底隐私可见开关
            let visible = row
                .get("SHOW_ONLINE_STATUS")
                .is_some_and(|value| match value {
                    DbValue::I64(value) => *value == 1,
                    DbValue::F64(value) => *value == 1.0,
                    DbValue::String(value) => value.parse::<f64>().ok() == Some(1.0),
                    _ => false,
                });
            let status = if visible { status.as_str() } else { "hidden" };
            let last_seen = if status != "hidden" {
                nullable_text(row, "LAST_SEEN_AT").map(|v| profile_date(&v))
            } else {
                None
            };
            Ok(serde_json::json!({"user_id":user,"online_status":status,"last_seen_at":last_seen}))
        })
    }
    /// 透传更新用户偏好设置。
    fn patch_user_settings<'a>(
        &'a self,
        user: u64,
        patch: &'a crate::users::settings_patch::SettingsPatch,
    ) -> StoreFuture<'a, crate::users::settings_read::SettingsRead> {
        self.executor.patch_user_settings(user, patch)
    }
    /// 透传读取用户偏好设置。
    fn get_user_settings(
        &self,
        user: u64,
    ) -> StoreFuture<'_, crate::users::settings_read::SettingsRead> {
        self.executor.get_user_settings(user)
    }
    /// 启动期校验私有媒体访问作用域相关列是否已就绪。
    fn preflight_private_media_upload(&self) -> StoreFuture<'_, ()> {
        self.executor
            .preflight(crate::media::upload_transaction::PRIVATE_SCOPE_PREFLIGHT_SQL)
    }
    /// 透传校验媒体预览扩展列就绪状态。
    fn preflight_media_preview_columns(&self) -> StoreFuture<'_, ()> {
        self.executor.preflight_media_preview_columns()
    }
    /// 透传原子登记媒体上传记录。
    fn create_media_atomic<'a>(
        &'a self,
        input: &'a crate::media::upload_transaction::MediaUpload,
        policy: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::media::upload_transaction::MediaUploadOutcome<serde_json::Value>>
    {
        self.executor.create_media_atomic(input, policy)
    }
    /// 透传原子替换用户头像。
    fn replace_user_avatar(
        &self,
        input: crate::users::avatar::AvatarUpload,
    ) -> StoreFuture<'_, crate::media::upload_transaction::MediaUploadOutcome<i64>> {
        self.executor.replace_user_avatar(input)
    }
    /// 透传原子删除媒体记录。
    fn delete_media(
        &self,
        user: u64,
        id: f64,
    ) -> StoreFuture<'_, crate::media::delete::MediaDeleteOutcome> {
        self.executor.delete_media_atomic(user, id)
    }
    /// 透传查询私有媒体访问授权与路径。
    fn lookup_private_media(
        &self,
        viewer_id: i64,
        media_id: i64,
    ) -> StoreFuture<'_, crate::media::private_read::Lookup> {
        self.executor.lookup_private_media(viewer_id, media_id)
    }
    /// 透传读取当前用户拥有的图片资产（用于视觉分析）。
    fn owned_vision_image(&self, viewer: i64, media_id: i64) -> StoreFuture<'_, Option<crate::media::vision::Asset>> {
        self.executor.owned_vision_image(viewer, media_id)
    }
    /// 透传更新媒体替代文本 `alt_text`。
    fn update_media_alt_text(&self, viewer: i64, media_id: i64, alt: Option<String>) -> StoreFuture<'_, crate::media::vision::AltTextUpdate> {
        self.executor.update_media_alt_text(viewer, media_id, alt)
    }
    /// 透传原子更新帖子。
    fn update_post_atomic<'a>(
        &'a self,
        actor: u64,
        id: u64,
        input: &'a crate::posts::update_request::PostUpdateInput,
    ) -> StoreFuture<'a, crate::posts::update_transaction::PostUpdate> {
        self.executor.update_post_atomic(actor, id, input)
    }
    /// 校验作者归属并软删除指定帖子。
    fn delete_post<'a>(
        &'a self,
        user: u64,
        id: u64,
    ) -> StoreFuture<'a, crate::posts::delete::PostDelete> {
        Box::pin(crate::posts::delete::remove_from_store(
            &self.executor,
            user,
            id,
        ))
    }
    /// 透传原子创建帖子。
    fn create_post_atomic<'a>(
        &'a self,
        actor: u64,
        input: &'a crate::posts::create_request::PostCreateInput,
    ) -> StoreFuture<'a, crate::posts::create_transaction::PostCreation> {
        self.executor.create_post_atomic(actor, input)
    }
    /// 透传批量读取帖子关联投票。
    fn read_attached_post_polls(
        &self,
        viewer: Option<u64>,
        ids: Vec<u64>,
    ) -> StoreFuture<'_, crate::posts::polls::History> {
        self.executor.read_attached_post_polls(viewer, ids)
    }
    /// 透传批量读取帖子关联 Markdown 扩展。
    fn read_attached_post_markdown(
        &self,
        ids: Vec<u64>,
    ) -> StoreFuture<'_, crate::posts::markdown::History> {
        self.executor.read_attached_post_markdown(ids)
    }
    /// 透传执行帖子投票查询或投票操作。
    fn post_poll(
        &self,
        viewer: Option<u64>,
        target: crate::posts::polls::Target,
        operation: crate::posts::polls::Operation,
    ) -> StoreFuture<'_, crate::posts::polls::Outcome> {
        self.executor.post_poll(viewer, target, operation)
    }
    /// 透传执行帖子草稿 CRUD 操作。
    fn post_draft<'a>(
        &'a self,
        owner: u64,
        operation: crate::posts::draft_store::Operation,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::posts::draft_store::Outcome> {
        self.executor.post_draft(owner, operation, storage)
    }
    /// 透传读取或变更主页置顶帖子。
    fn profile_pin(
        &self,
        actor: u64,
        operation: crate::users::profile_pin::Operation,
    ) -> StoreFuture<'_, crate::users::profile_pin::Outcome> {
        self.executor.profile_pin(actor, operation)
    }
    /// 查询发帖操作者的展示昵称（供回复/转发/提及通知拼装）。
    fn post_create_actor_name(&self, actor: u64) -> StoreFuture<'_, String> {
        Box::pin(crate::posts::create_notification::actor_name(
            &self.executor,
            actor,
        ))
    }
    /// 查询被回复/转发/引用源帖的作者 ID。
    fn post_create_source_author(&self, post: u64) -> StoreFuture<'_, Option<u64>> {
        Box::pin(crate::posts::create_notification::source_author(
            &self.executor,
            post,
        ))
    }
    /// 生成新帖或源帖正文摘要 JSON（供通知元数据使用）。
    fn post_create_excerpt(&self, post: u64) -> StoreFuture<'_, String> {
        Box::pin(crate::posts::create_notification::excerpt(
            &self.executor,
            post,
        ))
    }
    /// 校验并解析帖子 `@` 提及目标的有效通知接收人 ID。
    fn resolve_post_mention_recipient(&self, user: f64) -> StoreFuture<'_, Option<u64>> {
        Box::pin(crate::posts::create_notification::resolve_mention_recipient(&self.executor, user))
    }
    /// 写入发帖衍生的回复/转发/提及站内通知。
    fn store_post_create_notification<'a>(
        &'a self,
        input: &'a crate::posts::create_notification::PostNoticeInput,
    ) -> StoreFuture<'a, Option<StoredNotification>> {
        Box::pin(crate::posts::create_notification::store(self, input))
    }
    // --- 评论互动、创建、删除与分页查询 ---

    /// 幂等点赞或取消点赞评论，并防范并发可见性变更（TOCTOU）。
    /// 流程：先查评论可见性 -> 执行条件 `INSERT`/`DELETE` -> 若受影响行数为 0 则复查可见性以区分
    /// 「幂等无变更」与「并发被删除/拉黑导致不可见」-> 在可见性作用域内重读最新点赞数。
    fn set_comment_like<'a>(
        &'a self,
        viewer: u64,
        id: u64,
        liked: bool,
    ) -> StoreFuture<'a, Option<crate::posts::like::PostLikeOutcome>> {
        Box::pin(async move {
            let id = i64::try_from(id).map_err(|_| SessionStoreError)?;
            let viewer = i64::try_from(viewer).map_err(|_| SessionStoreError)?;
            let read = BindMap::from([
                ("comment_id".into(), DbValue::I64(id)),
                ("viewer_id".into(), DbValue::I64(viewer)),
            ]);
            const VISIBLE: &str =
                visible_comment_scope_sql!("SELECT c.comment_id", " AND c.comment_id=:comment_id");
            const COUNT: &str = visible_comment_scope_sql!(
                "SELECT NVL((SELECT s.likes_count FROM n_comment_stats s WHERE s.comment_id=c.comment_id),0) AS likes_count",
                " AND c.comment_id=:comment_id"
            );
            const INSERT: &str = visible_comment_scope_sql!(
                "INSERT INTO n_comment_likes (comment_id,user_id) SELECT :comment_id,:viewer_id FROM dual WHERE EXISTS (SELECT 1",
                " AND c.comment_id=:comment_id) AND NOT EXISTS (SELECT 1 FROM n_comment_likes WHERE comment_id=:comment_id AND user_id=:viewer_id)"
            );
            const DELETE: &str = visible_comment_scope_sql!(
                "DELETE FROM n_comment_likes WHERE comment_id=:comment_id AND user_id=:viewer_id AND EXISTS (SELECT 1",
                " AND c.comment_id=:comment_id)"
            );
            if self.executor.query(VISIBLE, read.clone()).await?.is_empty() {
                return Ok(None);
            }
            let changed = self
                .executor
                .execute(if liked { INSERT } else { DELETE }, read.clone())
                .await?;
            // 写入未生效时二次确认可见性：若期间评论失效或拉黑生效则返回 None（404）
            if changed == 0 && self.executor.query(VISIBLE, read.clone()).await?.is_empty() {
                return Ok(None);
            }
            let rows = self.executor.query(COUNT, read).await?;
            let Some(row) = rows.first() else {
                return Ok(None);
            };
            Ok(Some(crate::posts::like::PostLikeOutcome {
                count: row_float(row, "LIKES_COUNT"),
                inserted: liked && changed > 0,
            }))
        })
    }
    /// 组装并持久化评论点赞通知：校验评论仍可见且非自赞后，补充点赞者昵称与评论/帖子摘要写入 `n_notifications`。
    fn prepare_comment_like_notification<'a>(
        &'a self,
        viewer: u64,
        id: u64,
    ) -> StoreFuture<'a, Option<crate::posts::like::StoredLikeNotification>> {
        Box::pin(async move {
            let comment = i64::try_from(id).map_err(|_| SessionStoreError)?;
            let actor = i64::try_from(viewer).map_err(|_| SessionStoreError)?;
            const SOURCE: &str = visible_comment_scope_sql!(
                "SELECT c.user_id,c.post_id,DBMS_LOB.SUBSTR(c.content,4000,1) AS content",
                " AND c.comment_id=:comment_id"
            );
            let rows = self
                .executor
                .query(
                    SOURCE,
                    BindMap::from([
                        ("comment_id".into(), DbValue::I64(comment)),
                        ("viewer_id".into(), DbValue::I64(actor)),
                    ]),
                )
                .await?;
            let Some(row) = rows.first() else {
                return Ok(None);
            };
            let author = row_number(row, "USER_ID");
            let post = row_number(row, "POST_ID");
            // 忽略异常外键或作者给自己点赞
            if author <= 0 || post <= 0 || author == actor {
                return Ok(None);
            }
            let comment_excerpt =
                crate::posts::like::excerpt_json(nullable_text(row, "CONTENT").as_deref());
            let names=self.executor.query("SELECT COALESCE(display_name,username) AS name FROM n_users WHERE user_id=:user_id",BindMap::from([("user_id".into(),DbValue::I64(actor))])).await?;
            let name = names
                .first()
                .and_then(|r| nullable_text(r, "NAME"))
                .unwrap_or_else(|| "有人".into());
            let posts=self.executor.query("SELECT DBMS_LOB.SUBSTR(content,4000,1) AS content FROM n_posts WHERE post_id=:post_id AND is_deleted=0",BindMap::from([("post_id".into(),DbValue::I64(post))])).await?;
            let post_excerpt = crate::posts::like::excerpt_json(
                posts
                    .first()
                    .and_then(|r| nullable_text(r, "CONTENT"))
                    .as_deref(),
            );
            let metadata=format!("{{\"post_id\":{post},\"target_post_id\":{post},\"comment_id\":{id},\"comment_excerpt\":{comment_excerpt},\"post_excerpt\":{post_excerpt},\"event\":\"comment_like\"}}");
            let title = format!("{name} 赞了你的评论");
            let stored = self
                .store_notification(NotificationInput {
                    user_id: author as u64,
                    actor_id: Some(viewer),
                    kind: "like",
                    title: &title,
                    message: "你的评论收到了一次点赞。",
                    resource_type: Some("comment"),
                    resource_id: Some(id),
                    priority: "normal",
                    metadata_json: Some(&metadata),
                })
                .await?;
            Ok(stored.map(|n| crate::posts::like::StoredLikeNotification {
                recipient: author as u64,
                id: n.id,
                push_enabled: n.push_enabled,
            }))
        })
    }
    /// 软删除评论（仅评论作者本人可操作）。
    /// 先查询并区分「评论/帖子不可见（`Missing`）」与「非本人评论（`NotOwner`）」，
    /// 再执行带作者与可见性守卫的条件 `UPDATE`，并发已被删导致 `changed == 0` 时返回 `Missing`。
    fn delete_post_comment<'a>(
        &'a self,
        user: u64,
        id: u64,
    ) -> StoreFuture<'a, crate::posts::comment_delete::CommentDelete> {
        Box::pin(async move {
            use crate::posts::comment_delete::CommentDelete;
            let user = i64::try_from(user).map_err(|_| SessionStoreError)?;
            let id = i64::try_from(id).map_err(|_| SessionStoreError)?;
            const READ:&str="SELECT c.user_id FROM n_comments c JOIN n_posts p ON p.post_id=c.post_id WHERE c.comment_id=:comment_id AND c.is_deleted=0 AND p.is_deleted=0 AND fn_can_view_post(:viewer_id,c.post_id)=1";
            let rows = self
                .executor
                .query(
                    READ,
                    BindMap::from([
                        ("comment_id".into(), DbValue::I64(id)),
                        ("viewer_id".into(), DbValue::I64(user)),
                    ]),
                )
                .await?;
            let Some(row) = rows.first() else {
                return Ok(CommentDelete::Missing);
            };
            if row_number(row, "USER_ID") != user {
                return Ok(CommentDelete::NotOwner);
            }
            const UPDATE:&str="UPDATE n_comments c SET is_deleted=1 WHERE c.comment_id=:comment_id AND c.user_id=:user_id AND c.is_deleted=0 AND fn_can_view_post(:user_id,c.post_id)=1 AND EXISTS (SELECT 1 FROM n_posts p WHERE p.post_id=c.post_id AND p.is_deleted=0)";
            let changed = self
                .executor
                .execute(
                    UPDATE,
                    BindMap::from([
                        ("comment_id".into(), DbValue::I64(id)),
                        ("user_id".into(), DbValue::I64(user)),
                    ]),
                )
                .await?;
            Ok(if changed == 0 {
                CommentDelete::Missing
            } else {
                CommentDelete::Deleted
            })
        })
    }
    /// 收集发表评论后生成通知所需的上下文（评论者昵称、帖子作者、新评论摘要及帖子摘要）。
    fn comment_notice_context<'a>(
        &'a self,
        actor: u64,
        post: u64,
        comment: u64,
    ) -> StoreFuture<'a, crate::posts::comment_create::CommentNoticeContext> {
        Box::pin(async move {
            use crate::posts::comment_create::CommentNoticeContext;
            let actor = i64::try_from(actor).map_err(|_| SessionStoreError)?;
            let post = i64::try_from(post).map_err(|_| SessionStoreError)?;
            let comment = i64::try_from(comment).map_err(|_| SessionStoreError)?;
            let names=self.executor.query("SELECT COALESCE(display_name,username) AS name FROM n_users WHERE user_id=:user_id",BindMap::from([("user_id".into(),DbValue::I64(actor))])).await?;
            let actor_name = names
                .first()
                .and_then(|r| nullable_text(r, "NAME"))
                .unwrap_or_else(|| "有人".into());
            let post_bind = BindMap::from([("post_id".into(), DbValue::I64(post))]);
            let authors = self
                .executor
                .query(
                    "SELECT author_id FROM n_posts WHERE post_id=:post_id AND is_deleted=0",
                    post_bind.clone(),
                )
                .await?;
            let post_author = authors
                .first()
                .and_then(|r| u64::try_from(row_number(r, "AUTHOR_ID")).ok())
                .filter(|id| *id > 0);
            let comment_excerpt = self.comment_notification_excerpt(comment).await?;
            let posts=self.executor.query("SELECT DBMS_LOB.SUBSTR(content,4000,1) AS content FROM n_posts WHERE post_id=:post_id AND is_deleted=0",post_bind).await?;
            let post_excerpt = crate::posts::like::excerpt_json(
                posts
                    .first()
                    .and_then(|r| nullable_text(r, "CONTENT"))
                    .as_deref(),
            );
            Ok(CommentNoticeContext {
                actor_name,
                post_author,
                comment_excerpt,
                post_excerpt,
            })
        })
    }
    /// 查询被回复父评论的作者与摘要：仅当父评论作者存在且不同于帖子作者时才查询父评论正文摘要，
    /// 避免回复帖主自己的评论时多做一次查询或重复发通知。
    fn comment_parent_notice<'a>(
        &'a self,
        parent: u64,
        post_author: Option<u64>,
    ) -> StoreFuture<'a, crate::posts::comment_create::CommentParentNotice> {
        Box::pin(async move {
            use crate::posts::comment_create::CommentParentNotice;
            let parent = i64::try_from(parent).map_err(|_| SessionStoreError)?;
            let rows = self
                .executor
                .query(
                    "SELECT user_id FROM n_comments WHERE comment_id=:comment_id AND is_deleted=0",
                    BindMap::from([("comment_id".into(), DbValue::I64(parent))]),
                )
                .await?;
            let author = rows
                .first()
                .and_then(|r| u64::try_from(row_number(r, "USER_ID")).ok())
                .filter(|id| *id > 0);
            let excerpt = if author.is_some() && author != post_author {
                self.comment_notification_excerpt(parent).await?
            } else {
                "null".into()
            };
            Ok(CommentParentNotice { author, excerpt })
        })
    }
    /// 将新评论或楼中楼回复通知写入 `n_notifications` 并返回通知回执。
    fn store_comment_notification<'a>(
        &'a self,
        input: &'a crate::posts::comment_create::CommentNoticeInput,
    ) -> StoreFuture<'a, Option<crate::posts::comment_create::StoredCommentNotification>> {
        Box::pin(async move {
            let result = self
                .store_notification(NotificationInput {
                    user_id: input.recipient,
                    actor_id: Some(input.actor),
                    kind: "comment",
                    title: &input.title,
                    message: &input.message,
                    resource_type: Some("comment"),
                    resource_id: Some(input.comment_id),
                    priority: "normal",
                    metadata_json: Some(&input.metadata_json),
                })
                .await?;
            Ok(result.map(
                |stored| crate::posts::comment_create::StoredCommentNotification {
                    recipient: input.recipient,
                    id: stored.id,
                    push_enabled: stored.push_enabled,
                },
            ))
        })
    }
    /// 在帖子下创建一级评论或回复评论，内置多阶段并发与发布策略守卫。
    /// 步骤：
    /// 1. 预检目标帖子存在且对作者可见；
    /// 2. 通过 `seq_comment_id.NEXTVAL` 分配评论 ID，默认作为根评论 `root = id`；
    /// 3. 若指定 `parent`，验证父评论归属同一帖子且可见（含双向拉黑过滤），继承其 `root_comment_id` 展平楼中楼层级；
    /// 4. 通过 `executor.insert_post_comment` 在事务内校验风控发布策略并执行条件插入；
    /// 5. 若插入行数为 0（并发失效），二次区分帖子失效与父评论失效；成功后从列表视图回读完整评论 JSON。
    fn create_post_comment<'a>(
        &'a self,
        user: u64,
        post: u64,
        content: &'a str,
        parent: Option<u64>,
    ) -> StoreFuture<'a, crate::posts::comment_create::CommentCreation> {
        Box::pin(async move {
            use crate::posts::comment_create::CommentCreation;
            let user = i64::try_from(user).map_err(|_| SessionStoreError)?;
            let post = i64::try_from(post).map_err(|_| SessionStoreError)?;
            let parent = parent
                .map(i64::try_from)
                .transpose()
                .map_err(|_| SessionStoreError)?;
            let visible = BindMap::from([
                ("viewer_id".into(), DbValue::I64(user)),
                ("post_id".into(), DbValue::I64(post)),
            ]);
            const CHECK: &str = "SELECT p.post_id FROM n_posts p WHERE p.post_id=:post_id AND p.is_deleted=0 AND fn_can_view_post(:viewer_id,p.post_id)=1";
            if self
                .executor
                .query(CHECK, visible.clone())
                .await?
                .is_empty()
            {
                return Ok(CommentCreation::PostUnavailable);
            }
            let ids = self
                .executor
                .query(
                    "SELECT seq_comment_id.NEXTVAL AS id FROM dual",
                    BindMap::new(),
                )
                .await?;
            let id = i64::try_from(row_id(ids.first().ok_or(SessionStoreError)?, "ID")?)
                .map_err(|_| SessionStoreError)?;
            // 顶层评论的 root_comment_id 指向自身；回复评论则继承父评论所在根楼 ID
            let mut root = id;
            if let Some(parent) = parent {
                const PARENT: &str = visible_comment_scope_sql!(
                    "SELECT NVL(c.root_comment_id,c.comment_id) AS root_comment_id",
                    " AND c.post_id=:post_id AND c.comment_id=:parent_comment_id"
                );
                let mut parent_binds = visible.clone();
                parent_binds.insert("parent_comment_id".into(), DbValue::I64(parent));
                let rows = self.executor.query(PARENT, parent_binds).await?;
                let Some(row) = rows.first() else {
                    return Ok(CommentCreation::ParentUnavailable);
                };
                root = i64::try_from(row_id(row, "ROOT_COMMENT_ID")?)
                    .map_err(|_| SessionStoreError)?;
            }
            let binds = BindMap::from([
                ("comment_id".into(), DbValue::I64(id)),
                ("post_id".into(), DbValue::I64(post)),
                ("viewer_id".into(), DbValue::I64(user)),
                (
                    "parent_comment_id".into(),
                    parent.map(DbValue::I64).unwrap_or(DbValue::Null),
                ),
                ("root_comment_id".into(), DbValue::I64(root)),
                ("content".into(), DbValue::String(content.into())),
            ]);
            const INSERT: &str = visible_comment_scope_sql!(
                "INSERT INTO n_comments (comment_id,post_id,user_id,parent_comment_id,root_comment_id,content)
                 SELECT :comment_id,:post_id,:viewer_id,:parent_comment_id,:root_comment_id,:content FROM dual
                 WHERE fn_can_view_post(:viewer_id,:post_id)=1
                   AND EXISTS (SELECT 1 FROM n_posts p WHERE p.post_id=:post_id AND p.is_deleted=0)
                   AND (:parent_comment_id IS NULL OR EXISTS (SELECT 1",
                " AND c.post_id=:post_id AND c.comment_id=:parent_comment_id))"
            );
            let Some(written) = self
                .executor
                .insert_post_comment(user, INSERT, binds)
                .await?
            else {
                return Ok(CommentCreation::PublishForbidden);
            };
            // 插入返回 0 行表示并发期间帖子或父评论变得不可见，按帖子优先原则二次归因
            if written == 0 {
                if self
                    .executor
                    .query(CHECK, visible.clone())
                    .await?
                    .is_empty()
                {
                    return Ok(CommentCreation::PostUnavailable);
                }
                return Ok(if parent.is_some() {
                    CommentCreation::ParentUnavailable
                } else {
                    CommentCreation::PostUnavailable
                });
            }
            let mut read = visible;
            read.insert("comment_id".into(), DbValue::I64(id));
            let rows=self.executor.query("SELECT c.comment_id,c.post_id,c.user_id,c.parent_comment_id,c.root_comment_id,DBMS_LOB.SUBSTR(c.content,4000,1) AS content,c.created_at,c.updated_at,c.likes_count,c.replies_count,0 AS is_liked FROM v_post_comment_list_item c WHERE c.comment_id=:comment_id AND c.post_id=:post_id AND c.user_id=:viewer_id AND fn_can_view_post(:viewer_id,c.post_id)=1",read).await?;
            match rows.first() {
                Some(row) => Ok(CommentCreation::Created(map_post_comment(row)?)),
                None => Ok(CommentCreation::CommentUnavailable),
            }
        })
    }
    /// 分页查询帖子评论列表（或按 `query.comment_id` 定向定位单条评论）。
    /// 通过 `OnceLock` 缓存 `2 (全量/单条) × 3 (最新/最早/最热)` 共 6 套分页 SQL 与 1 套计数 SQL；
    /// 定向查询单条评论时跳过 `COUNT(*)` 统计，直接以结果集长度作为 `total`。
    fn list_post_comments<'a>(
        &'a self,
        user: u64,
        id: u64,
        query: &'a crate::posts::comments::CommentListQuery,
    ) -> StoreFuture<'a, Option<(Vec<serde_json::Value>, u64)>> {
        Box::pin(async move {
            let user = i64::try_from(user).map_err(|_| SessionStoreError)?;
            let id = i64::try_from(id).map_err(|_| SessionStoreError)?;
            let binds = BindMap::from([
                ("viewer_id".into(), DbValue::I64(user)),
                ("post_id".into(), DbValue::I64(id)),
            ]);
            const VISIBLE: &str = "SELECT p.post_id FROM n_posts p WHERE p.post_id=:post_id AND p.is_deleted=0 AND fn_can_view_post(:viewer_id,p.post_id)=1";
            const COMMENT_SCOPE: &str = "FROM v_post_comment_list_item c
                JOIN n_posts p ON p.post_id=c.post_id
                JOIN n_users post_author ON post_author.user_id=p.author_id AND post_author.is_active=1
                JOIN n_users comment_author ON comment_author.user_id=c.user_id AND comment_author.is_active=1
                WHERE c.post_id=:post_id AND fn_can_view_post(:viewer_id,c.post_id)=1
                AND NOT EXISTS (
                    SELECT 1 FROM n_user_blocks b
                    WHERE (b.user_id=:viewer_id AND b.target_user_id=c.user_id)
                       OR (b.target_user_id=:viewer_id AND b.user_id=c.user_id)
                )";
            static COMMENT_SQL: std::sync::OnceLock<(String, [[String; 3]; 2])> =
                std::sync::OnceLock::new();
            let (count_sql, pages) = COMMENT_SQL.get_or_init(|| {
                let pages = ["", " AND c.comment_id=:comment_id"].map(|filter| {
                    [
                        "c.created_at DESC",
                        "c.created_at ASC",
                        "c.likes_count DESC, c.created_at DESC",
                    ]
                    .map(|order| {
                        format!(concat!(
                            "SELECT comment_id,post_id,user_id,parent_comment_id,root_comment_id,content,created_at,updated_at,likes_count,replies_count,is_liked FROM (",
                            "SELECT c.comment_id,c.post_id,c.user_id,c.parent_comment_id,c.root_comment_id,DBMS_LOB.SUBSTR(c.content,4000,1) AS content,c.created_at,c.updated_at,c.likes_count,c.replies_count,",
                            "CASE WHEN EXISTS (SELECT 1 FROM n_comment_likes cl WHERE cl.comment_id=c.comment_id AND cl.user_id=:viewer_id) THEN 1 ELSE 0 END AS is_liked,",
                            "ROW_NUMBER() OVER (ORDER BY {}) AS rn {}{}) WHERE rn BETWEEN :start_row AND :end_row"
                        ), order, COMMENT_SCOPE, filter)
                    })
                });
                (format!("SELECT COUNT(*) AS total {COMMENT_SCOPE}"), pages)
            });
            let order = match query.sort.as_str() {
                "oldest" => 1,
                "popular" => 2,
                _ => 0,
            };
            let list = &pages[usize::from(query.comment_id.is_some())][order];
            // 帖子不存在或不可见时返回 None，由路由层映射为 404
            if self
                .executor
                .query(VISIBLE, binds.clone())
                .await?
                .is_empty()
            {
                return Ok(None);
            }
            let total = if query.comment_id.is_none() {
                let count = self.executor.query(count_sql, binds.clone()).await?;
                Some(
                    u64::try_from(row_number(count.first().ok_or(SessionStoreError)?, "TOTAL"))
                        .map_err(|_| SessionStoreError)?,
                )
            } else {
                None
            };
            let mut page_binds = binds;
            if let Some(comment_id) = query.comment_id {
                page_binds.insert(
                    "comment_id".into(),
                    DbValue::I64(i64::try_from(comment_id).map_err(|_| SessionStoreError)?),
                );
            }
            page_binds.insert("start_row".into(), DbValue::F64(query.page.start));
            page_binds.insert("end_row".into(), DbValue::F64(query.page.end));
            let rows = self.executor.query(list, page_binds).await?;
            let mut comments = Vec::with_capacity(rows.len());
            for row in &rows {
                comments.push(map_post_comment(row)?);
            }
            let total = total.unwrap_or(comments.len() as u64);
            Ok(Some((comments, total)))
        })
    }

    // --- 站内通知状态变更与分页查询 ---

    /// 软删除或恢复单条通知，并触发未读事件刷新。
    /// 返回值语义：`Ok(None)` 表示通知不存在（或删除时已处于删除态）；
    /// `Ok(Some(None))` 表示已恢复；`Ok(Some(Some(ts)))` 表示已软删除并回传 UTC 时间戳。
    fn set_notification_deleted<'a>(
        &'a self,
        user: u64,
        id: u64,
        restore: bool,
    ) -> StoreFuture<'a, Option<Option<String>>> {
        Box::pin(async move {
            let user = i64::try_from(user).map_err(|_| SessionStoreError)?;
            let id = i64::try_from(id).map_err(|_| SessionStoreError)?;
            let binds = BindMap::from([
                ("user_id".into(), DbValue::I64(user)),
                ("notification_id".into(), DbValue::I64(id)),
            ]);
            let sql = if restore {
                "UPDATE n_notifications SET deleted_at=NULL WHERE notification_id=:notification_id AND user_id=:user_id"
            } else {
                "UPDATE n_notifications SET deleted_at=CURRENT_TIMESTAMP WHERE notification_id=:notification_id AND user_id=:user_id AND deleted_at IS NULL"
            };
            if self.executor.execute(sql, binds.clone()).await? == 0 {
                return Ok(None);
            }
            crate::unread_events::owner_changed(user as u64);
            if restore {
                return Ok(Some(None));
            }
            let rows = self.executor.query(
                "SELECT deleted_at FROM n_notifications WHERE notification_id=:notification_id AND user_id=:user_id",
                binds,
            ).await?;
            Ok(Some(rows.first().and_then(|row| {
                nullable_text(row, "DELETED_AT").map(|s| profile_date(&s))
            })))
        })
    }
    /// 批量标记通知已读/未读，返回实际受影响行数。
    /// - `ids` 为空：单条 SQL 批量更新该用户所有未删除通知；
    /// - `ids` 非空：逐条按 `(user_id, notification_id)` 更新并用 `checked_add` 防止计数溢出，
    ///   每次有行变更均触发 `unread_events::owner_changed`。
    fn batch_set_notification_read<'a>(
        &'a self,
        user: u64,
        ids: &'a [u64],
        read: bool,
    ) -> StoreFuture<'a, u64> {
        Box::pin(async move {
            let user = i64::try_from(user).map_err(|_| SessionStoreError)?;
            let flag = i64::from(read);
            if ids.is_empty() {
                let changed = self.executor.execute(
                    "UPDATE n_notifications SET is_read=:is_read,read_at=CASE WHEN :is_read=1 THEN CURRENT_TIMESTAMP ELSE NULL END WHERE user_id=:user_id AND deleted_at IS NULL",
                    BindMap::from([("user_id".into(), DbValue::I64(user)), ("is_read".into(), DbValue::I64(flag))]),
                ).await?;
                if changed > 0 {
                    crate::unread_events::owner_changed(user as u64);
                }
                return Ok(changed);
            }
            let mut total = 0_u64;
            for &id in ids {
                let id = i64::try_from(id).map_err(|_| SessionStoreError)?;
                let count = self.executor.execute(
                    "UPDATE n_notifications SET is_read=:is_read,read_at=CASE WHEN :is_read=1 THEN CURRENT_TIMESTAMP ELSE NULL END WHERE user_id=:user_id AND notification_id=:notification_id",
                    BindMap::from([("user_id".into(), DbValue::I64(user)), ("is_read".into(), DbValue::I64(flag)), ("notification_id".into(), DbValue::I64(id))]),
                ).await?;
                if count > 0 {
                    crate::unread_events::owner_changed(user as u64);
                }
                total = total.checked_add(count).ok_or(SessionStoreError)?;
            }
            Ok(total)
        })
    }
    /// 更新单条通知的已读标记与 `read_at` 时间戳，触发未读变更事件后回读最新状态返回。
    fn set_notification_read<'a>(
        &'a self,
        user: u64,
        id: u64,
        read: bool,
    ) -> StoreFuture<'a, Option<crate::notifications::NotificationReadResult>> {
        Box::pin(async move {
            let user = i64::try_from(user).map_err(|_| SessionStoreError)?;
            let id_i64 = i64::try_from(id).map_err(|_| SessionStoreError)?;
            let binds = BindMap::from([
                ("user_id".into(), DbValue::I64(user)),
                ("notification_id".into(), DbValue::I64(id_i64)),
                ("is_read".into(), DbValue::I64(i64::from(read))),
            ]);
            let changed=self.executor.execute("UPDATE n_notifications SET is_read=:is_read,read_at=CASE WHEN :is_read=1 THEN CURRENT_TIMESTAMP ELSE NULL END WHERE notification_id=:notification_id AND user_id=:user_id",binds).await?;
            if changed == 0 {
                return Ok(None);
            }
            crate::unread_events::owner_changed(user as u64);
            let rows=self.executor.query("SELECT notification_id,is_read,read_at FROM n_notifications WHERE notification_id=:notification_id AND user_id=:user_id",BindMap::from([("user_id".into(),DbValue::I64(user)),("notification_id".into(),DbValue::I64(id_i64))])).await?;
            let Some(row) = rows.first() else {
                return Ok(None);
            };
            let result = crate::notifications::NotificationReadResult {
                notification_id: row_id(row, "NOTIFICATION_ID")?,
                is_read: u8::try_from(row_number(row, "IS_READ")).map_err(|_| SessionStoreError)?,
                read_at: nullable_text(row, "READ_AT").map(|s| profile_date(&s)),
            };
            Ok(Some(result))
        })
    }
    /// 读取单条归属当前用户的通知详情。
    fn read_notification<'a>(
        &'a self,
        user: u64,
        id: u64,
    ) -> StoreFuture<'a, Option<serde_json::Value>> {
        Box::pin(async move { self.notification_by_id(user, id).await })
    }

    // --- 帖子点赞、收藏、标签与信息流分页 ---

    /// 幂等点赞帖子并防范并发可见性变更（TOCTOU），返回最新点赞数及本次是否真正新增点赞。
    fn add_post_like<'a>(
        &'a self,
        viewer: u64,
        id: u64,
    ) -> StoreFuture<'a, Option<crate::posts::like::PostLikeOutcome>> {
        Box::pin(async move {
            const VISIBLE:&str="SELECT p.post_id FROM n_posts p WHERE p.post_id=:post_id AND p.is_deleted=0 AND fn_can_view_post(:user_id,p.post_id)=1";
            const INSERT:&str="INSERT INTO n_post_likes (post_id,user_id) SELECT :post_id,:user_id FROM dual WHERE fn_can_view_post(:user_id,:post_id)=1 AND NOT EXISTS (SELECT 1 FROM n_post_likes WHERE post_id=:post_id AND user_id=:user_id)";
            const COUNT: &str = "SELECT likes_count FROM n_post_stats WHERE post_id=:post_id";
            let binds = BindMap::from([
                (
                    "post_id".into(),
                    DbValue::I64(i64::try_from(id).map_err(|_| SessionStoreError)?),
                ),
                (
                    "user_id".into(),
                    DbValue::I64(i64::try_from(viewer).map_err(|_| SessionStoreError)?),
                ),
            ]);
            if self
                .executor
                .query(VISIBLE, binds.clone())
                .await?
                .is_empty()
            {
                return Ok(None);
            }
            let changed = self.executor.execute(INSERT, binds.clone()).await?;
            // 重复点赞时 changed == 0，二次校验可见性确保未因并发删帖/拉黑而误报成功
            if changed == 0 && self.executor.query(VISIBLE, binds).await?.is_empty() {
                return Ok(None);
            }
            let rows = self
                .executor
                .query(
                    COUNT,
                    BindMap::from([("post_id".into(), DbValue::I64(id as i64))]),
                )
                .await?;
            Ok(Some(crate::posts::like::PostLikeOutcome {
                count: rows
                    .first()
                    .map(|r| row_float(r, "LIKES_COUNT"))
                    .unwrap_or(0.0),
                inserted: changed > 0,
            }))
        })
    }
    /// 组装并持久化帖子点赞通知：跳过已删帖与自赞场景，写入点赞者昵称与帖子摘要元数据。
    fn prepare_post_like_notification<'a>(
        &'a self,
        viewer: u64,
        id: u64,
    ) -> StoreFuture<'a, Option<crate::posts::like::StoredLikeNotification>> {
        Box::pin(async move {
            let post = i64::try_from(id).map_err(|_| SessionStoreError)?;
            let actor = i64::try_from(viewer).map_err(|_| SessionStoreError)?;
            let post_bind = BindMap::from([("post_id".into(), DbValue::I64(post))]);
            let rows = self
                .executor
                .query(
                    "SELECT author_id FROM n_posts WHERE post_id=:post_id AND is_deleted=0",
                    post_bind.clone(),
                )
                .await?;
            let Some(author) = rows
                .first()
                .and_then(|r| r.get("AUTHOR_ID"))
                .and_then(DbValue::as_i64)
                .filter(|v| *v > 0)
            else {
                return Ok(None);
            };
            if author == actor {
                return Ok(None);
            }
            let rows=self.executor.query("SELECT COALESCE(display_name,username) AS name FROM n_users WHERE user_id=:user_id",BindMap::from([("user_id".into(),DbValue::I64(actor))])).await?;
            let name = rows
                .first()
                .and_then(|r| nullable_text(r, "NAME"))
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| "有人".into());
            let rows=self.executor.query("SELECT DBMS_LOB.SUBSTR(content,4000,1) AS content FROM n_posts WHERE post_id=:post_id AND is_deleted=0",post_bind).await?;
            let excerpt = crate::posts::like::excerpt_json(
                rows.first()
                    .and_then(|r| nullable_text(r, "CONTENT"))
                    .as_deref(),
            );
            let metadata = format!(
                "{{\"target_post_id\":{id},\"post_excerpt\":{excerpt},\"event\":\"post_like\"}}"
            );
            let title = format!("{name} 赞了你的推文");
            let stored = self
                .store_notification(NotificationInput {
                    user_id: author as u64,
                    actor_id: Some(viewer),
                    kind: "like",
                    title: &title,
                    message: "你的推文收到了一次点赞。",
                    resource_type: Some("post"),
                    resource_id: Some(id),
                    priority: "normal",
                    metadata_json: Some(&metadata),
                })
                .await?;
            Ok(stored.map(|n| crate::posts::like::StoredLikeNotification {
                recipient: author as u64,
                id: n.id,
                push_enabled: n.push_enabled,
            }))
        })
    }
    /// 分页查询当前用户的站内通知列表及总数。
    /// 通过 `OnceLock` 预生成 8 套 CTE 变体，位掩码索引 = `show_deleted(4) | unread_only(2) | kind_filtered(1)`；
    /// 使用 `LEFT JOIN` 在空页场景保留 `totals.total` 行，并在映射前过滤 `NOTIFICATION_ID IS NULL` 占位行。
    fn list_notifications<'a>(
        &'a self,
        user: u64,
        query: &'a crate::notifications::NotificationQuery,
    ) -> StoreFuture<'a, (Vec<serde_json::Value>, u64)> {
        Box::pin(async move {
            static SQL: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
            let filtered = !query.kind.is_empty() && query.kind != "all";
            let index = usize::from(query.show_deleted) * 4
                + usize::from(query.unread_only) * 2
                + usize::from(filtered);
            let variants=SQL.get_or_init(|| (0..8).map(|i| {
                let mut filter=if i&4!=0 {"user_id=:user_id AND deleted_at IS NOT NULL".to_owned()} else {"user_id=:user_id AND deleted_at IS NULL".to_owned()};
                if i&2!=0 {filter.push_str(" AND is_read=0");}
                if i&1!=0 {filter.push_str(" AND type=:type");}
                format!("WITH ranked AS (
                  SELECT notification_id, ROW_NUMBER() OVER (ORDER BY created_at DESC, notification_id DESC) AS rn
                  FROM n_notifications WHERE {filter}
                )
                SELECT n.notification_id,n.actor_id,n.type,n.title,n.message,
                  n.resource_type,n.resource_id,n.priority,n.is_read,n.read_at,n.deleted_at,
                  DBMS_LOB.SUBSTR(n.metadata_json,4000,1) AS metadata_json,n.created_at,totals.total
                FROM (SELECT COUNT(*) AS total FROM ranked) totals
                LEFT JOIN ranked page_rows ON page_rows.rn BETWEEN :start_row AND :end_row
                LEFT JOIN n_notifications n ON n.notification_id = page_rows.notification_id
                ORDER BY page_rows.rn")
            }).collect());
            let mut binds = user_bind(user);
            if filtered {
                binds.insert("type".into(), DbValue::String(query.kind.clone()));
            }
            binds.insert("start_row".into(), DbValue::F64(query.page.start));
            binds.insert("end_row".into(), DbValue::F64(query.page.end));
            let rows = self.executor.query(&variants[index], binds).await?;
            let total = u64::try_from(row_number(rows.first().ok_or(SessionStoreError)?, "TOTAL"))
                .map_err(|_| SessionStoreError)?;
            let items = rows
                .iter()
                .filter(|row| row.get("NOTIFICATION_ID").is_some_and(|value| !matches!(value, DbValue::Null)))
                .map(map_notification_row)
                .collect();
            Ok((items, total))
        })
    }
    /// 幂等取消帖子点赞（含 TOCTOU 可见性二次复查），返回更新后的 `likes_count`。
    fn remove_post_like<'a>(&'a self, viewer: u64, id: u64) -> StoreFuture<'a, Option<f64>> {
        Box::pin(async move {
            const VISIBLE: &str = "SELECT p.post_id FROM n_posts p WHERE p.post_id=:post_id AND p.is_deleted=0 AND fn_can_view_post(:user_id,p.post_id)=1";
            const DELETE: &str = "DELETE FROM n_post_likes WHERE post_id=:post_id AND user_id=:user_id AND fn_can_view_post(:user_id,:post_id)=1";
            const COUNT: &str = "SELECT likes_count FROM n_post_stats WHERE post_id=:post_id";
            let binds = BindMap::from([
                ("post_id".into(), DbValue::I64(id as i64)),
                ("user_id".into(), DbValue::I64(viewer as i64)),
            ]);
            if self
                .executor
                .query(VISIBLE, binds.clone())
                .await?
                .is_empty()
            {
                return Ok(None);
            }
            let changed = self.executor.execute(DELETE, binds.clone()).await?;
            if changed == 0 && self.executor.query(VISIBLE, binds).await?.is_empty() {
                return Ok(None);
            }
            let rows = self
                .executor
                .query(
                    COUNT,
                    BindMap::from([("post_id".into(), DbValue::I64(id as i64))]),
                )
                .await?;
            Ok(Some(
                rows.first()
                    .map(|r| row_float(r, "LIKES_COUNT"))
                    .unwrap_or(0.0),
            ))
        })
    }
    /// 幂等收藏或取消收藏帖子；返回 `true` 表示目标帖子可见且目标收藏状态已达成，`false` 表示帖子不可见或不存在。
    fn set_post_bookmark<'a>(&'a self, viewer: u64, id: u64, saved: bool) -> StoreFuture<'a, bool> {
        Box::pin(async move {
            const VISIBLE: &str = "SELECT p.post_id FROM n_posts p WHERE p.post_id=:post_id AND p.is_deleted=0 AND fn_can_view_post(:user_id,p.post_id)=1";
            const INSERT: &str = "INSERT INTO n_post_bookmarks (post_id,user_id) SELECT :post_id,:user_id FROM dual WHERE fn_can_view_post(:user_id,:post_id)=1 AND NOT EXISTS (SELECT 1 FROM n_post_bookmarks WHERE post_id=:post_id AND user_id=:user_id)";
            const DELETE: &str = "DELETE FROM n_post_bookmarks WHERE post_id=:post_id AND user_id=:user_id AND fn_can_view_post(:user_id,:post_id)=1";
            let binds = BindMap::from([
                ("post_id".into(), DbValue::I64(id as i64)),
                ("user_id".into(), DbValue::I64(viewer as i64)),
            ]);
            if self
                .executor
                .query(VISIBLE, binds.clone())
                .await?
                .is_empty()
            {
                return Ok(false);
            }
            let changed = self
                .executor
                .execute(if saved { INSERT } else { DELETE }, binds.clone())
                .await?;
            if changed == 0 {
                return Ok(!self.executor.query(VISIBLE, binds).await?.is_empty());
            }
            Ok(true)
        })
    }
    /// 按大小写不敏感标签名聚合统计指标（发帖数、作者数、浏览/点赞总数及平均互动分），
    /// 所有关联帖子严格经 `fn_can_view_post(:viewer_id, p.post_id) = 1` 过滤，避免通过统计泄露私密帖子数据。
    fn read_tag_analytics<'a>(
        &'a self,
        viewer: u64,
        name: &'a str,
    ) -> StoreFuture<'a, Option<serde_json::Value>> {
        Box::pin(async move {
            const SQL:&str="SELECT t.name,COUNT(DISTINCT p.post_id) AS total_posts,COUNT(DISTINCT p.author_id) AS total_authors,NVL(SUM(ps.views_count),0) AS total_views,NVL(SUM(ps.likes_count),0) AS total_likes,NVL(ROUND(AVG(ps.engagement_score),2),0) AS avg_engagement_score FROM n_tags t LEFT JOIN n_post_tags pt ON pt.tag_id=t.tag_id LEFT JOIN n_posts p ON p.post_id=pt.post_id AND p.is_deleted=0 AND fn_can_view_post(:viewer_id,p.post_id)=1 LEFT JOIN n_post_stats ps ON ps.post_id=p.post_id WHERE t.name_lower=LOWER(:name) GROUP BY t.tag_id,t.name";
            let binds = BindMap::from([
                ("viewer_id".into(), DbValue::I64(viewer as i64)),
                ("name".into(), DbValue::String(name.to_owned())),
            ]);
            let rows = self.executor.query(SQL, binds).await?;
            Ok(rows.first().map(|r|serde_json::json!({"name":row_text(r,"NAME"),"total_posts":row_float(r,"TOTAL_POSTS"),"total_authors":row_float(r,"TOTAL_AUTHORS"),"total_views":row_float(r,"TOTAL_VIEWS"),"total_likes":row_float(r,"TOTAL_LIKES"),"engagement_score":row_float(r,"AVG_ENGAGEMENT_SCORE")})))
        })
    }
    /// 分页查询标签列表（槽位 0：可选关键词模糊匹配；槽位 1：仅热门标签 `is_trending = 1`）。
    /// 按 `trending_score DESC, usage_count DESC, updated_at DESC, tag_id DESC` 稳定排序并过滤 `LEFT JOIN` 空占位行。
    fn list_tags<'a>(
        &'a self,
        query: &'a crate::tags::TagListQuery,
    ) -> StoreFuture<'a, (Vec<serde_json::Value>, u64)> {
        Box::pin(async move {
            static QUERIES: std::sync::OnceLock<[String; 2]> = std::sync::OnceLock::new();
            let queries = QUERIES.get_or_init(|| {
                ["(:q IS NULL OR name_lower LIKE :q)", "is_trending = 1"].map(|filter| {
                    format!("WITH ranked_tags AS (
                      SELECT tag_id, name, usage_count, trending_score, is_trending, updated_at,
                        ROW_NUMBER() OVER (ORDER BY trending_score DESC, usage_count DESC, updated_at DESC, tag_id DESC) AS rn
                      FROM n_tags WHERE {filter}
                    )
                    SELECT p.tag_id, p.name, p.usage_count, p.trending_score, p.is_trending, p.updated_at, totals.total
                    FROM (SELECT COUNT(*) AS total FROM ranked_tags) totals
                    LEFT JOIN ranked_tags p ON p.rn BETWEEN :start_row AND :end_row
                    ORDER BY p.rn")
                })
            });
            let mut binds = BindMap::new();
            if !query.trending {
                binds.insert(
                    "q".into(),
                    query
                        .q
                        .clone()
                        .map(DbValue::String)
                        .unwrap_or(DbValue::Null),
                );
            }
            binds.insert("start_row".into(), DbValue::F64(query.page.start));
            binds.insert("end_row".into(), DbValue::F64(query.page.end));
            let rows = self.executor.query(&queries[usize::from(query.trending)], binds).await?;
            let total = u64::try_from(
                rows
                    .first()
                    .map(|row| row_number(row, "TOTAL"))
                    .ok_or(SessionStoreError)?,
            )
            .map_err(|_| SessionStoreError)?;
            let items = rows.iter()
                .filter(|row| row.get("TAG_ID").is_some_and(|value| !matches!(value, DbValue::Null)))
                .map(|row|serde_json::json!({"tag_id":row_number(row,"TAG_ID"),"name":row_text(row,"NAME"),"usage_count":row_float(row,"USAGE_COUNT"),"trending_score":row_float(row,"TRENDING_SCORE"),"is_trending":row_number(row,"IS_TRENDING"),"updated_at":nullable_text(row,"UPDATED_AT").map(|s|profile_date(&s)).unwrap_or_default()})).collect();
            Ok((items, total))
        })
    }
    /// 分页查询对 `viewer` 可见的帖子列表及总数。
    /// 个性化推荐反馈过滤的启用条件：已登录 + `mode` 为 `all`/`trending` + 无搜索词 +
    /// 时间线非 `mentions`/`following` + 动态探测推荐反馈表已存在于当前数据库 schema 中，
    /// 从而在尚未迁移推荐反馈表的环境中安全回退到基础排序。
    fn list_visible_posts<'a>(
        &'a self,
        viewer: Option<u64>,
        query: &'a crate::posts::list::PostListQuery,
    ) -> StoreFuture<'a, (Vec<serde_json::Value>, u64)> {
        Box::pin(async move {
            // 运行时探查推荐反馈表是否存在，未迁移时自动关闭个性化反馈过滤子句
            let personalize = if viewer.is_some()
                && matches!(query.mode.as_str(), "all" | "trending")
                && query.search.is_empty()
                && !matches!(query.timeline.as_str(), "mentions" | "following")
            {
                let step = &crate::recommendation_feedback::feedback_sql().schema;
                !self.executor.query(step, BindMap::new()).await?.is_empty()
            } else {
                false
            };
            let (count_sql, rows_sql) = post_list_sql(query, viewer.is_some(), personalize);
            let mut binds = BindMap::from([(
                "viewer_id".into(),
                viewer
                    .map(|v| DbValue::I64(v as i64))
                    .unwrap_or(DbValue::Null),
            )]);
            // 按查询模式绑定必需的限定参数，缺失时返回 SessionStoreError 防御空参数查询
            match query.mode.as_str() {
                "user" => {
                    binds.insert(
                        "author_id".into(),
                        DbValue::I64(query.target_id.ok_or(SessionStoreError)? as i64),
                    );
                }
                "tag" => {
                    binds.insert(
                        "tag_name".into(),
                        DbValue::String(query.tag_name.clone().ok_or(SessionStoreError)?),
                    );
                }
                "replies" | "retweets" => {
                    binds.insert(
                        "target_post_id".into(),
                        DbValue::I64(query.target_id.ok_or(SessionStoreError)? as i64),
                    );
                }
                _ => {}
            }
            if !query.search.is_empty() {
                binds.insert("q".into(), DbValue::String(format!("%{}%", query.search)));
                binds.insert(
                    "tag_q".into(),
                    DbValue::String(format!("%{}%", query.tag_search)),
                );
            }
            let counts = self.executor.query(count_sql, binds.clone()).await?;
            let total = counts
                .first()
                .map(|row| row_number(row, "TOTAL"))
                .ok_or(SessionStoreError)?;
            let total = u64::try_from(total).map_err(|_| SessionStoreError)?;
            binds.insert("start_row".into(), DbValue::F64(query.page.start));
            binds.insert("end_row".into(), DbValue::F64(query.page.end));
            let rows = self.executor.query(rows_sql, binds).await?;
            Ok((
                rows.iter().map(|row| post_json(row, viewer)).collect(),
                total,
            ))
        })
    }
    // --- 密码重置、邮箱变更、账号注册与 OTP 验证 ---

    /// 透传执行原子密码重置事务。
    fn reset_password_atomic<'a>(
        &'a self,
        email: &'a str,
        id: &'a str,
        otp_hash: &'a str,
        new_hash: &'a str,
    ) -> StoreFuture<'a, u64> {
        self.executor
            .reset_password_atomic(email, id, otp_hash, new_hash)
    }
    /// 检查目标邮箱是否已被除 `user` 以外的其他账号占用（负数结果视为异常返回错误）。
    fn email_in_use<'a>(&'a self, user: u64, email: &'a str) -> StoreFuture<'a, bool> {
        Box::pin(async move {
            let user = i64::try_from(user).map_err(|_| SessionStoreError)?;
            let rows = self
                .executor
                .query(
                    crate::users::email_change_transaction::EMAIL_IN_USE_SQL,
                    BindMap::from([
                        ("email".into(), DbValue::String(email.into())),
                        ("user_id".into(), DbValue::I64(user)),
                    ]),
                )
                .await?;
            let count = rows
                .first()
                .map(|row| row_number(row, "TOTAL"))
                .ok_or(SessionStoreError)?;
            if count < 0 {
                return Err(SessionStoreError);
            };
            Ok(count > 0)
        })
    }
    /// 透传执行原子邮箱变更事务。
    fn change_email_atomic<'a>(
        &'a self,
        user: u64,
        email: &'a str,
        id: &'a str,
        hash: &'a str,
    ) -> StoreFuture<'a, crate::users::email_change::EmailChange> {
        self.executor.change_email_atomic(user, email, id, hash)
    }
    /// 校验指定邮箱与 `verification_id` 是否存在有效的已验证注册 OTP。
    fn registration_otp<'a>(&'a self, email: &'a str, id: &'a str) -> StoreFuture<'a, bool> {
        Box::pin(async move {
            let b = BindMap::from([
                ("account".into(), DbValue::String(email.into())),
                ("verification_id".into(), DbValue::String(id.into())),
            ]);
            let rows = self
                .executor
                .query(crate::auth::registration::CHECK_OTP, b)
                .await?;
            Ok(!rows.is_empty())
        })
    }
    /// 检查注册邮箱或用户名是否已存在。
    fn registration_exists<'a>(
        &'a self,
        email: &'a str,
        username: &'a str,
    ) -> StoreFuture<'a, bool> {
        Box::pin(async move {
            let b = BindMap::from([
                ("email".into(), DbValue::String(email.into())),
                ("username".into(), DbValue::String(username.into())),
            ]);
            let rows=self.executor.query("SELECT COUNT(*) AS total FROM n_users WHERE email = :email OR username = :username",b).await?;
            Ok(rows
                .first()
                .map(|r| row_number(r, "TOTAL"))
                .unwrap_or_default()
                > 0)
        })
    }
    /// 通过 Oracle 序列 `seq_user_id` 预分配新用户主键 ID。
    fn registration_next_id<'a>(&'a self) -> StoreFuture<'a, u64> {
        Box::pin(async move {
            let rows = self
                .executor
                .query("SELECT seq_user_id.NEXTVAL AS id FROM dual", BindMap::new())
                .await?;
            row_id(rows.first().ok_or(SessionStoreError)?, "ID")
        })
    }
    /// 透传执行原子用户注册事务。
    fn registration_insert<'a>(
        &'a self,
        record: &'a crate::auth::registration::RegistrationRecord,
        verification_id: &'a str,
    ) -> StoreFuture<'a, crate::auth::registration::Outcome> {
        self.executor.registration_insert(record, verification_id)
    }
    /// 通过 Oracle 序列 `seq_otp_event_id` 预分配 OTP 事件主键。
    fn otp_next_id<'a>(&'a self) -> StoreFuture<'a, u64> {
        Box::pin(async move {
            let rows = self
                .executor
                .query(
                    "SELECT seq_otp_event_id.NEXTVAL AS id FROM dual",
                    BindMap::new(),
                )
                .await?;
            row_id(rows.first().ok_or(SessionStoreError)?, "ID")
        })
    }
    /// 写入新下发的 OTP 验证码哈希记录；到期时间通过 `oracle_time` 转为带 `+00:00` 偏移的格式再转换到本地 Oracle `TIMESTAMP`。
    fn otp_insert<'a>(&'a self, event: &'a crate::auth::otp::OtpEvent) -> StoreFuture<'a, ()> {
        Box::pin(async move {
            let binds = BindMap::from([
                ("otp_event_id".into(), DbValue::I64(event.sequence as i64)),
                ("account".into(), DbValue::String(event.account.clone())),
                ("otp_type".into(), DbValue::String(event.kind.clone())),
                (
                    "send_channel".into(),
                    DbValue::String(event.channel.clone()),
                ),
                (
                    "verification_code_hash".into(),
                    DbValue::String(event.hash.clone()),
                ),
                ("verification_id".into(), DbValue::String(event.id.clone())),
                (
                    "expires_at".into(),
                    DbValue::String(oracle_time(&event.expires)),
                ),
            ]);
            self.executor.execute("INSERT INTO n_auth_otp_events (otp_event_id,account,otp_type,send_channel,verification_code_hash,verification_id,expires_at) VALUES (:otp_event_id,:account,:otp_type,:send_channel,:verification_code_hash,:verification_id,CAST(TO_TIMESTAMP_TZ(:expires_at, 'YYYY-MM-DD\"T\"HH24:MI:SS.FF3TZH:TZM') AT LOCAL AS TIMESTAMP))",binds).await?;
            Ok(())
        })
    }
    /// 查询匹配 `(account, otp_type, verification_id)` 且尚未过期的最新一条 OTP 哈希值。
    fn otp_lookup<'a>(
        &'a self,
        account: &'a str,
        kind: &'a str,
        id: &'a str,
    ) -> StoreFuture<'a, Option<String>> {
        Box::pin(async move {
            let binds = BindMap::from([
                ("account".into(), DbValue::String(account.into())),
                ("otp_type".into(), DbValue::String(kind.into())),
                ("verification_id".into(), DbValue::String(id.into())),
            ]);
            let rows=self.executor.query("SELECT verification_code_hash FROM n_auth_otp_events WHERE account = :account AND otp_type = :otp_type AND verification_id = :verification_id AND expires_at > CURRENT_TIMESTAMP ORDER BY created_at DESC FETCH FIRST 1 ROWS ONLY",binds).await?;
            Ok(rows.first().map(|r| row_text(r, "VERIFICATION_CODE_HASH")))
        })
    }
    /// 标记指定 `verification_id` 的 OTP 已通过核验。
    fn otp_mark<'a>(&'a self, id: &'a str) -> StoreFuture<'a, ()> {
        Box::pin(async move {
            self.executor.execute("UPDATE n_auth_otp_events SET verified_at = CURRENT_TIMESTAMP WHERE verification_id = :verification_id",BindMap::from([("verification_id".into(),DbValue::String(id.into()))])).await?;
            Ok(())
        })
    }
    /// 查询指定 `verification_id` 的核验时间并归一化为 UTC ISO 字符串。
    fn otp_verified_at<'a>(&'a self, id: &'a str) -> StoreFuture<'a, Option<String>> {
        Box::pin(async move {
            let rows=self.executor.query("SELECT verified_at FROM n_auth_otp_events WHERE verification_id = :verification_id",BindMap::from([("verification_id".into(),DbValue::String(id.into()))])).await?;
            Ok(rows
                .first()
                .map(|r| row_text(r, "VERIFIED_AT"))
                .filter(|v| !v.is_empty())
                .map(|v| profile_date(&v)))
        })
    }

    // --- 活跃会话列表、表结构就绪校验与登录/2FA 事务编排 ---

    /// 分页查询用户所有未撤销会话列表；`is_current` 默认置 `false`，由上层结合当前令牌的 `session_id` 标记。
    fn list_sessions<'a>(
        &'a self,
        user: u64,
        page: crate::auth::session_list::SessionPage,
    ) -> StoreFuture<'a, (Vec<crate::auth::session_list::SessionItem>, u64)> {
        Box::pin(async move {
            let binds = BindMap::from([
                ("user_id".into(), DbValue::I64(user as i64)),
                ("start_row".into(), DbValue::F64(page.start)),
                ("end_row".into(), DbValue::F64(page.end)),
            ]);
            let rows = self.executor.query(SESSION_LIST_SQL, binds).await?;
            let total = u64::try_from(rows.first().map_or(0, |row| row_number(row, "TOTAL")))
                .map_err(|_| SessionStoreError)?;
            Ok((
                rows.iter()
                    .filter_map(|row| {
                        // 过滤 LEFT JOIN 空页占位行（SESSION_ID 为空字符串）
                        let session_id = row_text(row, "SESSION_ID");
                        if session_id.is_empty() {
                            return None;
                        }
                        Some(crate::auth::session_list::SessionItem {
                            session_id,
                            device_info: row_text(row, "DEVICE_INFO"),
                            ip_address: row_text(row, "IP_ADDRESS"),
                            last_accessed_at: profile_date(&row_text(row, "LAST_ACCESSED_AT")),
                            created_at: profile_date(&row_text(row, "CREATED_AT")),
                            is_current: false,
                        })
                    })
                    .collect(),
                total,
            ))
        })
    }
    /// 采集并验证媒体模块数据库结构就绪快照。
    fn media_readiness<'a>(&'a self) -> StoreFuture<'a, ()> {
        Box::pin(async move {
            let snapshot = self.executor.media_readiness_snapshot().await?;
            crate::auth::readiness::validate_feature_snapshot(&snapshot, "media")
        })
    }
    /// 采集并验证用户设置模块数据库结构就绪快照。
    fn user_settings_readiness<'a>(&'a self) -> StoreFuture<'a, ()> {
        Box::pin(async move {
            let snapshot = self.executor.user_settings_readiness_snapshot().await?;
            crate::auth::readiness::validate_feature_snapshot(&snapshot, "user-settings")
        })
    }
    /// 采集并验证双因素认证与核心会话表结构就绪快照。
    fn two_factor_readiness<'a>(&'a self) -> StoreFuture<'a, ()> {
        Box::pin(async move {
            let snapshot = self.executor.readiness_snapshot().await?;
            crate::auth::readiness::validate_snapshot(&snapshot)
        })
    }
    /// 按邮箱或用户名检索登录账号；复用 `read_login_account` 以在临时封禁到期时自动解除并重读。
    fn login_account<'a>(
        &'a self,
        account: &'a str,
    ) -> StoreFuture<'a, Option<crate::auth::login::LoginAccount>> {
        const LOOKUP: &str = "SELECT user_id, username, password_hash, status, is_active FROM n_users WHERE email = :account OR username = :account FETCH FIRST 1 ROWS ONLY";
        let binds = BindMap::from([("account".into(), DbValue::String(account.into()))]);
        Box::pin(self.read_login_account(LOOKUP, binds))
    }
    /// 判断用户是否真正启用了 2FA：需同时满足 `n_user_settings.two_factor_enabled != 0` 与 `n_user_two_factor_secrets.enabled_at IS NOT NULL`。
    fn login_two_factor<'a>(&'a self, user: u64) -> StoreFuture<'a, bool> {
        Box::pin(async move {
            let rows = self.executor.query("SELECT NVL(us.two_factor_enabled, 0) AS two_factor_enabled, tf.enabled_at FROM n_users u LEFT JOIN n_user_settings us ON us.user_id = u.user_id LEFT JOIN n_user_two_factor_secrets tf ON tf.user_id = u.user_id WHERE u.user_id = :user_id", user_bind(user)).await?;
            Ok(rows.first().is_some_and(|r| {
                row_number(r, "TWO_FACTOR_ENABLED") != 0
                    && r.get("ENABLED_AT")
                        .is_some_and(|v| !matches!(v, DbValue::Null))
            }))
        })
    }
    /// 写入待验证的 2FA 登录挑战；通过 `guarded_login_write` 保证写入瞬间密码哈希仍与刚校验通过的值一致。
    fn login_challenge<'a>(
        &'a self,
        c: &'a crate::auth::login::LoginChallenge,
    ) -> StoreFuture<'a, bool> {
        Box::pin(async move {
            let mut b = device_bind(&c.device, true);
            b.extend(user_bind(c.user_id));
            b.insert("challenge_id".into(), DbValue::String(c.id.clone()));
            b.insert("remember_me".into(), DbValue::I64(i64::from(c.remember)));
            b.insert(
                "expires_at".into(),
                DbValue::String(oracle_time(&c.expires_at)),
            );
            Ok(self.executor.guarded_login_write(c.user_id, c.verified_password_hash.clone(), ("INSERT INTO n_auth_two_factor_challenges (challenge_id,user_id,remember_me,device_info,device_fingerprint,ip_address,user_agent,expires_at) VALUES (:challenge_id,:user_id,:remember_me,:device_info,:device_fingerprint,:ip_address,:user_agent,CAST(TO_TIMESTAMP_TZ(:expires_at, 'YYYY-MM-DD\"T\"HH24:MI:SS.FF3TZH:TZM') AT LOCAL AS TIMESTAMP))", b), None, Vec::new(), None).await?.is_some())
        })
    }
    /// 原子落库新登录会话并按登录路径打包前置约束语句：
    /// 1. 受信任设备免 2FA 路径（`trusted_device_key`）：刷新未过期、未吊销受信任设备的 `last_used_at` 与设备信息；
    /// 2. 2FA 核验完成路径（`factor_completion`）：原子消费未过期挑战、按需消费一次性恢复码，并在用户勾选记住设备时写入新受信任设备；
    /// 3. 全部前置语句与会话插入由 `guarded_login_write` 在同一事务中执行（并发校验密码哈希与 2FA 密钥未被修改）；
    /// 4. 仅在事务成功返回 `Some(history)` 后才刷新 `n_users.last_login_at`。
    fn login_insert_session<'a>(
        &'a self,
        s: &'a crate::auth::login::LoginSession,
    ) -> StoreFuture<'a, Option<crate::auth::login::LoginHistory>> {
        Box::pin(async move {
            let mut b = device_bind(&s.device, false);
            b.extend(user_bind(s.user_id));
            b.insert("session_id".into(), DbValue::String(s.id.clone()));
            b.insert("access_jti".into(), DbValue::String(s.access_jti.clone()));
            b.insert(
                "refresh_token_hash".into(),
                DbValue::String(s.refresh_hash.clone()),
            );
            b.insert(
                "access_token_expires_at".into(),
                DbValue::String(oracle_time(&s.access_expires_at)),
            );
            b.insert(
                "refresh_token_expires_at".into(),
                DbValue::String(oracle_time(&s.refresh_expires_at)),
            );
            let statement = "INSERT INTO n_auth_sessions (session_id,user_id,access_jti,refresh_token_hash,device_info,device_fingerprint,ip_address,user_agent,access_token_expires_at,refresh_token_expires_at) VALUES (:session_id,:user_id,:access_jti,:refresh_token_hash,:device_info,:device_fingerprint,:ip_address,:user_agent,CAST(TO_TIMESTAMP_TZ(:access_token_expires_at, 'YYYY-MM-DD\"T\"HH24:MI:SS.FF3TZH:TZM') AT LOCAL AS TIMESTAMP),CAST(TO_TIMESTAMP_TZ(:refresh_token_expires_at, 'YYYY-MM-DD\"T\"HH24:MI:SS.FF3TZH:TZM') AT LOCAL AS TIMESTAMP))";
            let mut prerequisites = Vec::new();
            // 路径 A：命中已信任设备，前置条件要求该信任记录仍有效且未吊销
            if let Some(key) = &s.trusted_device_key {
                let mut binds = device_bind(&s.device, true);
                binds.extend(user_bind(s.user_id));
                binds.insert("device_fingerprint".into(), DbValue::String(key.clone()));
                prerequisites.push(("UPDATE n_user_two_factor_trusted_devices
                    SET last_used_at=CURRENT_TIMESTAMP,device_info=:device_info,ip_address=:ip_address,user_agent=:user_agent
                    WHERE user_id=:user_id AND device_fingerprint=:device_fingerprint
                    AND expires_at>CURRENT_TIMESTAMP AND revoked_at IS NULL", binds));
            }
            // 路径 B：刚完成 2FA 核验，原子消费挑战、可选消费恢复码并登记新信任设备
            if let Some(completion) = &s.factor_completion {
                let mut challenge = user_bind(s.user_id);
                challenge.insert("challenge_id".into(), DbValue::String(completion.challenge_id.clone()));
                prerequisites.push(("UPDATE n_auth_two_factor_challenges SET consumed_at=CURRENT_TIMESTAMP
                    WHERE challenge_id=:challenge_id AND user_id=:user_id
                    AND consumed_at IS NULL AND expires_at>CURRENT_TIMESTAMP", challenge));
                if let Some(recovery_id) = completion.recovery_code_id {
                    let mut recovery = user_bind(s.user_id);
                    recovery.insert("recovery_code_id".into(), DbValue::I64(recovery_id as i64));
                    prerequisites.push(("UPDATE n_user_two_factor_recovery_codes SET used_at=CURRENT_TIMESTAMP
                        WHERE recovery_code_id=:recovery_code_id AND user_id=:user_id AND used_at IS NULL", recovery));
                }
                if let Some(remembered) = &completion.remembered_device {
                    let idrows = self.executor.query("SELECT seq_2fa_trusted_device_id.NEXTVAL AS id FROM dual", BindMap::new()).await?;
                    let id = row_id(idrows.first().ok_or(SessionStoreError)?, "ID")?;
                    let mut binds = device_bind(&remembered.device, true);
                    binds.extend(user_bind(s.user_id));
                    binds.insert("trusted_device_id".into(), DbValue::I64(id as i64));
                    binds.insert("expires_at".into(), DbValue::String(oracle_time(&remembered.expires_at)));
                    prerequisites.push(("INSERT INTO n_user_two_factor_trusted_devices
                        (trusted_device_id,user_id,device_fingerprint,device_info,ip_address,user_agent,expires_at)
                        VALUES (:trusted_device_id,:user_id,:device_fingerprint,:device_info,:ip_address,:user_agent,
                        CAST(TO_TIMESTAMP_TZ(:expires_at,'YYYY-MM-DD\"T\"HH24:MI:SS.FF3TZH:TZM') AT LOCAL AS TIMESTAMP))", binds));
                }
            }
            let expected_factor = s
                .factor_completion
                .as_ref()
                .map(|completion| completion.verified_secret.clone());
            let history = self
                .executor
                .guarded_login_write(
                    s.user_id,
                    s.verified_password_hash.clone(),
                    (statement, b),
                    expected_factor,
                    prerequisites,
                    Some(s.device.fingerprint.clone()),
                )
                .await?;
            if history.is_none() {
                return Ok(None);
            }
            self.executor
                .execute(
                    "UPDATE n_users SET last_login_at = CURRENT_TIMESTAMP WHERE user_id = :user_id",
                    user_bind(s.user_id),
                )
                .await?;
            Ok(history)
        })
    }
    /// 记录异地/新设备登录安全告警通知并返回邮件与实时推送投放信息。
    /// 若用户已关闭 `login_alerts` 则返回空投放结构；站内通知入库失败时仅记告警日志并降级，不阻断登录主流程。
    fn record_login_alert<'a>(
        &'a self,
        session: &'a crate::auth::login::LoginSession,
        reason: &'static str,
    ) -> StoreFuture<'a, crate::auth::login::LoginAlertDelivery> {
        Box::pin(async move {
            use crate::auth::login::{LoginAlertDelivery, LOGIN_ALERT_TITLE};
            let rows=self.executor.query("SELECT NVL(us.login_alerts,1) AS login_alerts,NVL(us.email_notification_enabled,1) AS email_notification_enabled,u.email FROM n_users u LEFT JOIN n_user_settings us ON us.user_id=u.user_id WHERE u.user_id=:user_id AND u.is_active=1",user_bind(session.user_id)).await?;
            let Some(row) = rows
                .first()
                .filter(|row| row_number(row, "LOGIN_ALERTS") != 0)
            else {
                return Ok(LoginAlertDelivery::default());
            };
            let email = if row_number(row, "EMAIL_NOTIFICATION_ENABLED") != 0 {
                nullable_text(row, "EMAIL")
            } else {
                None
            };
            let device = &session.device;
            let metadata=serde_json::json!({"session_id":session.id,"device_info":device.info,"device_fingerprint":device.fingerprint,"ip_address":device.ip,"user_agent":device.user_agent}).to_string();
            let message = format!(
                "你的账号刚刚通过{reason}登录：{}",
                if device.info.is_empty() {
                    "unknown"
                } else {
                    &device.info
                }
            );
            // 登录告警通知写入失败时降级放行，避免附属通知故障影响正常签发登录态
            let stored = self
                .store_notification(NotificationInput {
                    user_id: session.user_id,
                    actor_id: None,
                    kind: "login_alert",
                    title: LOGIN_ALERT_TITLE,
                    message: &message,
                    resource_type: Some("auth_session"),
                    resource_id: None,
                    priority: "high",
                    metadata_json: Some(&metadata),
                })
                .await
                .unwrap_or_else(|_| {
                    tracing::warn!("login alert notification storage unavailable");
                    None
                });
            Ok(LoginAlertDelivery {
                email,
                message,
                notification_id: stored.filter(|item| item.push_enabled).map(|item| item.id),
            })
        })
    }

    // --- 资料更新、帖子/资料明细读取、2FA 凭据读取与会话生命周期 ---

    /// 按提交字段集合构造 6 位字段掩码并更新当前用户资料；空字符串映射为 `DbValue::Null` 以支持清空字段，`mask == 0` 时直接空操作返回。
    fn update_self_profile<'a>(
        &'a self,
        user: u64,
        fields: &'a std::collections::BTreeMap<String, String>,
    ) -> StoreFuture<'a, ()> {
        Box::pin(async move {
            let mut mask = 0usize;
            let mut binds = user_bind(user);
            for (index, key) in crate::users::self_profile::PROFILE_KEYS.iter().enumerate() {
                if let Some(value) = fields.get(*key) {
                    mask |= 1 << index;
                    binds.insert(
                        (*key).into(),
                        if value.is_empty() {
                            DbValue::Null
                        } else {
                            DbValue::String(value.clone())
                        },
                    );
                }
            }
            if mask == 0 {
                return Ok(());
            }
            self.executor
                .execute(profile_update_sql(mask), binds)
                .await?;
            Ok(())
        })
    }
    /// 按可见性权限读取单条帖子基础信息并映射为 JSON（附件/标签/提及由上层按需水合）。
    fn read_visible_post<'a>(
        &'a self,
        viewer: Option<u64>,
        id: u64,
    ) -> StoreFuture<'a, Option<serde_json::Value>> {
        Box::pin(async move {
            let rows = self
                .executor
                .query(POST_DETAIL_SQL, post_binds(viewer, id))
                .await?;
            Ok(rows.first().map(|row| post_json(row, viewer)))
        })
    }
    /// 按公开资料视图读取帖子作者信息（含访问者社交关系与隐私脱敏后的在线状态）。
    fn read_post_author<'a>(
        &'a self,
        viewer: Option<u64>,
        id: u64,
    ) -> StoreFuture<'a, Option<serde_json::Value>> {
        Box::pin(async move {
            let mut binds = user_bind(id);
            binds.insert(
                "viewer_id".into(),
                viewer
                    .map(|v| DbValue::I64(v as i64))
                    .unwrap_or(DbValue::Null),
            );
            let rows = self.executor.query(PUBLIC_PROFILE_SQL, binds).await?;
            Ok(rows.first().map(public_profile_json))
        })
    }
    /// 按 `sort_order` 顺序读取帖子挂载的媒体附件列表，并按预览特性开关决定是否输出 `blurhash` 与多尺寸变体。
    fn read_post_media<'a>(&'a self, id: u64) -> StoreFuture<'a, Vec<serde_json::Value>> {
        Box::pin(async move {
            Ok(self
                .executor
                .query(post_media_sql(), post_id_bind(id))
                .await?
                .iter()
                .map(media_json)
                .collect())
        })
    }
    /// 读取帖子关联的标签名称列表（按名称升序）。
    fn read_post_tags<'a>(&'a self, id: u64) -> StoreFuture<'a, Vec<String>> {
        Box::pin(async move {
            Ok(self
                .executor
                .query(POST_TAGS_SQL, post_id_bind(id))
                .await?
                .iter()
                .map(|row| row_text(row, "NAME"))
                .collect())
        })
    }
    /// 读取帖子中 `@` 提及的用户公开资料列表（含访问者关系）。
    fn read_post_mentions<'a>(
        &'a self,
        viewer: Option<u64>,
        id: u64,
    ) -> StoreFuture<'a, Vec<serde_json::Value>> {
        Box::pin(async move {
            Ok(self
                .executor
                .query(POST_MENTIONS_SQL, post_binds(viewer, id))
                .await?
                .iter()
                .map(public_profile_json)
                .collect())
        })
    }
    /// 递增指定帖子的浏览量统计计数。
    fn increment_post_views<'a>(&'a self, id: u64) -> StoreFuture<'a, ()> {
        Box::pin(async move {
            self.executor
                .execute(POST_VIEWS_SQL, post_id_bind(id))
                .await?;
            Ok(())
        })
    }
    /// 以 `viewer` 视角读取 `target` 用户的公开资料（隐私字段由 `public_profile_json` 剥离）。
    fn public_profile<'a>(
        &'a self,
        viewer: u64,
        target: u64,
    ) -> StoreFuture<'a, Option<serde_json::Value>> {
        Box::pin(async move {
            let binds = BindMap::from([
                ("viewer_id".into(), DbValue::I64(viewer as i64)),
                ("user_id".into(), DbValue::I64(target as i64)),
            ]);
            let rows = self.executor.query(PUBLIC_PROFILE_SQL, binds).await?;
            Ok(rows.first().map(public_profile_json))
        })
    }
    /// 读取登录用户本人的完整资料视图（含邮箱、手机号、生日等私有字段，且在线状态固定为 `'online'`）。
    fn login_profile<'a>(&'a self, user: u64) -> StoreFuture<'a, Option<serde_json::Value>> {
        Box::pin(async move {
            let mut b = user_bind(user);
            b.insert("viewer_id".into(), DbValue::I64(user as i64));
            let rows = self.executor.query("SELECT user_id,email,username,avatar_url,display_name,bio,location,website,phone,TO_CHAR(birth_date,'YYYY-MM-DD') AS birth_date,email_verified_at,is_verified,is_active,status,followers_count,following_count,posts_count,likes_count,bookmarks_count,comments_count,'online' AS online_status,(SELECT MAX(s.last_accessed_at) FROM n_auth_sessions s WHERE s.user_id=u.user_id AND s.revoked_at IS NULL) AS last_seen_at,created_at,updated_at,fn_get_user_relationship(:viewer_id,u.user_id) AS relation FROM v_user_profile_self u WHERE u.user_id=:user_id", b).await?;
            Ok(rows.first().map(profile_json))
        })
    }
    /// 查询尚未过期且未消费的 2FA 登录挑战，并校验所属账号处于正常激活态，返回设备指纹与当前密码哈希用于后续 CAS 落库。
    fn challenge_lookup<'a>(
        &'a self,
        id: &'a str,
    ) -> StoreFuture<'a, Option<crate::auth::login::ChallengeRow>> {
        Box::pin(async move {
            let b = BindMap::from([("challenge_id".into(), DbValue::String(id.into()))]);
            let rows=self.executor.query("SELECT c.challenge_id,c.user_id,c.remember_me,c.device_info,c.device_fingerprint,c.ip_address,c.user_agent,u.username,u.password_hash FROM n_auth_two_factor_challenges c JOIN n_users u ON u.user_id=c.user_id WHERE c.challenge_id=:challenge_id AND c.expires_at>CURRENT_TIMESTAMP AND c.consumed_at IS NULL AND u.is_active=1 AND u.status='active'",b).await?;
            rows.first()
                .map(|r| {
                    Ok(crate::auth::login::ChallengeRow {
                        user_id: row_id(r, "USER_ID")?,
                        username: row_text(r, "USERNAME"),
                        verified_password_hash: row_text(r, "PASSWORD_HASH"),
                        remember: row_number(r, "REMEMBER_ME") != 0,
                        device: crate::auth::login::LoginDevice {
                            fingerprint: row_text(r, "DEVICE_FINGERPRINT"),
                            info: row_text(r, "DEVICE_INFO"),
                            ip: row_text(r, "IP_ADDRESS"),
                            user_agent: row_text(r, "USER_AGENT"),
                        },
                    })
                })
                .transpose()
        })
    }
    /// 读取用户的加密 TOTP 密钥密文、IV、认证标签及启用状态。
    fn two_factor_secret<'a>(
        &'a self,
        user: u64,
    ) -> StoreFuture<'a, Option<crate::auth::login::EncryptedSecret>> {
        Box::pin(async move {
            let rows=self.executor.query("SELECT secret_encrypted,secret_iv,secret_auth_tag,enabled_at FROM n_user_two_factor_secrets WHERE user_id=:user_id",user_bind(user)).await?;
            Ok(rows.first().map(|r| crate::auth::login::EncryptedSecret {
                encrypted: row_text(r, "SECRET_ENCRYPTED"),
                iv: row_text(r, "SECRET_IV"),
                tag: row_text(r, "SECRET_AUTH_TAG"),
                enabled: r
                    .get("ENABLED_AT")
                    .is_some_and(|v| !matches!(v, DbValue::Null)),
            }))
        })
    }
    /// 读取用户所有尚未使用的 2FA 恢复码哈希（按创建时间升序）。
    fn recovery_codes<'a>(
        &'a self,
        user: u64,
    ) -> StoreFuture<'a, Vec<crate::auth::login::RecoveryCode>> {
        Box::pin(async move {
            self.executor.query("SELECT recovery_code_id,code_hash FROM n_user_two_factor_recovery_codes WHERE user_id=:user_id AND used_at IS NULL ORDER BY created_at ASC",user_bind(user)).await?.iter().map(|r|Ok(crate::auth::login::RecoveryCode{id:row_id(r,"RECOVERY_CODE_ID")?,hash:row_text(r,"CODE_HASH")})).collect()
        })
    }
    /// 续活当前访问令牌对应的会话并返回匹配更新行数（0 表示令牌失效、会话已撤销或账号已停用）。
    fn touch<'a>(&'a self, claims: &'a TokenClaims) -> StoreFuture<'a, u64> {
        let mut binds = session_binds(claims.user_id, &claims.session_id);
        binds.insert("access_jti".into(), DbValue::String(claims.jti.clone()));
        self.executor.execute(TOUCH_SQL, binds)
    }
    /// 撤销指定用户的单个会话。
    fn revoke<'a>(&'a self, user_id: u64, id: &'a str) -> StoreFuture<'a, u64> {
        self.executor
            .execute(REVOKE_SQL, session_binds(user_id, id))
    }
    /// 撤销除 `current` 外该用户的其余所有活跃会话。
    fn revoke_others<'a>(&'a self, user_id: u64, current: &'a str) -> StoreFuture<'a, u64> {
        self.executor
            .execute(REVOKE_OTHERS_SQL, session_binds(user_id, current))
    }
    /// 按所提供的凭据类型（`AccessJti` 或 `RefreshHash`）精准注销当前会话。
    fn revoke_current<'a>(
        &'a self,
        user_id: u64,
        session: &'a str,
        credential: &'a SessionCredential,
    ) -> StoreFuture<'a, u64> {
        let mut binds = session_binds(user_id, session);
        let sql = match credential {
            SessionCredential::AccessJti(jti) => {
                binds.insert("access_jti".into(), DbValue::String(jti.clone()));
                LOGOUT_ACCESS_SQL
            }
            SessionCredential::RefreshHash(hash) => {
                binds.insert("refresh_token_hash".into(), DbValue::String(hash.clone()));
                LOGOUT_REFRESH_SQL
            }
        };
        self.executor.execute(sql, binds)
    }
    /// 以旧刷新令牌哈希为 CAS 条件原子轮换访问令牌与刷新令牌；将尾部 `Z` 转为 `+00:00` 适配 Oracle `TZH:TZM` 格式。
    fn rotate<'a>(&'a self, rotation: &'a SessionRotation) -> StoreFuture<'a, u64> {
        let mut binds = session_binds(rotation.user_id, &rotation.session_id);
        for (key, value) in [
            ("access_jti", &rotation.access_jti),
            ("refresh_token_hash", &rotation.refresh_hash),
            ("old_refresh_hash", &rotation.old_refresh_hash),
        ] {
            binds.insert(key.into(), DbValue::String(value.clone()));
        }
        for (key, value) in [
            ("access_expires_at", &rotation.access_expires_at),
            ("refresh_expires_at", &rotation.refresh_expires_at),
        ] {
            binds.insert(
                key.into(),
                DbValue::String(value.trim_end_matches('Z').to_owned() + "+00:00"),
            );
        }
        self.executor.execute(ROTATE_SQL, binds)
    }
}
/// 构造 `(:user_id, :session_id)` 会话定位绑定参数表。
fn session_binds(user: u64, id: &str) -> BindMap {
    BindMap::from([
        ("user_id".into(), DbValue::I64(user as i64)),
        ("session_id".into(), DbValue::String(id.into())),
    ])
}

/// 为生产环境连接池 `OraclePool` 实现 `SessionExecutor`。
/// 设计要点：
/// 1. 大多数多语句或跨表事务通过 `OraclePool::run_blocking` 派发至阻塞线程池并在独占连接上执行；
/// 2. 接收借用参数（如 `&StorageUrlPolicy`、`&str`）的方法先在 `async` 块外克隆为拥有值，以满足 `run_blocking` 的 `'static` 闭包约束；
/// 3. 底层连接池与 Oracle 错误统一收敛为 `SessionStoreError`；
/// 4. 涉及未读数或资料状态变更的事务（解封恢复、群聊推进游标、群聊频道变更）在事务提交成功后触发 `unread_events` 广播。
impl SessionExecutor for OraclePool {
    // --- 第三方登录、个人 AI 与媒体私有访问/视觉识别 ---

    fn github_oauth(
        &self,
        operation: crate::auth::github_oauth::Operation,
    ) -> StoreFuture<'_, crate::auth::github_oauth::Outcome> {
        Box::pin(async move {
            self.run_blocking(move |connection| crate::auth::github_oauth::execute(connection, operation))
                .await
                .map_err(|_| SessionStoreError)
        })
    }

    fn passkey(
        &self,
        operation: crate::auth::passkey::Operation,
    ) -> StoreFuture<'_, crate::auth::passkey::Outcome> {
        Box::pin(async move {
            self.run_blocking(move |connection| crate::auth::passkey::execute(connection, operation))
                .await
                .map_err(|_| SessionStoreError)
        })
    }
    fn personal_ai_provider(
        &self,
        user: u64,
        operation: crate::ai::user_provider::Operation,
    ) -> StoreFuture<'_, Result<Option<crate::ai::user_provider::Record>, crate::ai::user_provider::Error>> {
        Box::pin(async move {
            self.run_blocking(move |connection| Ok(crate::ai::user_provider::execute(connection, user, operation)))
                .await.map_err(|_| SessionStoreError)
        })
    }
    /// 直接基于异步连接池查询私有媒体权限与存储路径（无需独占阻塞事务连接）。
    fn lookup_private_media(
        &self,
        viewer_id: i64,
        media_id: i64,
    ) -> StoreFuture<'_, crate::media::private_read::Lookup> {
        Box::pin(crate::media::private_read::lookup(self, viewer_id, media_id))
    }
    /// 在 `OracleTx` 封装下读取归属 `viewer` 的图片资产用于 AI 视觉分析。
    fn owned_vision_image(&self, viewer: i64, media_id: i64) -> StoreFuture<'_, Option<crate::media::vision::Asset>> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::media::vision::owned_image(&crate::db::tx::OracleTx::new(connection), viewer, media_id)
            }).await.map_err(|_| SessionStoreError)
        })
    }
    /// 在 `OracleTx` 事务封装下更新指定媒体的无障碍描述 `alt_text`。
    fn update_media_alt_text(&self, viewer: i64, media_id: i64, alt: Option<String>) -> StoreFuture<'_, crate::media::vision::AltTextUpdate> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::media::vision::update_alt_text(&crate::db::tx::OracleTx::new(connection), viewer, media_id, alt)
            }).await.map_err(|_| SessionStoreError)
        })
    }

    /// 在 `OracleTx` 事务封装下原子校验所有权并删除媒体记录。
    fn delete_media_atomic(
        &self,
        user: u64,
        id: f64,
    ) -> StoreFuture<'_, crate::media::delete::MediaDeleteOutcome> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                let tx = crate::db::tx::OracleTx::new(connection);
                crate::media::delete::run(&tx, user, id)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }

    // --- 推荐反馈、封禁到期自动恢复、受控评论写入与审核事务 ---

    fn write_recommendation_feedback(
        &self,
        actor: u64,
        input: crate::recommendation_feedback::FeedbackInput,
    ) -> StoreFuture<'_, crate::recommendation_feedback::FeedbackOutcome> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::recommendation_feedback::persist(connection, actor, input)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    /// 尝试自动解除已到期封禁；仅当数据库状态真正恢复（`changed == true`）时广播 `profile_changed` 事件通知缓存/实时连接刷新。
    fn restore_expired_ban(&self, user: u64) -> StoreFuture<'_, ()> {
        Box::pin(async move {
            let user = i64::try_from(user).map_err(|_| SessionStoreError)?;
            let changed = self.run_blocking(move |connection| {
                crate::moderation::ban_expiry::restore(connection, user)
            }).await.map_err(|_| SessionStoreError)?;
            if changed { crate::unread_events::profile_changed(user as u64); }
            Ok(())
        })
    }
    /// 在显式 `OracleTx` 事务中先校验 `actor` 是否满足发言风控策略，通过后再执行评论插入：
    /// 仅 `Ok(Some(_))` 路径提交事务；策略拒绝（`Ok(None)`）或数据库报错均立即回滚，保证检查与写入原子一致。
    fn insert_post_comment(
        &self,
        actor: i64,
        sql: &'static str,
        binds: BindMap,
    ) -> StoreFuture<'_, Option<u64>> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                let tx = crate::db::tx::OracleTx::new(connection);
                let result = (|| {
                    // 同一事务连接上执行发帖/评论资格校验（封禁、禁言与风控阈值）
                    if !crate::moderation::publish_policy::allowed(actor, |sql, binds| {
                        crate::direct_history::query(connection, sql, binds)
                    })? {
                        return Ok(None);
                    }
                    Ok(Some(tx.execute(sql, binds)?.rows_affected))
                })();
                if matches!(result, Ok(Some(_))) {
                    tx.commit()?;
                } else {
                    tx.rollback()?;
                }
                result
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn moderate_user(
        &self,
        viewer: u64,
        input: crate::moderation::user_actions::Input,
        storage: crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'_, crate::moderation::user_actions::Outcome> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::moderation::user_actions::execute(connection, viewer, input, storage)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn moderate_posts(
        &self,
        viewer: u64,
        input: crate::moderation::post_actions::Input,
        storage: crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'_, crate::moderation::post_actions::Outcome> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::moderation::post_actions::execute(connection, viewer, input, storage)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn moderation_content(
        &self,
        viewer: u64,
        filters: crate::moderation::content_queue::Filters,
    ) -> StoreFuture<'_, (Vec<serde_json::Value>, i64)> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::moderation::content_queue::execute(connection, viewer, filters)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn moderation_sentiment_samples(
        &self,
        viewer: u64,
        ids: Vec<i64>,
    ) -> StoreFuture<'_, Vec<crate::moderation::content_queue::SentimentSample>> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::moderation::content_queue::sentiment_samples(connection, viewer, &ids)
            }).await.map_err(|_| SessionStoreError)
        })
    }
    fn moderation_users(
        &self,
        filters: crate::moderation::user_queue::Filters,
    ) -> StoreFuture<'_, (Vec<serde_json::Value>, i64)> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::moderation::user_queue::execute(connection, filters)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn moderation_dashboard(
        &self,
        actor: u64,
        operation: crate::moderation::dashboard::Operation,
    ) -> StoreFuture<'_, serde_json::Value> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::moderation::dashboard::execute(connection, actor, operation)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn moderation_report(
        &self,
        viewer: u64,
        operation: crate::moderation::reports::Operation,
    ) -> StoreFuture<'_, crate::moderation::reports::Outcome> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::moderation::reports::execute(connection, viewer, operation)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn moderation_appeal(
        &self,
        viewer: u64,
        operation: crate::moderation::appeals::Operation,
    ) -> StoreFuture<'_, crate::moderation::appeals::Outcome> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::moderation::appeals::execute(connection, viewer, operation)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }

    // --- 账号声明、社交关系、受保护登录写入、注册与群组全量事务委派 ---

    fn write_account_statement(
        &self,
        actor: u64,
        target: u64,
        write: crate::users::statements::StatementWrite,
    ) -> StoreFuture<'_, crate::users::statements::WriteOutcome> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::users::statements::execute(connection, actor, target, write)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn write_user_follow(
        &self,
        actor: u64,
        target: u64,
        remove: bool,
    ) -> StoreFuture<'_, crate::users::follow::FollowOutcome> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::users::follow::write_transaction(connection, actor, target, remove)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn write_user_visibility(
        &self,
        actor: u64,
        target: u64,
        kind: crate::users::visibility::Kind,
        remove: bool,
        expiry: Option<String>,
    ) -> StoreFuture<'_, bool> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::users::visibility::write_transaction(
                    connection, actor, target, kind, remove, expiry,
                )
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn guarded_login_write(
        &self,
        user: u64,
        verified_hash: String,
        write: (&'static str, BindMap),
        expected_factor: Option<crate::auth::login::EncryptedSecret>,
        prerequisites: Vec<(&'static str, BindMap)>,
        fingerprint: Option<String>,
    ) -> StoreFuture<'_, Option<crate::auth::login::LoginHistory>> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::auth::login_write::execute(
                    connection,
                    user,
                    &verified_hash,
                    write,
                    expected_factor,
                    prerequisites,
                    fingerprint,
                )
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn respond_group_invite(
        &self,
        viewer: u64,
        invite: u64,
        accept: bool,
    ) -> StoreFuture<'_, crate::group_invite_response::Outcome> {
        Box::pin(async move {
            self.run_blocking(move |conn| {
                crate::group_invite_response::execute(conn, viewer, invite, accept)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn create_group_invite(
        &self,
        viewer: u64,
        group: u64,
        input: crate::group_invite_create::Input,
    ) -> StoreFuture<'_, crate::group_invite_create::Outcome> {
        Box::pin(async move {
            self.run_blocking(move |conn| {
                crate::group_invite_create::execute(conn, viewer, group, input)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn read_group_invites<'a>(
        &'a self,
        viewer: u64,
        request: crate::group_invite_reads::Request,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_invite_reads::Outcome> {
        let storage = storage.clone();
        Box::pin(async move {
            self.run_blocking(move |conn| {
                crate::group_invite_reads::execute(conn, viewer, request, &storage)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn registration_insert<'a>(
        &'a self,
        record: &'a crate::auth::registration::RegistrationRecord,
        verification_id: &'a str,
    ) -> StoreFuture<'a, crate::auth::registration::Outcome> {
        let record = record.clone();
        let verification_id = verification_id.to_owned();
        Box::pin(async move {
            self.run_blocking(move |conn| {
                crate::auth::registration::execute(conn, &record, &verification_id)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn group_administration<'a>(
        &'a self,
        viewer: u64,
        group: u64,
        operation: crate::group_admin::Operation,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_admin::Outcome> {
        let storage = storage.clone();
        Box::pin(async move {
            self.run_blocking(move |conn| {
                crate::group_admin::execute(conn, viewer, group, operation, &storage)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn write_group_comment<'a>(
        &'a self,
        actor: u64,
        input: crate::group_comment_write::Request,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_comment_write::Outcome> {
        let storage = storage.clone();
        Box::pin(async move {
            self.run_blocking(move |conn| {
                crate::group_comment_write::execute(conn, actor, input, &storage)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn write_group_post<'a>(
        &'a self,
        actor: u64,
        input: crate::group_post_write::Request,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_post_write::Outcome> {
        let storage = storage.clone();
        Box::pin(async move {
            self.run_blocking(move |conn| {
                crate::group_post_write::execute(conn, actor, input, &storage)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn read_group_content<'a>(
        &'a self,
        viewer: u64,
        request: crate::group_content::Request,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_content::Outcome> {
        let storage = storage.clone();
        Box::pin(async move {
            self.run_blocking(move |conn| {
                crate::group_content::execute(conn, viewer, request, &storage)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn read_group_activity<'a>(
        &'a self,
        viewer: u64,
        page: crate::auth::session_list::SessionPage,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_content::Outcome> {
        let storage = storage.clone();
        Box::pin(async move {
            self.run_blocking(move |conn| {
                crate::group_content::execute_activity(conn, viewer, page, &storage)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn create_group<'a>(
        &'a self,
        actor: u64,
        input: crate::group_settings::Patch,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, Option<serde_json::Value>> {
        let storage = storage.clone();
        Box::pin(async move {
            self.run_blocking(move |conn| {
                crate::group_create::execute(conn, actor, input, &storage)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn patch_group_settings<'a>(
        &'a self,
        viewer: u64,
        group: u64,
        patch: crate::group_settings::Patch,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_settings::Outcome> {
        let storage = storage.clone();
        Box::pin(async move {
            self.run_blocking(move |conn| {
                crate::group_settings::execute(conn, viewer, group, patch, &storage)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn dissolve_group(
        &self,
        actor: u64,
        group: u64,
    ) -> StoreFuture<'_, crate::group_dissolution::Outcome> {
        Box::pin(async move {
            self.run_blocking(move |conn| crate::group_dissolution::execute(conn, actor, group))
                .await
                .map_err(|_| SessionStoreError)
        })
    }
    fn transfer_group_ownership(
        &self,
        actor: u64,
        group: u64,
        target: u64,
    ) -> StoreFuture<'_, crate::group_ownership::Outcome> {
        Box::pin(async move {
            self.run_blocking(move |conn| {
                crate::group_ownership::execute(conn, actor, group, target)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn manage_group_admission(
        &self,
        viewer: u64,
        group: u64,
        target: u64,
        action: crate::group_member_admission::Action,
    ) -> StoreFuture<'_, crate::group_member_admission::Outcome> {
        Box::pin(async move {
            self.run_blocking(move |conn| {
                crate::group_member_admission::execute(conn, viewer, group, target, action)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn list_group_members<'a>(
        &'a self,
        viewer: u64,
        group: u64,
        request: crate::group_member_list::Request,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_member_list::Outcome> {
        let storage = storage.clone();
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::group_member_list::execute(connection, viewer, group, request, &storage)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn change_group_membership(
        &self,
        user: u64,
        group: u64,
        change: crate::group_membership::Change,
    ) -> StoreFuture<'_, crate::group_membership::Outcome> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::group_membership::execute(connection, user, group, change)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn list_groups<'a>(
        &'a self,
        viewer: u64,
        request: crate::group_list::Request,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_list::Outcome> {
        let storage = storage.clone();
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::group_list::execute(connection, viewer, request, &storage)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn group_detail<'a>(
        &'a self,
        viewer: u64,
        key: crate::group_detail::GroupLookup,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_detail::GroupDetail> {
        let storage = storage.clone();
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::group_detail::execute(connection, viewer, key, &storage)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn list_chat_members<'a>(
        &'a self,
        user: u64,
        group: u64,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, Option<Vec<serde_json::Value>>> {
        let storage = storage.clone();
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::chat_members::execute(connection, user, group, &storage)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn mutate_chat_message<'a>(
        &'a self,
        user: u64,
        id: u64,
        change: crate::chat_message_mutation::Change,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::chat_message_mutation::Outcome> {
        let storage = storage.clone();
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::chat_message_mutation::execute(connection, user, id, change, &storage)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    // --- 群聊频道消息/状态与一对一私信事务委派 ---

    fn send_chat_message<'a>(
        &'a self,
        user: u64,
        channel: u64,
        input: crate::chat_message_send::Input,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::chat_message_send::Outcome> {
        let storage = storage.clone();
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::chat_message_send::execute(connection, user, channel, input, &storage)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    /// 查询群聊历史消息并在事务提交后检查已读游标是否前移；仅游标推进时触发 `owner_changed` 刷新未读角标。
    fn list_chat_messages<'a>(
        &'a self,
        user: u64,
        channel: u64,
        page: crate::auth::session_list::SessionPage,
        search: crate::chat_message_search::Search,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::chat_message_history::History> {
        let storage = storage.clone();
        Box::pin(async move {
            let committed = self.run_blocking(move |connection| {
                crate::chat_message_history::execute(
                    connection, user, channel, page, &search, &storage,
                )
            })
            .await
            .map_err(|_| SessionStoreError)?;
            Ok(committed.map(|history| {
                if history.cursor_advanced {
                    crate::unread_events::owner_changed(user);
                }
                history.page
            }))
        })
    }
    fn set_chat_channel_status(
        &self,
        user: u64,
        channel: u64,
        operation: crate::chat_channel_status::Operation,
    ) -> StoreFuture<'_, crate::chat_channel_status::Outcome> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::chat_channel_status::execute(connection, user, channel, operation)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    /// 创建/更新/删除群聊频道；若变更影响群内成员未读统计（返回 `Some(audience)`），在事务提交后广播 `audience_changed`。
    fn write_chat_channel(
        &self,
        user: u64,
        id: u64,
        change: crate::chat_channel_write::Change,
    ) -> StoreFuture<'_, Option<serde_json::Value>> {
        Box::pin(async move {
            let result = self.run_blocking(move |connection| {
                crate::chat_channel_write::execute(connection, user, id, change)
            }).await.map_err(|_| SessionStoreError)?;
            Ok(result.map(|(data, audience)| {
                if let Some(audience) = audience {
                    crate::unread_events::audience_changed(audience);
                }
                data
            }))
        })
    }
    fn list_chat_groups(
        &self,
        viewer: u64,
        page: crate::auth::session_list::SessionPage,
    ) -> StoreFuture<'_, (Vec<serde_json::Value>, u64)> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::chat_groups::execute(connection, viewer, page)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn list_chat_channels(
        &self,
        user: u64,
        group: u64,
    ) -> StoreFuture<'_, Option<Vec<serde_json::Value>>> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::chat_channels::execute(connection, user, group)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn list_direct_conversations<'a>(
        &'a self,
        viewer: u64,
        conversation: u64,
        page: crate::auth::session_list::SessionPage,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, (Vec<serde_json::Value>, u64)> {
        let storage = storage.clone();
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::direct_conversations::list_rows(connection, viewer, conversation, page, &storage)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn create_direct_conversation<'a>(
        &'a self,
        viewer: u64,
        target: u64,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::direct_conversations::ConversationCreation> {
        let storage = storage.clone();
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::direct_conversations::create_row(connection, viewer, target, &storage)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn send_direct_message_with_extras<'a>(
        &'a self,
        sender: u64,
        conversation: u64,
        input: crate::direct_send::Input,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::direct_send::DirectSend> {
        let storage = storage.clone();
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::direct_send::execute(connection, sender, conversation, &input, &storage)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn direct_message_extras(
        &self,
        viewer: u64,
        conversation: u64,
        message: u64,
        operation: crate::direct_extras::Operation,
    ) -> StoreFuture<'_, crate::direct_extras::Outcome> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::direct_extras::execute(connection, viewer, conversation, message, operation)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn delete_direct_message(
        &self,
        user: u64,
        conversation: u64,
        message: u64,
    ) -> StoreFuture<'_, crate::direct_delete::DirectDelete> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::direct_delete::execute(connection, user, conversation, message)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn list_direct_history(
        &self,
        viewer: u64,
        conversation: u64,
        page: crate::auth::session_list::SessionPage,
        mark_read: bool,
        search: crate::chat_message_search::Search,
    ) -> StoreFuture<'_, crate::direct_history::DirectHistory> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::direct_history::execute(connection, viewer, conversation, page, mark_read, &search)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn direct_read_status(&self, user: u64, conversation: u64, cursor: Option<u64>) -> StoreFuture<'_, crate::direct_read::Outcome> {
        Box::pin(async move {
            self.run_blocking(move |connection| crate::direct_read::execute(connection, user, conversation, cursor)).await.map_err(|_| SessionStoreError)
        })
    }

    // --- 安全认证、账号/设置、媒体上传与帖子/投票/草稿/密码重置事务委派 ---

    fn apply_factor_mutation<'a>(
        &'a self,
        user: u64,
        m: &'a crate::auth::factor_management::FactorMutation,
    ) -> StoreFuture<'a, crate::auth::factor_management::FactorOutcome> {
        let m = m.clone();
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::auth::factor_management_transaction::execute(connection, user, &m)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn delete_account_atomic<'a>(
        &'a self,
        user: u64,
        old: &'a str,
        new: &'a str,
    ) -> StoreFuture<'a, bool> {
        let (old, new) = (old.to_owned(), new.to_owned());
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::users::account_deletion_transaction::execute(connection, user, &old, &new)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn change_email_atomic<'a>(
        &'a self,
        user: u64,
        email: &'a str,
        id: &'a str,
        hash: &'a str,
    ) -> StoreFuture<'a, crate::users::email_change::EmailChange> {
        let (email, id, hash) = (email.to_owned(), id.to_owned(), hash.to_owned());
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::users::email_change_transaction::execute(
                    connection, user, &email, &id, &hash,
                )
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn ai_conversation(
        &self,
        user: u64,
        operation: crate::ai::conversation_store::AiOperation,
        policy: crate::ai::conversation_store::ModerationPolicy,
    ) -> StoreFuture<'_, Result<serde_json::Value, crate::ai::conversation_store::Error>> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                Ok(crate::ai::conversation_store::execute_operation(
                    connection, user, operation, &policy,
                ))
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn patch_user_settings<'a>(
        &'a self,
        user: u64,
        patch: &'a crate::users::settings_patch::SettingsPatch,
    ) -> StoreFuture<'a, crate::users::settings_read::SettingsRead> {
        let patch = patch.clone();
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::users::settings_read::execute_patch(connection, user, &patch)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn get_user_settings(
        &self,
        user: u64,
    ) -> StoreFuture<'_, crate::users::settings_read::SettingsRead> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::users::settings_read::execute(connection, user)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    /// 原子登记上传媒体资产：根据 `input.access` 区分公开/私有访问域，
    /// 公开媒体传入 `Some(&policy)` 做存储 URL 规范化，私有媒体传入 `None` 强制校验受保护内容接口路径并清空缩略图直链。
    fn create_media_atomic<'a>(
        &'a self,
        input: &'a crate::media::upload_transaction::MediaUpload,
        policy: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::media::upload_transaction::MediaUploadOutcome<serde_json::Value>>
    {
        let (input, policy) = (input.clone(), policy.clone());
        Box::pin(async move {
            self.run_blocking(move |connection| {
                let public_policy = matches!(
                    &input.access,
                    crate::media::upload_transaction::MediaAccess::Public(_)
                )
                .then_some(&policy);
                Ok(crate::media::upload_transaction::execute(
                    connection,
                    &input,
                    |row| upload_media_json(&row, public_policy),
                ))
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn replace_user_avatar(
        &self,
        input: crate::users::avatar::AvatarUpload,
    ) -> StoreFuture<'_, crate::media::upload_transaction::MediaUploadOutcome<i64>> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                Ok(crate::users::avatar::replace(connection, input))
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn update_post_atomic<'a>(
        &'a self,
        actor: u64,
        id: u64,
        input: &'a crate::posts::update_request::PostUpdateInput,
    ) -> StoreFuture<'a, crate::posts::update_transaction::PostUpdate> {
        let input = input.clone();
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::posts::update_transaction::execute(connection, actor, id, &input)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn create_post_atomic<'a>(
        &'a self,
        actor: u64,
        input: &'a crate::posts::create_request::PostCreateInput,
    ) -> StoreFuture<'a, crate::posts::create_transaction::PostCreation> {
        let input = input.clone();
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::posts::create_transaction::execute(connection, actor, &input)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn read_attached_post_polls(
        &self,
        viewer: Option<u64>,
        ids: Vec<u64>,
    ) -> StoreFuture<'_, crate::posts::polls::History> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::posts::polls::read_regular_history(connection, viewer, ids)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn read_attached_post_markdown(
        &self,
        ids: Vec<u64>,
    ) -> StoreFuture<'_, crate::posts::markdown::History> {
        Box::pin(async move {
            self.run_blocking(move |connection| crate::posts::markdown::read_post_history(connection, ids))
                .await
                .map_err(|_| SessionStoreError)
        })
    }
    fn post_poll(
        &self,
        viewer: Option<u64>,
        target: crate::posts::polls::Target,
        operation: crate::posts::polls::Operation,
    ) -> StoreFuture<'_, crate::posts::polls::Outcome> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::posts::polls::execute(connection, viewer, target, operation)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn post_draft<'a>(
        &'a self,
        owner: u64,
        operation: crate::posts::draft_store::Operation,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::posts::draft_store::Outcome> {
        let storage = storage.clone();
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::posts::draft_store::execute(connection, owner, operation, &storage)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn profile_pin(
        &self,
        actor: u64,
        operation: crate::users::profile_pin::Operation,
    ) -> StoreFuture<'_, crate::users::profile_pin::Outcome> {
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::users::profile_pin::execute(connection, actor, operation)
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }
    fn reset_password_atomic<'a>(
        &'a self,
        email: &'a str,
        id: &'a str,
        otp_hash: &'a str,
        new_hash: &'a str,
    ) -> StoreFuture<'a, u64> {
        let (email, id, otp_hash, new_hash) = (
            email.to_owned(),
            id.to_owned(),
            otp_hash.to_owned(),
            new_hash.to_owned(),
        );
        Box::pin(async move {
            self.run_blocking(move |connection| {
                crate::auth::password_reset_transaction::execute(
                    connection, &email, &id, &otp_hash, &new_hash,
                )
            })
            .await
            .map_err(|_| SessionStoreError)
        })
    }

    // --- 启动期表结构就绪度采集与基础 SQL 适配 ---

    fn media_readiness_snapshot(&self) -> StoreFuture<'_, serde_json::Value> {
        Box::pin(async move {
            self.run_blocking(crate::auth::readiness::collect_media_snapshot)
                .await
                .map_err(|_| SessionStoreError)
        })
    }
    fn user_settings_readiness_snapshot(&self) -> StoreFuture<'_, serde_json::Value> {
        Box::pin(async move {
            self.run_blocking(crate::auth::readiness::collect_user_settings_snapshot)
                .await
                .map_err(|_| SessionStoreError)
        })
    }
    fn readiness_snapshot(&self) -> StoreFuture<'_, serde_json::Value> {
        Box::pin(async move {
            self.run_blocking(crate::auth::readiness::collect_snapshot)
                .await
                .map_err(|_| SessionStoreError)
        })
    }
    /// 执行只读 SQL 并返回结果行列表，将连接池异常统一映射为 `SessionStoreError`。
    fn query(&self, sql: &'static str, binds: BindMap) -> StoreFuture<'_, Vec<DbRow>> {
        Box::pin(async move {
            self.query_rows(sql, binds)
                .await
                .map_err(|_| SessionStoreError)
        })
    }
    /// 执行单条写 SQL 并提取 `rows_affected` 受影响行数。
    fn execute(&self, sql: &'static str, binds: BindMap) -> StoreFuture<'_, u64> {
        Box::pin(async move {
            OraclePool::execute(self, sql, binds)
                .await
                .map(|r| r.rows_affected)
                .map_err(|_| SessionStoreError)
        })
    }
    /// 以无参查询方式执行启动期预检语句（仅验证 SQL 解析与目标表/列存在性，丢弃结果行）。
    fn preflight(&self, sql: &'static str) -> StoreFuture<'_, ()> {
        Box::pin(async move {
            self.query_rows(sql, BindMap::new())
                .await
                .map(|_| ())
                .map_err(|_| SessionStoreError)
        })
    }
    /// 检查媒体表是否已包含预览扩展列（`blurhash` 与多尺寸变体路径列）。
    fn preflight_media_preview_columns(&self) -> StoreFuture<'_, ()> {
        Box::pin(async move {
            self.run_blocking(crate::auth::readiness::check_preview_columns)
                .await
                .map_err(|_| SessionStoreError)
        })
    }
}

// --- 通用绑定参数构造、结果行解析与 API JSON 映射辅助函数 ---

/// 构造单参数 `:user_id` 绑定表。
fn user_bind(user: u64) -> BindMap {
    BindMap::from([("user_id".into(), DbValue::I64(user as i64))])
}
/// 从结果行提取指定列的 `i64` 整数值，列缺失或非整型时默认回退为 `0`。
pub(crate) fn row_number(row: &DbRow, key: &str) -> i64 {
    row.get(key).and_then(DbValue::as_i64).unwrap_or_default()
}
/// 提取严格正整数业务主键并校验不超过 JavaScript 安全整数上限（`2^53 - 1 = 9_007_199_254_740_991`），
/// 防止前端 JSON 解析精度丢失；非法或超界值返回 `SessionStoreError`。
fn row_id(row: &DbRow, key: &str) -> Result<u64, SessionStoreError> {
    u64::try_from(row_number(row, key))
        .ok()
        .filter(|n| *n > 0 && *n <= 9_007_199_254_740_991)
        .ok_or(SessionStoreError)
}
/// 从结果行提取指定列的字符串值，列缺失或为 `NULL` 时回退为空字符串。
pub(crate) fn row_text(row: &DbRow, key: &str) -> String {
    row.get(key)
        .and_then(DbValue::as_str)
        .unwrap_or_default()
        .to_owned()
}
/// 将 `v_post_comment_list_item` 查询行映射为前端评论对象 JSON（校验主键合法性并统一 UTC 时间格式）。
fn map_post_comment(row: &DbRow) -> Result<serde_json::Value, SessionStoreError> {
    let date = |key| {
        nullable_text(row, key)
            .map(|s| profile_date(&s))
            .unwrap_or_default()
    };
    Ok(serde_json::json!({
        "comment_id":row_id(row,"COMMENT_ID")?, "post_id":row_id(row,"POST_ID")?, "author_id":row_id(row,"USER_ID")?,
        "parent_comment_id":row.get("PARENT_COMMENT_ID").and_then(DbValue::as_i64),
        "root_comment_id":row.get("ROOT_COMMENT_ID").and_then(DbValue::as_i64),
        "content":row_text(row,"CONTENT"), "stats":{"likes_count":row_number(row,"LIKES_COUNT"),"replies_count":row_number(row,"REPLIES_COUNT")},
        "is_liked":row_number(row,"IS_LIKED")==1, "created_at":date("CREATED_AT"), "updated_at":date("UPDATED_AT")
    }))
}
/// 将 ISO-8601 尾部 `Z` 替换为 `+00:00`，以匹配 Oracle `TO_TIMESTAMP_TZ(..., 'YYYY-MM-DD"T"HH24:MI:SS.FF3TZH:TZM')` 解析格式。
fn oracle_time(value: &str) -> String {
    value.trim_end_matches('Z').to_owned() + "+00:00"
}
/// 构造登录设备元信息绑定表；当 `truncate == true` 时将 `device_fingerprint` 与 `device_info`
/// 截断至最多 200 个 Unicode 标量字符，以适配 2FA 挑战与受信任设备表的列宽约束。
fn device_bind(device: &crate::auth::login::LoginDevice, truncate: bool) -> BindMap {
    let text = |value: &str| {
        if truncate {
            value.chars().take(200).collect()
        } else {
            value.to_owned()
        }
    };
    BindMap::from([
        (
            "device_fingerprint".into(),
            DbValue::String(text(&device.fingerprint)),
        ),
        ("device_info".into(), DbValue::String(text(&device.info))),
        ("ip_address".into(), DbValue::String(device.ip.clone())),
        (
            "user_agent".into(),
            DbValue::String(device.user_agent.clone()),
        ),
    ])
}
/// 将 `v_user_profile_self` 查询行映射为本人完整用户资料 JSON：
/// - 规范化默认头像路径（空值、`/default-avatar.png`、`default-avatar.png` 统一映射为 `/storage/default-avatar.png`）；
/// - 将 `RELATION` 枚举展开为 `relationship` 布尔标志集合（`mutual_follow` 同步视作 `is_following = true`）；
/// - 在线状态固定置为 `"online"`，时间戳经 `profile_date` 转为 UTC RFC3339 毫秒格式。
fn profile_json(r: &DbRow) -> serde_json::Value {
    let relation = row_text(r, "RELATION");
    let avatar = row_text(r, "AVATAR_URL");
    let avatar = avatar.trim();
    let optional = |key| r.get(key).and_then(DbValue::as_str).map(str::to_owned);
    serde_json::json!({"user_id":row_number(r,"USER_ID"),"username":row_text(r,"USERNAME"),"display_name":row_text(r,"DISPLAY_NAME"),"avatar_url":if avatar.is_empty() || avatar=="/default-avatar.png" || avatar=="default-avatar.png" {"/storage/default-avatar.png"} else {avatar},"bio":row_text(r,"BIO"),"location":row_text(r,"LOCATION"),"website":row_text(r,"WEBSITE"),"is_verified":row_number(r,"IS_VERIFIED"),"followers_count":row_number(r,"FOLLOWERS_COUNT"),"following_count":row_number(r,"FOLLOWING_COUNT"),"posts_count":row_number(r,"POSTS_COUNT"),"likes_count":row_number(r,"LIKES_COUNT"),"relationship":{"is_self":relation=="self","is_following":relation=="following" || relation=="mutual_follow","is_blocked":relation=="blocked_by","is_blocking":relation=="blocking","relation":if relation.is_empty(){"none"}else{&relation}},"online_status":"online","last_seen_at":optional("LAST_SEEN_AT").map(|s|profile_date(&s)),"email":row_text(r,"EMAIL"),"phone":row_text(r,"PHONE"),"birth_date":optional("BIRTH_DATE"),"email_verified_at":optional("EMAIL_VERIFIED_AT").map(|s|profile_date(&s)),"is_active":row_number(r,"IS_ACTIVE"),"status":row_text(r,"STATUS"),"created_at":optional("CREATED_AT").map(|s|profile_date(&s)).unwrap_or_default(),"updated_at":optional("UPDATED_AT").map(|s|profile_date(&s)).unwrap_or_default()})
}

/// 构造单参数 `:post_id` 绑定表。
fn post_id_bind(id: u64) -> BindMap {
    BindMap::from([("post_id".into(), DbValue::I64(id as i64))])
}
/// 构造 `(:post_id, :viewer_id)` 绑定表，游客访问时 `:viewer_id` 绑定为 `DbValue::Null`。
fn post_binds(viewer: Option<u64>, id: u64) -> BindMap {
    let mut binds = post_id_bind(id);
    binds.insert(
        "viewer_id".into(),
        viewer
            .map(|v| DbValue::I64(v as i64))
            .unwrap_or(DbValue::Null),
    );
    binds
}
/// 兼容 `F64`、`I64` 及十进制数字字符串，提取有限 `f64` 数值；非法/非有限值或缺失列回退为 `0.0`。
pub(crate) fn row_float(row: &DbRow, key: &str) -> f64 {
    match row.get(key) {
        Some(DbValue::F64(v)) => *v,
        Some(DbValue::I64(v)) => *v as f64,
        Some(v) => v
            .as_str()
            .and_then(|v| v.parse::<f64>().ok())
            .filter(|v| v.is_finite())
            .unwrap_or(0.0),
        None => 0.0,
    }
}
/// 提取可空数值列为 JSON：列不存在或为 `DbValue::Null` 时输出 `null`，否则转为 `f64` JSON 数值。
fn nullable_number(row: &DbRow, key: &str) -> serde_json::Value {
    if row.get(key).is_none_or(|v| matches!(v, DbValue::Null)) {
        serde_json::Value::Null
    } else {
        serde_json::json!(row_float(row, key))
    }
}
/// 提取非空文本列：列缺失、`NULL` 或空字符串均统一返回 `None`。
pub(crate) fn nullable_text(row: &DbRow, key: &str) -> Option<String> {
    row.get(key)
        .and_then(DbValue::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}
/// 将 `v_post_feed_item` 行映射为帖子基础 JSON 骨架。
/// `media`、`tags`、`mentions` 初始置为空数组供上层批量水合；`viewer_state.can_delete` 依据访问者是否等于作者计算。
pub(crate) fn post_json(row: &DbRow, viewer: Option<u64>) -> serde_json::Value {
    let author = row_number(row, "AUTHOR_ID");
    let date = |key| {
        nullable_text(row, key)
            .map(|x| profile_date(&x))
            .unwrap_or_default()
    };
    serde_json::json!({"post_id":row_number(row,"POST_ID"),"author":{"user_id":author},"content":row_text(row,"CONTENT"),"post_type":row_text(row,"POST_TYPE"),"visibility":row_text(row,"VISIBILITY"),"language":row_text(row,"LANGUAGE"),"location":row_text(row,"LOCATION"),"reply_to_post_id":nullable_number(row,"REPLY_TO_POST_ID"),"repost_of_post_id":nullable_number(row,"REPOST_OF_POST_ID"),"quoted_post_id":nullable_number(row,"QUOTED_POST_ID"),"media":[],"tags":[],"mentions":[],"stats":{"likes_count":row_float(row,"LIKES_COUNT"),"comments_count":row_float(row,"COMMENTS_COUNT"),"replies_count":row_float(row,"REPLIES_COUNT"),"retweets_count":row_float(row,"RETWEETS_COUNT"),"views_count":row_float(row,"VIEWS_COUNT"),"engagement_score":row_float(row,"ENGAGEMENT_SCORE")},"viewer_state":{"is_liked":row_number(row,"IS_LIKED")==1,"is_bookmarked":row_number(row,"IS_BOOKMARKED")==1,"can_delete":viewer.is_some_and(|v|v as i64==author)},"created_at":date("CREATED_AT"),"updated_at":date("UPDATED_AT")})
}
/// 将 `n_media_assets` 行映射为媒体附件 JSON；
/// 若开启媒体预览特性且该行包含已发布变体路径，则补充 `blurhash` 与 `variants`（`thumb`/`medium`/`original`）。
pub(crate) fn media_json(row: &DbRow) -> serde_json::Value {
    let mut item=serde_json::json!({"media_id":row_number(row,"MEDIA_ID"),"media_type":row_text(row,"MEDIA_TYPE"),"file_name":row_text(row,"FILE_NAME"),"public_url":row_text(row,"PUBLIC_URL"),"file_size":row_number(row,"FILE_SIZE"),"mime_type":row_text(row,"MIME_TYPE"),"width":nullable_number(row,"WIDTH"),"height":nullable_number(row,"HEIGHT"),"duration":nullable_number(row,"DURATION"),"thumbnail_url":nullable_text(row,"THUMBNAIL_URL"),"alt_text":nullable_text(row,"ALT_TEXT"),"description":nullable_text(row,"DESCRIPTION"),"status":row_text(row,"STATUS"),"created_at":nullable_text(row,"CREATED_AT").map(|x|profile_date(&x)).unwrap_or_default()});
    if crate::media::preview::enabled() {
        if let Some((_, medium)) = crate::media::preview::published_variants(row) {
            item["blurhash"] = row_text(row, "BLURHASH").into();
            item["variants"] = serde_json::json!({"thumb":item["thumbnail_url"],"medium":format!("/storage/{medium}"),"original":item["public_url"]});
        }
    }
    item
}
/// 校验并序列化刚上传的媒体资产行：
/// - 强制要求 `MEDIA_ID > 0`、`FILE_SIZE > 0` 且 `PUBLIC_URL` 非空；
/// - 公开媒体（`Some(policy)`）：经 `normalize_attachment_urls` 按站点存储策略改写完整访问 URL；
/// - 私有媒体（`None`）：强制校验 `public_url` 精确匹配 `/api/v2/media/{id}/content` 鉴权端点，
///   并主动将 `thumbnail_url` 置为 `null` 以防暴露底层对象存储路径。
pub(crate) fn upload_media_json(
    row: &DbRow,
    public_policy: Option<&crate::auth::storage_urls::StorageUrlPolicy>,
) -> Result<serde_json::Value, ()> {
    let id = row_number(row, "MEDIA_ID");
    let public_url = row_text(row, "PUBLIC_URL");
    if id <= 0 || row_number(row, "FILE_SIZE") <= 0 || public_url.is_empty() {
        return Err(());
    }
    let mut result = media_json(row);
    if let Some(policy) = public_policy {
        crate::media::normalize_attachment_urls(policy,&mut result)?;
    } else {
        if crate::media::private_read::content_url(id).as_deref() != Some(public_url.as_str()) {
            return Err(());
        }
        result["thumbnail_url"] = serde_json::Value::Null;
    }
    Ok(result)
}
/// 从完整用户资料映射派生公开资料 JSON：
/// 1. 剥离 `email`、`phone`、`birth_date`、`email_verified_at`、`is_active`、`status`、`created_at`、`updated_at` 等私有/内部字段；
/// 2. 将 `online_status` 收敛为 `online` / `hidden` / `offline` 三态；
/// 3. 当 `online_status == "hidden"` 时强制置空 `last_seen_at`，兜底隐私隐藏不变式。
pub(crate) fn public_profile_json(row: &DbRow) -> serde_json::Value {
    let mut value = profile_json(row);
    let object = value.as_object_mut().expect("profile is an object");
    for key in [
        "email",
        "phone",
        "birth_date",
        "email_verified_at",
        "is_active",
        "status",
        "created_at",
        "updated_at",
    ] {
        object.remove(key);
    }
    let status = row_text(row, "ONLINE_STATUS");
    let status = if status == "online" || status == "hidden" {
        status.as_str()
    } else {
        "offline"
    };
    object.insert("online_status".into(), status.into());
    if status == "hidden" {
        object.insert("last_seen_at".into(), serde_json::Value::Null);
    }
    value
}
/// 将数据库返回的多种时间戳字符串统一归一化为 UTC 毫秒精度 RFC3339（`YYYY-MM-DDTHH:MM:SS.sssZ`）。
/// 依次尝试：标准 RFC3339 -> 带时区偏移的 Oracle `TIMESTAMP WITH TIME ZONE` -> 本地无时区 `TIMESTAMP`；
/// 均无法解析时原样返回，避免阻断响应序列化。
pub(crate) fn profile_date(text: &str) -> String {
    use chrono::{SecondsFormat, TimeZone};
    if let Ok(date) = chrono::DateTime::parse_from_rfc3339(text) {
        return date
            .with_timezone(&chrono::Utc)
            .to_rfc3339_opts(SecondsFormat::Millis, true);
    }
    if let Ok(date) = chrono::DateTime::parse_from_str(text, "%Y-%m-%d %H:%M:%S%.f %:z") {
        return date
            .with_timezone(&chrono::Utc)
            .to_rfc3339_opts(SecondsFormat::Millis, true);
    }
    if let Ok(date) = chrono::NaiveDateTime::parse_from_str(text, "%Y-%m-%d %H:%M:%S%.f") {
        if let Some(local) = chrono::Local.from_local_datetime(&date).earliest() {
            return local
                .with_timezone(&chrono::Utc)
                .to_rfc3339_opts(SecondsFormat::Millis, true);
        }
    }
    text.to_owned()
}

// 资料映射、媒体 URL 规范化与时间戳格式化的单元测试集合。
#[cfg(test)]
mod profile_tests {
    use super::*;
    // 验证公开媒体 URL 策略改写、非法策略/缺列拒绝，以及私有媒体端点校验与缩略图剥离行为。
    #[test]
    fn upload_media_mapping_normalizes_urls_and_rejects_invalid_policy() {
        let row = DbRow::from([
            ("MEDIA_ID".into(), DbValue::I64(12)),
            ("MEDIA_TYPE".into(), DbValue::String("image".into())),
            ("FILE_NAME".into(), DbValue::String("a.png".into())),
            (
                "PUBLIC_URL".into(),
                DbValue::String("/storage/posts/a.png".into()),
            ),
            (
                "THUMBNAIL_URL".into(),
                DbValue::String("/storage/posts/thumb.png".into()),
            ),
            ("FILE_SIZE".into(), DbValue::I64(17)),
            ("MIME_TYPE".into(), DbValue::String("image/png".into())),
            ("WIDTH".into(), DbValue::I64(2)),
            ("HEIGHT".into(), DbValue::I64(3)),
            ("STATUS".into(), DbValue::String("ready".into())),
        ]);
        let policy = crate::auth::storage_urls::StorageUrlPolicy::from_lookup(|key| match key {
            "BASE_URL" => Some("https://example.test".into()),
            "STORAGE_PUBLIC_BASE" => Some("/media".into()),
            _ => None,
        });
        let value = upload_media_json(&row, Some(&policy)).unwrap();
        assert_eq!(
            value["public_url"],
            "https://example.test/media/posts/a.png"
        );
        assert_eq!(
            value["thumbnail_url"],
            "https://example.test/media/posts/thumb.png"
        );
        assert_eq!(value["width"], 2.0);
        assert!(value["duration"].is_null());
        let invalid = crate::auth::storage_urls::StorageUrlPolicy::from_lookup(|key| {
            (key == "STORAGE_PUBLIC_BASE").then(|| "//".into())
        });
        assert!(upload_media_json(&row, Some(&invalid)).is_err());
        assert!(upload_media_json(&DbRow::new(), Some(&policy)).is_err());
        assert!(upload_media_json(&row, None).is_err());
        let mut private = row;
        private.insert(
            "PUBLIC_URL".into(),
            DbValue::String("/api/v2/media/12/content".into()),
        );
        let value = upload_media_json(&private, None).unwrap();
        assert_eq!(value["public_url"], "/api/v2/media/12/content");
        assert!(value["thumbnail_url"].is_null());
        assert!(value.get("access_scope").is_none());
    }
    // 验证 `profile_json` 输出结构与跨端共享契约夹具 `user-self-profile.json` 严格一致。
    #[test]
    fn self_profile_mapping_matches_shared_fixture() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../contracts/scenarios/user-self-profile.json"
        ))
        .unwrap();
        let mut row = DbRow::new();
        for (key, value) in [
            ("USERNAME", "selfuser"),
            ("EMAIL", "self@example.test"),
            ("DISPLAY_NAME", "New User"),
            ("STATUS", "active"),
            ("RELATION", "self"),
            ("EMAIL_VERIFIED_AT", "2026-01-02T03:04:05.000Z"),
            ("CREATED_AT", "2026-01-02T03:04:05.000Z"),
            ("UPDATED_AT", "2026-01-02T03:04:05.000Z"),
        ] {
            row.insert(key.into(), DbValue::String(value.into()));
        }
        row.insert("USER_ID".into(), DbValue::I64(42));
        row.insert("IS_ACTIVE".into(), DbValue::I64(1));
        assert_eq!(profile_json(&row), fixture["profile"]);
    }
    // 验证 Oracle 本地/带偏移时间戳转换为 UTC 毫秒格式，以及带空白字符的默认头像路径归一化。
    #[test]
    fn oracle_timestamp_and_whitespace_avatar_map_like_default_nuxt_shape() {
        use chrono::TimeZone;
        let text = oracle::sql_type::Timestamp::new(2017, 8, 9, 11, 22, 33, 500_000_000)
            .unwrap()
            .to_string();
        let expected = chrono::Local
            .with_ymd_and_hms(2017, 8, 9, 11, 22, 33)
            .earliest()
            .unwrap()
            .with_timezone(&chrono::Utc)
            .format("%Y-%m-%dT%H:%M:%S.500Z")
            .to_string();
        let row = DbRow::from([
            (
                "AVATAR_URL".into(),
                DbValue::String(" /default-avatar.png ".into()),
            ),
            ("CREATED_AT".into(), DbValue::String(text)),
        ]);
        let profile = profile_json(&row);
        assert_eq!(profile["avatar_url"], "/storage/default-avatar.png");
        assert_eq!(profile["created_at"], expected);
        assert_eq!(
            profile_date("2017-08-09 11:22:33.500 -08:00"),
            "2017-08-09T19:22:33.500Z"
        );
    }
    // 验证公开资料映射绝不泄露私有字段，且在线状态隐藏时同步清空 `last_seen_at`。
    #[test]
    fn public_profile_never_exposes_private_fields_or_hidden_activity() {
        let row = DbRow::from([
            ("USER_ID".into(), DbValue::I64(7)),
            (
                "EMAIL".into(),
                DbValue::String("private@example.test".into()),
            ),
            ("PHONE".into(), DbValue::String("secret".into())),
            ("ONLINE_STATUS".into(), DbValue::String("hidden".into())),
            (
                "LAST_SEEN_AT".into(),
                DbValue::String("2026-01-02T03:04:05Z".into()),
            ),
            ("RELATION".into(), DbValue::String("following".into())),
        ]);
        let value = public_profile_json(&row);
        assert_eq!(value["online_status"], "hidden");
        assert!(value["last_seen_at"].is_null());
        assert_eq!(value["relationship"]["is_following"], true);
        for key in [
            "email",
            "phone",
            "birth_date",
            "email_verified_at",
            "status",
            "is_active",
            "created_at",
            "updated_at",
        ] {
            assert!(value.get(key).is_none());
        }
    }
}
