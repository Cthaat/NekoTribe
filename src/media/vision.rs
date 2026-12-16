//! Bounded images from authorized media records and unattached-draft metadata writes.
// AI 视觉与审核场景的受限图片读取，以及未挂载草稿图片 `alt_text` 原子修改模块。
// 上游：Axum 路由挂载 `patch_alt_text`；AI 识图/审核流程调用 `owned_image`、`moderation_images`、`current_sources` 与 `load_image`。
// 下游：从 `contracts/requirements/ai-vision.json` 加载固定 SQL 契约，经 `storage::local_http::read_vision_image` 读取并复验图片字节。
// 关键不变量：仅接受 JPEG/PNG/WebP 且单图 ≤ 4 MiB；草稿 `alt_text` 更新前须持行锁确认无任何业务引用；审核图片使用元数据 SHA256 指纹防替换。

use crate::{
    auth::{login::js_trim, sessions::NativeState},
    db::{
        oracle::{BindMap, DbError},
        row::DbRow,
        tx::Transaction,
        value::DbValue,
    },
    httpx::{errors::ApiError, response::V2Response},
    storage::local_http::{LocalStorageConfig, read_vision_image},
};
use axum::{
    Json,
    body::{Body, to_bytes},
    extract::{Path, State},
    http::{Request, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::OnceLock;

/// 单次视觉/审核请求允许携带的最大图片数量。
pub(crate) const MAX_IMAGES: usize = 4;
/// 单张视觉图片的字节大小上限（4 MiB）。
pub(crate) const MAX_IMAGE_BYTES: usize = 4 * 1024 * 1024;
/// 单次视觉请求中所有图片累计字节上限（8 MiB）。
pub(crate) const MAX_TOTAL_IMAGE_BYTES: usize = 8 * 1024 * 1024;
/// 替代文本（`alt_text`）允许的最大 UTF-8 字节长度。
pub(crate) const MAX_ALT_TEXT_BYTES: usize = 500;
/// 合法 ID 上界，与 JavaScript `Number.MAX_SAFE_INTEGER` 对齐。
const MAX_ID: i64 = 9_007_199_254_740_991;

/// 对应 `contracts/requirements/ai-vision.json` 中定义的视觉与草稿元数据 SQL 集合。
#[derive(Deserialize)]
struct Queries {
    owned_image: String,
    lock_owned_image: String,
    image_is_attached: String,
    write_alt_text: String,
    moderation_images: String,
    moderation_image: String,
    moderation_group_images: String,
    moderation_group_image: String,
}

/// 懒加载并永久缓存视觉契约 SQL，保证查询语句与契约规范单一事实源一致。
fn queries() -> &'static Queries {
    #[derive(Deserialize)]
    struct Contract {
        sql: Queries,
    }
    static QUERIES: OnceLock<Contract> = OnceLock::new();
    &QUERIES
        .get_or_init(|| {
            serde_json::from_str(include_str!("../../contracts/requirements/ai-vision.json"))
                .expect("valid image vision contract")
        })
        .sql
}

/// 校验媒体 ID 是否为正数且不超过 JS 安全整数范围。
pub(crate) fn valid_id(id: i64) -> bool {
    (1..=MAX_ID).contains(&id)
}

/// 按 JS `trim()` 语义清洗替代文本并校验长度（≤500 字节）与无控制字符；纯空白归一为 `Ok(None)`。
pub(crate) fn alt_text(value: &str) -> Result<Option<&str>, ()> {
    let text = js_trim(value);
    if text.len() > MAX_ALT_TEXT_BYTES || text.chars().any(char::is_control) {
        return Err(());
    }
    Ok((!text.is_empty()).then_some(text))
}

/// 视觉模型允许消费的图片 MIME 白名单（JPEG / PNG / WebP）。
fn mime_type(value: &str) -> Option<&'static str> {
    match value {
        "image/jpeg" => Some("image/jpeg"),
        "image/png" => Some("image/png"),
        "image/webp" => Some("image/webp"),
        _ => None,
    }
}

/// 已通过 MIME 白名单、大小上限和真实文件头魔数核验的视觉图片字节缓冲区。
pub(crate) struct Image {
    mime: &'static str,
    bytes: Vec<u8>,
}

// 受验图片构造与只读访问器
impl Image {
    /// 校验声明 MIME 与前 1024 字节魔数嗅探结果完全吻合且未超 4 MiB，通过后构造 `Image`。
    pub(crate) fn validated(mime: &str, bytes: Vec<u8>) -> Option<Self> {
        let mime = mime_type(mime)?;
        if bytes.len() > MAX_IMAGE_BYTES
            || super::content_detection::detect_prefix(&bytes[..bytes.len().min(1024)])
                .is_none_or(|data| data.mime != mime)
        {
            return None;
        }
        Some(Self { mime, bytes })
    }

    pub(crate) fn mime(&self) -> &'static str {
        self.mime
    }

    pub(crate) fn bytes(&self) -> &[u8] {
        &self.bytes
    }
}

/// 经数据库权限查询返回的受授权媒体资产投影。
#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Asset {
    pub media_id: i64,
    storage_key: String,
    access_scope: String,
    mime_type: String,
    file_size: i64,
}

// Asset 行解析、容量校验与不可伪造版本指纹生成
impl Asset {
    /// 将数据库查询行反序列化为 `Asset`，缺失核心字段或 `media_id` 越界时返回 `None`。
    fn from_row(row: &DbRow) -> Option<Self> {
        Some(Self {
            media_id: row.get("MEDIA_ID")?.as_i64().filter(|id| valid_id(*id))?,
            storage_key: row.get("STORAGE_KEY")?.as_str()?.into(),
            access_scope: row.get("ACCESS_SCOPE")?.as_str()?.into(),
            mime_type: row.get("MIME_TYPE")?.as_str()?.into(),
            file_size: row.get("FILE_SIZE")?.as_i64()?,
        })
    }

    /// 校验该资产的 MIME 属于视觉白名单且文件大小在 `1..=MAX_IMAGE_BYTES` 区间内，返回精确字节长度。
    pub(crate) fn size(&self) -> Option<usize> {
        mime_type(&self.mime_type)?;
        usize::try_from(self.file_size)
            .ok()
            .filter(|size| (1..=MAX_IMAGE_BYTES).contains(size))
    }

    /// 仅对公开且合规的图片资产生成绑定 `(media_id, storage_key, mime_type, file_size)` 的 SHA256 版本凭证。
    pub(crate) fn source(&self) -> Option<ImageSource> {
        self.size()?;
        if self.access_scope != "public" || !valid_id(self.media_id) || self.storage_key.is_empty()
        {
            return None;
        }
        let value = format!(
            "{}\n{}\n{}\n{}",
            self.media_id, self.storage_key, self.mime_type, self.file_size
        );
        Some(ImageSource {
            media_id: self.media_id,
            version: hex::encode(Sha256::digest(value.as_bytes())),
        })
    }
}

/// 图片资产快照引用：以元数据 SHA256 `version` 防止审核/视觉分析期间图片被替换或篡改。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ImageSource {
    pub media_id: i64,
    pub version: String,
}

/// 从存储层加载视觉图片时的错误分类。
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ImageRead {
    /// 对象缺失、响应头/大小不符或字节魔数与数据库记录不一致。
    Missing,
    /// 资产 MIME 不受支持或文件体积超出视觉处理上限。
    Unsupported,
    /// 底层存储返回非 200/404 的临时异常状态。
    Unavailable,
}

/// 从受控存储端点加载单张视觉图片，并端到端核验 HTTP 状态码、MIME、精确字节数与文件头魔数。
pub(crate) async fn load_image(
    config: LocalStorageConfig,
    asset: &Asset,
) -> Result<Image, ImageRead> {
    let size = asset.size().ok_or(ImageRead::Unsupported)?;
    let response = read_vision_image(config, &asset.storage_key, &asset.access_scope).await;
    match response.status() {
        StatusCode::OK => {}
        StatusCode::NOT_FOUND => return Err(ImageRead::Missing),
        _ => return Err(ImageRead::Unavailable),
    }
    // 严格要求响应头中的 Content-Type 与 Content-Length（若存在）同数据库记录一致，防存储侧漂移
    if response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|h| h.to_str().ok())
        != Some(asset.mime_type.as_str())
        || response
            .headers()
            .get(header::CONTENT_LENGTH)
            .is_some_and(|h| h.to_str().ok().and_then(|v| v.parse::<usize>().ok()) != Some(size))
    {
        return Err(ImageRead::Missing);
    }
    // 将读取上限钉死在数据库记录的精确字节数，随后复核实际长度与真实魔数
    let body = to_bytes(response.into_body(), size)
        .await
        .map_err(|_| ImageRead::Missing)?;
    if body.len() != size {
        return Err(ImageRead::Missing);
    }
    Image::validated(&asset.mime_type, body.to_vec()).ok_or(ImageRead::Missing)
}

/// 构造 `viewer_id` 与 `media_id` 公共绑定参数映射。
fn asset_binds(viewer: i64, media_id: i64) -> BindMap {
    BindMap::from([
        ("viewer_id".into(), DbValue::I64(viewer)),
        ("media_id".into(), DbValue::I64(media_id)),
    ])
}

/// 查询当前用户本人拥有且处于可用状态的单张媒体记录，不满足精确单行匹配时返回 `Ok(None)`。
pub(crate) fn owned_image(
    tx: &impl Transaction,
    viewer: i64,
    media_id: i64,
) -> Result<Option<Asset>, DbError> {
    let rows = tx.query(&queries().owned_image, asset_binds(viewer, media_id))?;
    Ok(match rows.as_slice() {
        [row] => Some(Asset::from_row(row))
            .flatten()
            .filter(|asset| asset.media_id == media_id),
        _ => None,
    })
}

/// 草稿图片 `alt_text` 更新的业务结果枚举。
#[derive(Debug, PartialEq, Eq)]
pub enum AltTextUpdate {
    /// 媒体不存在或不属于当前操作者。
    Missing,
    /// 媒体已挂载到帖子/群帖/消息，不再允许按草稿路径修改。
    Attached,
    /// 替代文本更新并提交成功。
    Updated,
}

/// 在单事务内原子更新未挂载草稿图片的 `alt_text`：
/// 先对本人拥有的资产行加锁，再检查是否存在任意业务引用；仅在未引用时落库并提交，其余分支均显式回滚。
pub(crate) fn update_alt_text(
    tx: &impl Transaction,
    viewer: i64,
    media_id: i64,
    alt: Option<String>,
) -> Result<AltTextUpdate, DbError> {
    let result = (|| {
        // 1. 锁定本人拥有的媒体资产行，串行化与并发发帖挂载之间的竞争
        if tx
            .query(&queries().lock_owned_image, asset_binds(viewer, media_id))?
            .len()
            != 1
        {
            return Ok(AltTextUpdate::Missing);
        }
        // 2. 持锁状态下核查是否已被任何实体引用，已挂载则拒绝修改
        if !tx
            .query(
                &queries().image_is_attached,
                BindMap::from([("media_id".into(), DbValue::I64(media_id))]),
            )?
            .is_empty()
        {
            return Ok(AltTextUpdate::Attached);
        }
        // 3. 写入新的替代文本（None 映射为 SQL NULL）并断言恰好更新一行
        let mut binds = asset_binds(viewer, media_id);
        binds.insert(
            "alt_text".into(),
            alt.map_or(DbValue::Null, DbValue::String),
        );
        if tx.execute(&queries().write_alt_text, binds)? != 1 {
            return Err(DbError::ExpectedNumber("updated image row".into()));
        }
        Ok(AltTextUpdate::Updated)
    })();
    // 仅 Updated 路径提交事务，Missing/Attached/出错一律回滚释放行锁
    match result {
        Ok(AltTextUpdate::Updated) => tx.commit()?,
        _ => tx.rollback()?,
    }
    result
}

/// 查询审核员对指定普通帖子（`post`）或群组帖子（`group_post`）可见且符合公开视觉规格的前 `MAX_IMAGES` 张图片。
pub(crate) fn moderation_images(
    tx: &impl Transaction,
    viewer: i64,
    kind: &str,
    post_id: i64,
) -> Result<Vec<Asset>, DbError> {
    let query = match kind {
        "post" => &queries().moderation_images,
        "group_post" => &queries().moderation_group_images,
        _ => return Ok(Vec::new()),
    };
    Ok(tx
        .query(
            query,
            BindMap::from([
                ("viewer_id".into(), DbValue::I64(viewer)),
                ("post_id".into(), DbValue::I64(post_id)),
            ]),
        )?
        .iter()
        .filter_map(Asset::from_row)
        .filter(|asset| asset.source().is_some())
        .take(MAX_IMAGES)
        .collect())
}

/// 逐一核验一组 `ImageSource` 引用是否仍精确对应目标帖子/群帖当前有效的公开附件及版本摘要。
/// 当 `lock` 为 `true` 时追加 `FOR UPDATE OF p.is_deleted,a.status NOWAIT`，在审核裁决落库前防止帖子被删或媒体状态被改。
pub(crate) fn current_sources(
    tx: &impl Transaction,
    viewer: i64,
    kind: &str,
    post_id: i64,
    references: &[ImageSource],
    lock: bool,
) -> Result<bool, DbError> {
    if !(1..=MAX_IMAGES).contains(&references.len()) {
        return Ok(false);
    }
    let query = match kind {
        "post" => &queries().moderation_image,
        "group_post" => &queries().moderation_group_image,
        _ => return Ok(false),
    };
    let locked_query;
    // 写前复核模式附加非阻塞行锁，避免审核记录写入时遭遇并发删除或状态切换
    let query = if lock {
        locked_query = format!("{query} FOR UPDATE OF p.is_deleted,a.status NOWAIT");
        locked_query.as_str()
    } else {
        query
    };
    for reference in references {
        let mut binds = asset_binds(viewer, reference.media_id);
        binds.insert("post_id".into(), DbValue::I64(post_id));
        let rows = tx.query(query, binds)?;
        let [row] = rows.as_slice() else {
            return Ok(false);
        };
        if Asset::from_row(row)
            .and_then(|asset| asset.source())
            .as_ref()
            != Some(reference)
        {
            return Ok(false);
        }
    }
    Ok(true)
}

/// `PATCH /api/v2/media/{id}` 处理器：允许资源所有者在媒体挂载前更新草稿图片的 `alt_text`。
/// 强制校验路径 ID 为规范十进制正整数、请求体为不超过 4 KiB 的 JSON 对象（拒绝未知字段）且替代文本合法。
pub(crate) async fn patch_alt_text(
    State(state): State<NativeState>,
    Path(id): Path<String>,
    request: Request<Body>,
) -> Response {
    async {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Patch {
            alt_text: String,
        }
        let (parts, body) = request.into_parts();
        let actor = crate::posts::bookmark::interaction_actor(&state, &parts.headers).await?;
        let invalid = || ApiError::bad_request("替代文本参数错误");
        // 通过 `to_string() == id` 排除前导零、正号或空白等非规范数字表达
        let id = id
            .parse::<i64>()
            .ok()
            .filter(|media_id| valid_id(*media_id) && media_id.to_string() == id)
            .ok_or_else(invalid)?;
        let raw = to_bytes(body, 4096).await.map_err(|_| invalid())?;
        // 显式要求 JSON 根节点为对象，防止非对象负载绕过
        if raw.iter().find(|value| !value.is_ascii_whitespace()) != Some(&b'{') {
            return Err(invalid());
        }
        let input: Patch = serde_json::from_slice(&raw).map_err(|_| invalid())?;
        // 在裁剪前即拦截超过 500 字节的原始字符串，避免超长空白填充
        if input.alt_text.len() > MAX_ALT_TEXT_BYTES {
            return Err(invalid());
        }
        let alt = alt_text(&input.alt_text)
            .map_err(|_| invalid())?
            .map(str::to_owned);
        match state
            .repository
            .update_media_alt_text(actor as i64, id, alt.clone())
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?
        {
            AltTextUpdate::Missing => Err(ApiError::not_found("媒体不存在")),
            AltTextUpdate::Attached => Err(ApiError::conflict("媒体正在使用")),
            AltTextUpdate::Updated => {
                Ok(Json(V2Response::ok(json!({"media_id":id,"alt_text":alt}))).into_response())
            }
        }
    }
    .await
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    struct AttachmentStore {
        events: RefCell<Vec<&'static str>>,
        attached: bool,
        available: bool,
    }

    impl Transaction for AttachmentStore {
        fn query(&self, sql: &str, binds: BindMap) -> Result<Vec<DbRow>, DbError> {
            assert_eq!(binds["media_id"], DbValue::I64(7));
            if sql == queries().lock_owned_image {
                self.events.borrow_mut().push("lock");
                assert_eq!(binds["viewer_id"], DbValue::I64(42));
                return Ok(self.available.then(DbRow::new).into_iter().collect());
            }
            if sql == queries().image_is_attached {
                self.events.borrow_mut().push("references");
                return Ok(self.attached.then(DbRow::new).into_iter().collect());
            }
            assert_eq!(sql, queries().moderation_group_image);
            assert_eq!(binds["post_id"], DbValue::I64(11));
            assert_eq!(binds["viewer_id"], DbValue::I64(42));
            self.events.borrow_mut().push("current");
            Ok(self
                .available
                .then(|| {
                    DbRow::from([
                        ("MEDIA_ID".into(), DbValue::I64(7)),
                        (
                            "STORAGE_KEY".into(),
                            DbValue::String("posts/images/42/a.png".into()),
                        ),
                        ("MIME_TYPE".into(), DbValue::String("image/png".into())),
                        ("ACCESS_SCOPE".into(), DbValue::String("public".into())),
                        ("FILE_SIZE".into(), DbValue::I64(100)),
                    ])
                })
                .into_iter()
                .collect())
        }

        fn execute(&self, sql: &str, binds: BindMap) -> Result<u64, DbError> {
            assert_eq!(sql, queries().write_alt_text);
            assert_eq!(binds["alt_text"], DbValue::Null);
            self.events.borrow_mut().push("write");
            Ok(1)
        }

        fn commit(&self) -> Result<(), DbError> {
            self.events.borrow_mut().push("commit");
            Ok(())
        }
        fn rollback(&self) -> Result<(), DbError> {
            self.events.borrow_mut().push("rollback");
            Ok(())
        }
    }

    #[test]
    fn draft_alt_text_update_checks_all_attachments_while_holding_asset_lock() {
        for (available, attached, expected, events) in [
            (
                false,
                false,
                AltTextUpdate::Missing,
                vec!["lock", "rollback"],
            ),
            (
                true,
                true,
                AltTextUpdate::Attached,
                vec!["lock", "references", "rollback"],
            ),
            (
                true,
                false,
                AltTextUpdate::Updated,
                vec!["lock", "references", "write", "commit"],
            ),
        ] {
            let store = AttachmentStore {
                events: RefCell::default(),
                available,
                attached,
            };
            assert_eq!(update_alt_text(&store, 42, 7, None).unwrap(), expected);
            assert_eq!(*store.events.borrow(), events);
        }
    }

    #[test]
    fn group_image_history_checks_exact_attachment_and_metadata_digest() {
        let store = AttachmentStore {
            events: RefCell::default(),
            available: true,
            attached: true,
        };
        let digest = hex::encode(Sha256::digest(b"7\nposts/images/42/a.png\nimage/png\n100"));
        let reference = ImageSource {
            media_id: 7,
            version: digest,
        };
        assert!(
            current_sources(
                &store,
                42,
                "group_post",
                11,
                std::slice::from_ref(&reference),
                false
            )
            .unwrap()
        );
        assert!(
            !current_sources(
                &store,
                42,
                "group_post",
                11,
                &[ImageSource {
                    version: "a".repeat(64),
                    ..reference.clone()
                }],
                false
            )
            .unwrap()
        );
        let removed = AttachmentStore {
            available: false,
            ..store
        };
        assert!(!current_sources(&removed, 42, "group_post", 11, &[reference], false).unwrap());
    }
}
