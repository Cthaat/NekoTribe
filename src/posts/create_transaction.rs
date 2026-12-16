// 帖子创建事务模块。
// 负责在单个数据库事务内原子化完成普通帖/回复/转发/引用帖的主表写入、媒体行级锁与绑定、
// 标签合并挂载、@提及写入以及可选投票与 Markdown 长文落库。
// 上游可由发帖接口经 `execute`/`run` 独立提交，或由草稿发布流程经 `create_in_transaction` 嵌入外层事务；
// 下游协作对象包括发布风控策略、私密媒体绑定规则及投票/Markdown 子模块。

use crate::{
    auth::login::js_trim,
    db::{
        oracle::{BindMap, DbError},
        tx::OracleTx,
        value::DbValue,
    },
    media::private_bind::{self, Target},
    posts::{create_request::PostCreateInput, markdown, polls},
};

/// JavaScript 安全正整数上限（2^53 - 1），用于校验用户与帖子 ID 边界。
const MAX_SAFE_ID: u64 = 9_007_199_254_740_991;
/// 前置检查被引用原帖是否存在、未删除且对当前作者可见。
const REFERENCE_SQL: &str = "SELECT p.post_id FROM n_posts p WHERE p.post_id=:post_id AND p.is_deleted=0 AND fn_can_view_post(:user_id,p.post_id)=1";
/// 从 Oracle 序列获取新帖子主键 ID。
const NEXT_POST_SQL: &str = "SELECT seq_post_id.NEXTVAL AS id FROM dual";
/// 普通帖无引用原帖时的主表插入语句。
const INSERT_POST_SQL: &str = "INSERT INTO n_posts (post_id,author_id,content,post_type,reply_to_post_id,repost_of_post_id,quoted_post_id,visibility,language,location) SELECT :post_id,:author_id,:content,:post_type,:reply_to_post_id,:repost_of_post_id,:quoted_post_id,:visibility,'zh',:location FROM dual";
/// 回复/转发/引用帖的原子条件插入语句，利用 `WHERE EXISTS` 防止原帖在校验后被并发删除或设为不可见。
const INSERT_REFERENCED_POST_SQL: &str = "INSERT INTO n_posts (post_id,author_id,content,post_type,reply_to_post_id,repost_of_post_id,quoted_post_id,visibility,language,location) SELECT :post_id,:author_id,:content,:post_type,:reply_to_post_id,:repost_of_post_id,:quoted_post_id,:visibility,'zh',:location FROM dual WHERE EXISTS (SELECT 1 FROM n_posts p WHERE p.post_id=:source_post_id AND p.is_deleted=0 AND fn_can_view_post(:author_id,p.post_id)=1)";
/// 将已校验归属与状态的媒体资产挂载到帖子并记录展示序号（供创建与编辑事务共用）。
pub(super) const INSERT_MEDIA_SQL: &str = "INSERT INTO n_post_media (post_id,media_id,sort_order) SELECT :post_id,media_id,:sort_order FROM n_media_assets WHERE media_id=:media_id AND owner_user_id=:user_id AND status IN ('uploaded','processing','ready')";
/// 对待挂载的媒体资产加行级排他锁，校验所有者与可用状态并读取 `storage_key` 以判定私密绑定规则。
const LOCK_MEDIA_SQL: &str = "SELECT media_id,storage_key FROM n_media_assets WHERE media_id=:media_id AND owner_user_id=:user_id AND status IN ('uploaded','processing','ready') FOR UPDATE";

/// 按固定升序锁定待挂载媒体资产并校验私密绑定约束，防止并发发帖/改帖交叉锁死锁。
///
/// 若任一媒体不存在、非当前用户所有、状态不可用或不满足 `private_bind::can_attach`，立即返回 `Ok(false)`。
pub(super) fn lock_post_media<T: PostCreateTransaction>(
    tx: &T,
    actor: u64,
    media: &[f64],
    target: Target,
) -> Result<bool, DbError> {
    // 统一按 `media_id` 升序加锁，保证多事务并发引用重叠媒体集时获取行锁顺序一致。
    let mut ordered = media.to_vec();
    ordered.sort_by(f64::total_cmp);
    for id in ordered {
        let binds = BindMap::from([
            ("media_id".into(), DbValue::F64(id)),
            ("user_id".into(), DbValue::I64(actor as i64)),
        ]);
        let rows = tx.query(LOCK_MEDIA_SQL, binds)?;
        let Some(row) = rows.first() else {
            return Ok(false);
        };
        if !private_bind::can_attach(tx, row, DbValue::F64(id), target)? {
            return Ok(false);
        }
    }
    Ok(true)
}
/// 按小写归一化名称幂等合并话题标签到全局标签表（不存在时分配新 `tag_id`）。
pub(super) const MERGE_TAG_SQL: &str = "MERGE INTO n_tags t USING (SELECT :name AS name, LOWER(:name) AS name_lower FROM dual) src ON (t.name_lower=src.name_lower) WHEN NOT MATCHED THEN INSERT (tag_id,name,name_lower) VALUES (seq_tag_id.NEXTVAL,src.name,src.name_lower)";
/// 幂等关联帖子与话题标签，避免同一帖子重复插入相同标签。
pub(super) const ATTACH_TAG_SQL: &str = "INSERT INTO n_post_tags (post_id,tag_id) SELECT :post_id,tag_id FROM n_tags WHERE name_lower=LOWER(:name) AND NOT EXISTS (SELECT 1 FROM n_post_tags WHERE post_id=:post_id AND tag_id=n_tags.tag_id)";
/// 幂等写入帖子 @提及 记录，仅对真实存在的目标用户生效且防止重复提及。
pub(super) const ATTACH_MENTION_SQL: &str = "INSERT INTO n_post_mentions (post_id,mentioned_user_id) SELECT :post_id,user_id FROM n_users WHERE user_id=:user_id AND NOT EXISTS (SELECT 1 FROM n_post_mentions WHERE post_id=:post_id AND mentioned_user_id=:user_id)";

/// 发帖事务的业务结果枚举，用于向上游映射精确的 HTTP 状态码与错误信息。
#[derive(Debug, PartialEq, Eq)]
pub enum PostCreation {
    /// 帖子及所有关联资源创建成功，携带新生成的 `post_id`。
    Created(u64),
    /// 回复/转发/引用的原帖不存在、已删除或当前用户无权查看。
    ReferenceUnavailable,
    /// 至少一个媒体附件不存在、非本人所有、状态不可用或违反私密媒体绑定策略。
    MediaUnavailable,
    /// 非转发帖的正文与有效媒体列表均为空。
    ContentEmpty,
    /// 事务层防线校验发现非法参数（如越界 ID、无效可见性或组合约束冲突）。
    Invalid,
    /// 当前账号命中发布风控策略（如禁言/封禁），禁止发帖。
    PublishForbidden,
    /// 投票功能数据库结构未就绪。
    PollUnavailable,
    /// 投票截止时间不晚于数据库当前时间。
    PollCutoff,
    /// Markdown 长文功能数据库结构未就绪。
    MarkdownUnavailable,
}

// 供测试与内部事务抽象复用的事务 Trait 别名。
#[doc(hidden)]
pub use crate::db::tx::Transaction as PostCreateTransaction;

// 执行发帖流程并由本函数负责提交或回滚事务（独立发帖入口）。
#[doc(hidden)]
pub fn run<T: PostCreateTransaction>(
    tx: &T,
    actor: u64,
    input: &PostCreateInput,
) -> Result<PostCreation, DbError> {
    create(tx, actor, input, true)
}

/// 在调用方已开启的事务中执行发帖写入，不自行 commit/rollback（供草稿发布复用）。
pub(super) fn create_in_transaction<T: PostCreateTransaction>(
    tx: &T,
    actor: u64,
    input: &PostCreateInput,
) -> Result<PostCreation, DbError> {
    create(tx, actor, input, false)
}

/// 发帖事务核心编排：执行参数防线校验、功能就绪检查、序列取号、风控拦截与关联表写入。
///
/// 当 `finalize` 为 `true` 时，仅在 `PostCreation::Created` 时提交事务，其余业务拒绝或错误均回滚。
fn create<T: PostCreateTransaction>(
    tx: &T,
    actor: u64,
    input: &PostCreateInput,
    finalize: bool,
) -> Result<PostCreation, DbError> {
    // 事务层二次不变量检查，防止绕过 HTTP 解析层直接调用时写入脏数据。
    let references = [
        input.reply_to_post_id,
        input.repost_of_post_id,
        input.quoted_post_id,
    ];
    if !(1..=MAX_SAFE_ID).contains(&actor)
        || !matches!(
            input.visibility.as_str(),
            "public" | "followers" | "mentioned" | "private"
        )
        || references.iter().flatten().count() > 1
        || (input.poll.is_some() && input.post_type() != "post")
        || (input.markdown.is_some() && input.post_type() != "post")
        || references
            .iter()
            .flatten()
            .any(|id| !(1..=MAX_SAFE_ID).contains(id))
        || input
            .media_ids
            .iter()
            .chain(&input.mention_user_ids)
            .any(|id| !id.is_finite())
    {
        return Ok(PostCreation::Invalid);
    }
    // 媒体 ID 去重并截断为最多 4 个；非转发帖不允许正文与媒体同时为空。
    let media = unique_ids(&input.media_ids, 4);
    if input.post_type() != "repost" && js_trim(&input.content).is_empty() && media.is_empty() {
        return Ok(PostCreation::ContentEmpty);
    }
    // 若携带投票或 Markdown，先验证对应扩展表结构已就绪，避免消耗序列号或半途报错。
    if input.poll.is_some() && polls::require_schema(tx).is_err() {
        return Ok(PostCreation::PollUnavailable);
    }
    if input.markdown.is_some() && markdown::require_schema(tx).is_err() {
        return Ok(PostCreation::MarkdownUnavailable);
    }
    // 提前校验引用原帖是否存在且对作者可见，减少无效的序列递增。
    let source = references.into_iter().flatten().next();
    if let Some(source) = source {
        let rows = tx.query(
            REFERENCE_SQL,
            BindMap::from([
                ("post_id".into(), DbValue::I64(source as i64)),
                ("user_id".into(), DbValue::I64(actor as i64)),
            ]),
        )?;
        if rows.is_empty() {
            return Ok(PostCreation::ReferenceUnavailable);
        }
    }
    // 分配新帖子 ID 并校验其处于安全正整数范围内。
    let rows = tx.query(NEXT_POST_SQL, BindMap::new())?;
    let id = rows
        .first()
        .and_then(|row| row.get("ID"))
        .and_then(DbValue::as_i64)
        .and_then(|id| u64::try_from(id).ok())
        .filter(|id| (1..=MAX_SAFE_ID).contains(id))
        .ok_or_else(|| DbError::ExpectedNumber("ID".into()))?;

    // 先检查账号发布风控策略，通过后再写入帖子主表及全部附属关联表。
    let result=(|| {
        if !crate::moderation::publish_policy::allowed(actor as i64,|sql,binds|tx.query(sql,binds))? {
            return Ok(PostCreation::PublishForbidden);
        }
        write_post(tx, actor, id, source, input, &media)
    })();
    if !finalize {
        return result;
    }
    // 根据执行结果决定提交或回滚事务。
    match result {
        Ok(PostCreation::Created(id)) => {
            if let Err(error) = tx.commit() {
                // A failed commit may already have reached Oracle. Rollback is
                // best effort and cannot establish that the post was not saved.
                let _ = tx.rollback();
                return Err(error);
            }
            Ok(PostCreation::Created(id))
        }
        Ok(outcome) => {
            tx.rollback()?;
            Ok(outcome)
        }
        Err(error) => {
            tx.rollback()?;
            Err(error)
        }
    }
}

/// 在当前事务中依次写入帖子主记录、媒体附件、话题标签、@提及、投票与 Markdown 正文。
fn write_post<T: PostCreateTransaction>(
    tx: &T,
    actor: u64,
    id: u64,
    source: Option<u64>,
    input: &PostCreateInput,
    media: &[f64],
) -> Result<PostCreation, DbError> {
    let mut binds = BindMap::from([
        ("post_id".into(), DbValue::I64(id as i64)),
        ("author_id".into(), DbValue::I64(actor as i64)),
        ("content".into(), nullable_string(&input.content)),
        (
            "post_type".into(),
            DbValue::String(input.post_type().into()),
        ),
        (
            "reply_to_post_id".into(),
            nullable_id(input.reply_to_post_id),
        ),
        (
            "repost_of_post_id".into(),
            nullable_id(input.repost_of_post_id),
        ),
        ("quoted_post_id".into(), nullable_id(input.quoted_post_id)),
        (
            "visibility".into(),
            DbValue::String(input.visibility.clone()),
        ),
        ("location".into(), nullable_string(&input.location)),
    ]);
    // 存在引用原帖时使用带 `EXISTS` 条件的插入，确保原帖可见性与写入在同一 SQL 内原子校验。
    let sql = if let Some(source) = source {
        binds.insert("source_post_id".into(), DbValue::I64(source as i64));
        INSERT_REFERENCED_POST_SQL
    } else {
        INSERT_POST_SQL
    };
    match tx.execute(sql, binds)? {
        0 => return Ok(PostCreation::ReferenceUnavailable),
        1 => {}
        _ => return Err(DbError::SchemaNotReady),
    }
    // 锁定并校验全部待绑定媒体，随后按前端传入顺序以 1-based `sort_order` 写入关联表。
    if !lock_post_media(tx, actor, media, Target::post(id as i64, &input.visibility))? {
        return Ok(PostCreation::MediaUnavailable);
    }
    for (index, media_id) in media.iter().enumerate() {
        let attached = tx.execute(
            INSERT_MEDIA_SQL,
            BindMap::from([
                ("post_id".into(), DbValue::I64(id as i64)),
                ("media_id".into(), DbValue::F64(*media_id)),
                ("sort_order".into(), DbValue::I64(index as i64 + 1)),
                ("user_id".into(), DbValue::I64(actor as i64)),
            ]),
        )?;
        if attached != 1 {
            return Ok(PostCreation::MediaUnavailable);
        }
    }
    // 合并并关联最多 20 个去重后的话题标签。
    for tag in unique_tags(&input.tag_names) {
        tx.execute(
            MERGE_TAG_SQL,
            BindMap::from([("name".into(), DbValue::String(tag.to_owned()))]),
        )?;
        tx.execute(
            ATTACH_TAG_SQL,
            BindMap::from([
                ("post_id".into(), DbValue::I64(id as i64)),
                ("name".into(), DbValue::String(tag.to_owned())),
            ]),
        )?;
    }
    // 写入最多 50 个去重后的 @提及 用户关系。
    for mentioned in unique_ids(&input.mention_user_ids, 50) {
        tx.execute(
            ATTACH_MENTION_SQL,
            BindMap::from([
                ("post_id".into(), DbValue::I64(id as i64)),
                ("user_id".into(), DbValue::F64(mentioned)),
            ]),
        )?;
    }
    // 可选挂载投票与 Markdown 长文；若投票截止时间早于当前库时间则中止并返回 `PollCutoff`。
    if let Some(draft) = &input.poll {
        if !polls::attach(tx, polls::Target::Regular(id as i64), draft)? {
            return Ok(PostCreation::PollCutoff);
        }
    }
    if let Some(body) = &input.markdown {
        markdown::attach(tx, markdown::Source::Post(id as i64), body)?;
    }
    Ok(PostCreation::Created(id))
}

/// 将可选的 `u64` ID 转换为数据库绑定值（`None` 映射为 `NULL`）。
fn nullable_id(id: Option<u64>) -> DbValue {
    id.map(|id| DbValue::I64(id as i64))
        .unwrap_or(DbValue::Null)
}

/// 将字符串转换为数据库绑定值；空串统一归一化为 `NULL` 以对齐 Oracle 空串语义。
pub(super) fn nullable_string(value: &str) -> DbValue {
    if value.is_empty() {
        DbValue::Null
    } else {
        DbValue::String(value.to_owned())
    }
}

/// 按首次出现顺序对浮点数 ID 列表去重，并截断至最多 `limit` 条。
pub(super) fn unique_ids(values: &[f64], limit: usize) -> Vec<f64> {
    let mut unique = Vec::with_capacity(limit);
    for value in values {
        if !unique.contains(value) {
            unique.push(*value);
            if unique.len() == limit {
                break;
            }
        }
    }
    unique
}

/// 对标签列表执行 JS 空白裁剪、去除前导 `#`、过滤空串并保序去重，最多保留 20 个标签。
pub(super) fn unique_tags(values: &[String]) -> Vec<&str> {
    let mut unique = Vec::with_capacity(20);
    for value in values {
        let value = js_trim(value);
        let value = js_trim(value.strip_prefix('#').unwrap_or(value));
        if !value.is_empty() && !unique.contains(&value) {
            unique.push(value);
            if unique.len() == 20 {
                break;
            }
        }
    }
    unique
}

/// 在真实 Oracle 连接上启动并执行独立发帖事务。
pub fn execute(
    connection: &oracle::Connection,
    actor: u64,
    input: &PostCreateInput,
) -> Result<PostCreation, DbError> {
    run(&OracleTx::new(connection), actor, input)
}
