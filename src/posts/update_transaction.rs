// 帖子局部更新 Oracle 原子事务模块。
// 核心流程：校验 ID 边界与发帖风控 -> 对目标帖子加 `FOR UPDATE` 行锁，检查未删除与作者归属 -> 校验普通帖 Markdown 限制、公开可见性私有媒体保护及非转发帖正文/媒体非全空约束 -> 按需调用 `post_revision_lifecycle::archive` 归档旧版快照 -> 动态更新 `n_posts` 并全量重写传入的媒体、标签、提及与 Markdown 关联 -> 仅当全部成功返回 `PostUpdate::Updated` 时提交事务，其余分支一律回滚。
// 关键不变量：仅 `post_type == "post"` 的普通帖支持 Markdown 与编辑历史归档；修改可见性为 `public` 时严禁保留私密绑定媒体；开启历史归档时非空 `content` 通过 CLOB 写入避免超过 4000 字节截断。

use crate::{
    auth::login::js_trim,
    db::{
        oracle::{BindMap, DbError},
        tx::OracleTx,
        value::DbValue,
    },
    media::private_bind::{self, Target},
    posts::{
        create_transaction::{
            lock_post_media, nullable_string, unique_ids, unique_tags, PostCreateTransaction,
            ATTACH_MENTION_SQL, ATTACH_TAG_SQL, INSERT_MEDIA_SQL, MERGE_TAG_SQL,
        },
        markdown,
        update_request::PostUpdateInput,
    },
};
/// 帖子原子更新事务的领域结果枚举，交由 `posts::update` 映射为 HTTP 响应。
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum PostUpdate {
    Updated,
    Missing,
    NotOwner,
    MediaUnavailable,
    ContentEmpty,
    Invalid,
    PublishForbidden,
    MarkdownUnavailable,
    RevisionsUnavailable,
    MarkdownNotAllowed,
}

/// 不启用编辑历史归档的帖子更新事务入口（主要用于抽象事务测试与离线场景）。
pub fn run<T: PostCreateTransaction>(
    tx: &T,
    actor: u64,
    id: u64,
    input: &PostUpdateInput,
) -> Result<PostUpdate, DbError> {
    run_with_history(tx, actor, id, input, None)
}

/// 校验操作者与帖子 ID 处于 JS 安全正整数范围，并在显式事务提交/回滚保护下执行 `write`。
fn run_with_history<T: PostCreateTransaction>(
    tx: &T,
    actor: u64,
    id: u64,
    input: &PostUpdateInput,
    history: Option<&oracle::Connection>,
) -> Result<PostUpdate, DbError> {
    if !(1..=9_007_199_254_740_991).contains(&actor) || !(1..=9_007_199_254_740_991).contains(&id) {
        return Ok(PostUpdate::Invalid);
    }
    match write(tx, actor, id, input, history) {
        Ok(PostUpdate::Updated) => {
            if let Err(error) = tx.commit() {
                let _ = tx.rollback();
                return Err(error);
            };
            Ok(PostUpdate::Updated)
        }
        Ok(result) => {
            tx.rollback()?;
            Ok(result)
        }
        Err(error) => {
            tx.rollback()?;
            Err(error)
        }
    }
}

/// 帖子更新事务主体：依次执行风控校验、帖子行锁与归属检查、内容/媒体/Markdown 约束检查、旧版快照归档及主表/关联子表写入。
fn write<T: PostCreateTransaction>(
    tx: &T,
    actor: u64,
    id: u64,
    input: &PostUpdateInput,
    history: Option<&oracle::Connection>,
) -> Result<PostUpdate, DbError> {
    // 先校验当前账号是否处于禁言/禁止发布限制中。
    if !crate::moderation::publish_policy::allowed(actor as i64, |sql, binds| tx.query(sql, binds))?
    {
        return Ok(PostUpdate::PublishForbidden);
    }
    // 对目标帖子加排他行锁，串行化并发编辑、删除与历史归档操作。
    let post_bind = BindMap::from([("post_id".into(), DbValue::I64(id as i64))]);
    let rows=tx.query("SELECT author_id,is_deleted,post_type,visibility,DBMS_LOB.SUBSTR(content,4000,1) AS content FROM n_posts WHERE post_id=:post_id FOR UPDATE",post_bind.clone())?;
    let Some(row) = rows.first() else {
        return Ok(PostUpdate::Missing);
    };
    let number = |key: &str| {
        row.get(key)
            .and_then(DbValue::as_i64)
            .ok_or_else(|| DbError::ExpectedNumber(key.into()))
    };
    if number("IS_DELETED")? == 1 {
        return Ok(PostUpdate::Missing);
    };
    if number("AUTHOR_ID")? != actor as i64 {
        return Ok(PostUpdate::NotOwner);
    }
    let kind = row
        .get("POST_TYPE")
        .and_then(DbValue::as_str)
        .unwrap_or_default();
    // 仅普通帖（`post_type == "post"`）参与 B2.1 编辑历史归档与 Markdown 长文支持。
    let history = history.filter(|_| kind == "post");
    if input.markdown.is_some() {
        if kind != "post" {
            return Ok(PostUpdate::MarkdownNotAllowed);
        }
        if markdown::require_schema(tx).is_err() {
            return Ok(PostUpdate::MarkdownUnavailable);
        }
    }
    // 将帖子改为公开可见但未同时替换附件时，禁止原帖继续携带仅限私密帖子绑定的媒体。
    if input.visibility.as_deref() == Some("public")
        && input.media_ids.is_none()
        && private_bind::retains_private(tx, id as i64)?
    {
        return Ok(PostUpdate::MediaUnavailable);
    }
    // 合并更新后生效的正文与附件数，确保非纯转发帖不会在编辑后同时失去正文和全部附件。
    let content = input.content.as_deref().unwrap_or_else(|| {
        row.get("CONTENT")
            .and_then(DbValue::as_str)
            .unwrap_or_default()
    });
    let media_count = if let Some(media) = &input.media_ids {
        unique_ids(media, 4).len()
    } else {
        let counts = tx.query(
            "SELECT COUNT(*) AS total FROM n_post_media WHERE post_id=:post_id",
            post_bind.clone(),
        )?;
        counts
            .first()
            .and_then(|r| r.get("TOTAL"))
            .and_then(DbValue::as_i64)
            .and_then(|n| usize::try_from(n).ok())
            .ok_or_else(|| DbError::ExpectedNumber("TOTAL".into()))?
    };
    if kind != "repost" && js_trim(content).is_empty() && media_count == 0 {
        return Ok(PostUpdate::ContentEmpty);
    }
    // 在覆盖正文或 Markdown 之前先完成旧版本快照归档；归档不可用时整笔更新拒绝回滚。
    if let Some(db) = history {
        if super::post_revision_lifecycle::archive(db, tx, id as i64, input).is_err() {
            return Ok(PostUpdate::RevisionsUnavailable);
        }
    }
    // 按需拼接发生改动的标量字段；启用历史且传入非空正文时改为 CLOB 绑定以完整支持超 4000 字节正文。
    let mut full_content = None;
    let mut fields = Vec::new();
    let mut binds = post_bind.clone();
    binds.insert("user_id".into(), DbValue::I64(actor as i64));
    for (name, value) in [
        ("content", &input.content),
        ("visibility", &input.visibility),
        ("language", &input.language),
        ("location", &input.location),
    ] {
        if let Some(value) = value {
            fields.push(format!("{name}=:{name}"));
            if history.is_some() && name == "content" && !value.is_empty() {
                full_content = Some(value.as_str());
            } else {
                binds.insert(name.into(), nullable_string(value));
            }
        }
    }
    // 只要主表标量或任意关联子表（媒体/标签/提及/Markdown）有传入更新，即推进 `n_posts.updated_at`。
    if !fields.is_empty()
        || input.media_ids.is_some()
        || input.tag_names.is_some()
        || input.mention_user_ids.is_some()
        || input.markdown.is_some()
    {
        fields.push("updated_at=CURRENT_TIMESTAMP".into());
        let sql = format!(
            "UPDATE n_posts SET {} WHERE post_id=:post_id AND author_id=:user_id AND is_deleted=0",
            fields.join(",")
        );
        let changed = if let Some(content) = full_content {
            tx.execute_clob(&sql, binds, "content", content)?
        } else {
            tx.execute(&sql, binds)?
        };
        if changed == 0 {
            return Ok(PostUpdate::Missing);
        };
        if changed != 1 {
            return Err(DbError::SchemaNotReady);
        }
    }
    // 替换附件列表：先按生效可见性加锁校验最多 4 个去重媒体的所有权与私密绑定规则，再清空旧关联并按序重建。
    if let Some(media) = &input.media_ids {
        let media = unique_ids(media, 4);
        let visibility = input.visibility.as_deref().unwrap_or_else(|| {
            row.get("VISIBILITY")
                .and_then(DbValue::as_str)
                .unwrap_or_default()
        });
        if !lock_post_media(tx, actor, &media, Target::post(id as i64, visibility))? {
            return Ok(PostUpdate::MediaUnavailable);
        }
        tx.execute(
            "DELETE FROM n_post_media WHERE post_id=:post_id",
            post_bind.clone(),
        )?;
        for (index, media) in media.into_iter().enumerate() {
            let n = tx.execute(
                INSERT_MEDIA_SQL,
                BindMap::from([
                    ("post_id".into(), DbValue::I64(id as i64)),
                    ("user_id".into(), DbValue::I64(actor as i64)),
                    ("media_id".into(), DbValue::F64(media)),
                    ("sort_order".into(), DbValue::I64(index as i64 + 1)),
                ]),
            )?;
            if n != 1 {
                return Ok(PostUpdate::MediaUnavailable);
            }
        }
    }
    // 替换话题标签关联：清空旧关联后对去重标签逐一 MERGE 标签字典并挂载到帖子。
    if let Some(tags) = &input.tag_names {
        tx.execute(
            "DELETE FROM n_post_tags WHERE post_id=:post_id",
            post_bind.clone(),
        )?;
        for tag in unique_tags(tags) {
            tx.execute(
                MERGE_TAG_SQL,
                BindMap::from([("name".into(), DbValue::String(tag.into()))]),
            )?;
            tx.execute(
                ATTACH_TAG_SQL,
                BindMap::from([
                    ("post_id".into(), DbValue::I64(id as i64)),
                    ("name".into(), DbValue::String(tag.into())),
                ]),
            )?;
        }
    }
    // 替换 @ 提及关联：清空旧记录后按最多 50 个去重用户 ID 重建关联（编辑不重复发送提及通知）。
    if let Some(mentions) = &input.mention_user_ids {
        tx.execute(
            "DELETE FROM n_post_mentions WHERE post_id=:post_id",
            post_bind,
        )?;
        for user in unique_ids(mentions, 50) {
            tx.execute(
                ATTACH_MENTION_SQL,
                BindMap::from([
                    ("post_id".into(), DbValue::I64(id as i64)),
                    ("user_id".into(), DbValue::F64(user)),
                ]),
            )?;
        }
    }
    // 按需更新或清空普通帖 Markdown 长文记录。
    if let Some(body) = &input.markdown {
        markdown::update(tx, id as i64, body.as_deref())?;
    }
    Ok(PostUpdate::Updated)
}

/// 生产环境帖子原子更新入口：根据 `post_revisions::enabled()` 决定是否在更新事务内归档旧版本快照。
pub fn execute(
    connection: &oracle::Connection,
    actor: u64,
    id: u64,
    input: &PostUpdateInput,
) -> Result<PostUpdate, DbError> {
    let history = super::post_revisions::enabled().then_some(connection);
    run_with_history(&OracleTx::new(connection), actor, id, input, history)
}
