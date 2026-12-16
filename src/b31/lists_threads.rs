// B3.1 帖子串联（Threads）与自定义用户列表（Lists）模块。
// 提供多条帖子按序串联发布与查询、用户列表 CRUD、成员增删以及基于列表成员聚合的时间线接口。
// 关键不变量：强制执行串联条数（1-25）、单用户列表数（<=20）、单列表成员数（<=200）配额，
// 并对私密资源与双向屏蔽关系实施访问隔离（无权访问统一返回 404 或在时间线中静默过滤）。

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};

use axum::{
    extract::{Path, State},
    http::HeaderMap,
    routing::{get, post},
    Json, Router,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    auth::sessions::NativeState,
    httpx::{errors::ApiError, response::V2Response},
    posts::bookmark::interaction_actor,
};

/// 单次帖子串联允许包含的最大帖子数量。
pub const MAX_THREAD_POSTS: usize = 25;
/// 单个用户最多允许创建的自定义列表数量。
pub const MAX_LISTS_PER_USER: usize = 20;
/// 单个列表最多允许添加的成员数量。
pub const MAX_MEMBERS_PER_LIST: usize = 200;

/// 串联中的单条帖子记录，包含所属串联 ID 与从 1 递增的顺序位置。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadPost {
    pub id: u64,
    pub author_id: u64,
    pub thread_id: u64,
    /// 帖子在所属串联中的序号（从 1 开始）。
    pub thread_position: usize,
    pub content: String,
    /// 可见性级别：`public`、`followers` 或 `private`。
    pub visibility: String,
    pub created_at: String,
}

/// 对外返回的用户列表摘要信息，`member_count` 在读取时由成员集合实时计算。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserListSummary {
    pub id: u64,
    pub owner_id: u64,
    pub name: String,
    pub description: String,
    /// 列表可见性：`public` 或 `private`。
    pub visibility: String,
    pub member_count: usize,
    pub created_at: String,
    pub updated_at: String,
}

/// 进程内存储的列表完整记录，将成员 ID 以集合形式单独维护以保证唯一性。
#[derive(Debug, Clone)]
struct StoredList {
    summary: UserListSummary,
    members: HashSet<u64>,
}

/// 创建帖子串联的请求体；`items` 兼容纯字符串或包含 `content` 字段的 JSON 对象。
#[derive(Debug, Deserialize)]
pub struct CreateThreadInput {
    pub items: Vec<Value>,
    pub visibility: Option<String>,
}

/// 创建自定义用户列表的请求体。
#[derive(Debug, Deserialize)]
pub struct CreateListInput {
    pub name: String,
    pub description: Option<String>,
    pub visibility: Option<String>,
}

/// 局部更新列表元数据的请求体，未提供的字段保持原值不变。
#[derive(Debug, Deserialize, Default)]
pub struct PatchListInput {
    pub name: Option<String>,
    pub description: Option<String>,
    pub visibility: Option<String>,
}

/// 进程内社交内容仓库，统一管理帖子串联、用户列表及双向屏蔽关系。
pub struct SocialStore {
    next_post_id: u64,
    next_thread_id: u64,
    next_list_id: u64,
    posts: HashMap<u64, ThreadPost>,
    lists: HashMap<u64, StoredList>,
    /// 有向屏蔽边集合 `(blocker, blocked)`，判定屏蔽时按双向检查。
    blocked: HashSet<(u64, u64)>,
}

impl Default for SocialStore {
    fn default() -> Self {
        Self {
            next_post_id: 1,
            next_thread_id: 1,
            next_list_id: 1,
            posts: HashMap::new(),
            lists: HashMap::new(),
            blocked: HashSet::new(),
        }
    }
}

/// 获取全局共享的 `SocialStore` 互斥单例，供各 Axum 处理器访问。
fn shared_store() -> &'static Arc<Mutex<SocialStore>> {
    static STORE: OnceLock<Arc<Mutex<SocialStore>>> = OnceLock::new();
    STORE.get_or_init(|| Arc::new(Mutex::new(SocialStore::default())))
}

impl SocialStore {
    /// 记录用户 `a` 对用户 `b` 的屏蔽关系。
    pub fn add_block(&mut self, a: u64, b: u64) {
        self.blocked.insert((a, b));
    }

    /// 检查两用户之间是否存在任意方向的屏蔽关系（双向屏蔽判定）。
    pub fn is_blocked_pair(&self, a: u64, b: u64) -> bool {
        self.blocked.contains(&(a, b)) || self.blocked.contains(&(b, a))
    }

    /// 创建包含 1-25 条帖子的串联。
    ///
    /// 先完成全部条目的格式解析与长度校验，全部合法后再统一分配 ID 并写入，确保失败时无部分写入。
    pub fn create_thread(
        &mut self,
        author_id: u64,
        input: CreateThreadInput,
    ) -> Result<Value, ApiError> {
        if input.items.is_empty() || input.items.len() > MAX_THREAD_POSTS {
            return Err(ApiError::unprocessable("帖子串联长度须为 1-25 条"));
        }
        // 未知或缺失的可见性值默认回落为 `public`。
        let vis = match input.visibility.as_deref() {
            Some("followers") => "followers",
            Some("private") => "private",
            _ => "public",
        };
        // 预先提取并校验全部条目文本，避免中途报错导致串联残缺。
        let mut contents = Vec::with_capacity(input.items.len());
        for item in input.items {
            // 兼容客户端传入纯字符串数组或 `[{"content": "..."}]` 对象数组。
            let text = match item {
                Value::String(s) => s,
                Value::Object(mut m) => match m.remove("content") {
                    Some(Value::String(s)) => s,
                    _ => String::new(),
                },
                _ => String::new(),
            };
            if text.trim().is_empty() || text.chars().count() > 2000 {
                return Err(ApiError::unprocessable("串联条目内容为空或超限"));
            }
            contents.push(text);
        }
        let tid = self.next_thread_id;
        self.next_thread_id += 1;
        let now = Utc::now().to_rfc3339();
        let mut created = Vec::with_capacity(contents.len());
        for (i, content) in contents.into_iter().enumerate() {
            let pid = self.next_post_id;
            self.next_post_id += 1;
            let rec = ThreadPost {
                id: pid,
                author_id,
                thread_id: tid,
                thread_position: i + 1,
                content,
                visibility: vis.into(),
                created_at: now.clone(),
            };
            self.posts.insert(pid, rec.clone());
            created.push(rec);
        }
        Ok(json!({ "threadId": tid, "posts": created }))
    }

    /// 根据任意一条锚点帖子 ID 读取其所属的完整可见串联，并按 `thread_position` 升序返回。
    pub fn get_thread(&self, viewer: u64, post_id: u64) -> Result<Value, ApiError> {
        // 作者本人始终可见；其他观看者仅能查看公开且不存在双向屏蔽关系的帖子。
        let can_view = |p: &ThreadPost| {
            p.author_id == viewer
                || (p.visibility == "public" && !self.is_blocked_pair(viewer, p.author_id))
        };
        // 锚点帖不存在、不可见或被屏蔽均统一返回 404，避免暴露私密帖存在性。
        let anchor = self
            .posts
            .get(&post_id)
            .filter(|p| can_view(p))
            .ok_or_else(|| ApiError::not_found("帖子串联不存在"))?;
        let mut items: Vec<_> = self
            .posts
            .values()
            .filter(|p| p.thread_id == anchor.thread_id && can_view(p))
            .cloned()
            .collect();
        items.sort_by_key(|p| p.thread_position);
        Ok(json!({ "threadId": anchor.thread_id, "posts": items }))
    }

    /// 生成列表对外摘要，并用当前 `members` 集合大小刷新 `member_count`。
    fn summary(list: &StoredList) -> UserListSummary {
        let mut s = list.summary.clone();
        s.member_count = list.members.len();
        s
    }

    /// 列出指定用户拥有的所有列表，按列表 ID 升序排列。
    pub fn owned_lists(&self, owner: u64) -> Vec<UserListSummary> {
        let mut out: Vec<_> = self
            .lists
            .values()
            .filter(|l| l.summary.owner_id == owner)
            .map(Self::summary)
            .collect();
        out.sort_by_key(|l| l.id);
        out
    }

    /// 为用户创建自定义列表，校验单用户 20 个列表上限、名称/简介字符数及可见性枚举。
    pub fn create_list(
        &mut self,
        owner: u64,
        input: CreateListInput,
    ) -> Result<UserListSummary, ApiError> {
        let count = self
            .lists
            .values()
            .filter(|l| l.summary.owner_id == owner)
            .count();
        if count >= MAX_LISTS_PER_USER {
            return Err(ApiError::unprocessable("单个用户最多创建 20 个列表"));
        }
        let name = input.name.trim().to_owned();
        if name.is_empty() || name.chars().count() > 64 {
            return Err(ApiError::unprocessable("列表名称长度须为 1-64 字符"));
        }
        let desc = input.description.unwrap_or_default().trim().to_owned();
        if desc.chars().count() > 256 {
            return Err(ApiError::unprocessable("列表简介最多 256 字符"));
        }
        // 未指定可见性时默认创建为私密列表，遵循最小暴露原则。
        let vis = match input.visibility.as_deref() {
            None | Some("private") => "private",
            Some("public") => "public",
            Some(_) => {
                return Err(ApiError::unprocessable(
                    "visibility 仅支持 public 或 private",
                ))
            }
        };
        let lid = self.next_list_id;
        self.next_list_id += 1;
        let now = Utc::now().to_rfc3339();
        let stored = StoredList {
            summary: UserListSummary {
                id: lid,
                owner_id: owner,
                name,
                description: desc,
                visibility: vis.into(),
                member_count: 0,
                created_at: now.clone(),
                updated_at: now,
            },
            members: HashSet::new(),
        };
        let out = Self::summary(&stored);
        self.lists.insert(lid, stored);
        Ok(out)
    }

    /// 获取单个列表摘要；仅公开列表或列表属主本人可查看，其余情况返回 404。
    pub fn get_list(&self, viewer: u64, list_id: u64) -> Result<UserListSummary, ApiError> {
        let row = self
            .lists
            .get(&list_id)
            .filter(|l| l.summary.visibility == "public" || l.summary.owner_id == viewer)
            .ok_or_else(|| ApiError::not_found("列表不存在"))?;
        Ok(Self::summary(row))
    }

    /// 局部更新列表的名称、简介或可见性；仅列表属主可操作并刷新 `updated_at`。
    pub fn patch_list(
        &mut self,
        actor: u64,
        list_id: u64,
        input: PatchListInput,
    ) -> Result<UserListSummary, ApiError> {
        let row = self
            .lists
            .get_mut(&list_id)
            .filter(|l| l.summary.owner_id == actor)
            .ok_or_else(|| ApiError::not_found("列表不存在"))?;
        if let Some(n) = input.name {
            let trimmed = n.trim().to_owned();
            if trimmed.is_empty() || trimmed.chars().count() > 64 {
                return Err(ApiError::unprocessable("列表名称长度须为 1-64 字符"));
            }
            row.summary.name = trimmed;
        }
        if let Some(d) = input.description {
            let trimmed = d.trim().to_owned();
            if trimmed.chars().count() > 256 {
                return Err(ApiError::unprocessable("列表简介最多 256 字符"));
            }
            row.summary.description = trimmed;
        }
        if let Some(v) = input.visibility {
            if v != "public" && v != "private" {
                return Err(ApiError::unprocessable(
                    "visibility 仅支持 public 或 private",
                ));
            }
            row.summary.visibility = v;
        }
        row.summary.updated_at = Utc::now().to_rfc3339();
        Ok(Self::summary(row))
    }

    /// 删除指定列表；非属主或列表不存在时统一返回 404。
    pub fn delete_list(&mut self, actor: u64, list_id: u64) -> Result<Value, ApiError> {
        let owned = self
            .lists
            .get(&list_id)
            .is_some_and(|l| l.summary.owner_id == actor);
        if !owned {
            return Err(ApiError::not_found("列表不存在"));
        }
        self.lists.remove(&list_id);
        Ok(json!({ "deleted": true, "id": list_id }))
    }

    /// 向列表添加目标成员（幂等操作）。
    ///
    /// 禁止添加无效用户 ID（0）及与操作者存在双向屏蔽关系的用户，并限制单列表最多 200 名成员。
    pub fn add_member(
        &mut self,
        actor: u64,
        list_id: u64,
        target: u64,
    ) -> Result<UserListSummary, ApiError> {
        if target == 0 {
            return Err(ApiError::unprocessable("成员 ID 无效"));
        }
        if self.is_blocked_pair(actor, target) {
            return Err(ApiError::unprocessable("存在双向屏蔽关系，禁止加入列表"));
        }
        let row = self
            .lists
            .get_mut(&list_id)
            .filter(|l| l.summary.owner_id == actor)
            .ok_or_else(|| ApiError::not_found("列表不存在"))?;
        // 仅在目标成员尚未存在时校验配额并插入，保证重复添加保持幂等。
        if !row.members.contains(&target) {
            if row.members.len() >= MAX_MEMBERS_PER_LIST {
                return Err(ApiError::unprocessable("单个列表最多包含 200 名成员"));
            }
            row.members.insert(target);
        }
        Ok(Self::summary(row))
    }

    /// 从列表中移除目标成员（幂等操作，仅列表属主可执行）。
    pub fn remove_member(
        &mut self,
        actor: u64,
        list_id: u64,
        target: u64,
    ) -> Result<UserListSummary, ApiError> {
        let row = self
            .lists
            .get_mut(&list_id)
            .filter(|l| l.summary.owner_id == actor)
            .ok_or_else(|| ApiError::not_found("列表不存在"))?;
        row.members.remove(&target);
        Ok(Self::summary(row))
    }

    /// 聚合指定列表成员的帖子时间线，按帖子 ID 降序（最新优先）返回。
    ///
    /// 仅公开列表或属主本人可拉取；帖子需同时满足：作者在列表内、公开或为观看者本人所发、且与观看者无双向屏蔽。
    pub fn timeline(&self, viewer: u64, list_id: u64) -> Result<Vec<ThreadPost>, ApiError> {
        let row = self
            .lists
            .get(&list_id)
            .filter(|l| l.summary.visibility == "public" || l.summary.owner_id == viewer)
            .ok_or_else(|| ApiError::not_found("列表不存在"))?;
        let mut out: Vec<_> = self
            .posts
            .values()
            .filter(|p| {
                row.members.contains(&p.author_id)
                    && (p.visibility == "public" || p.author_id == viewer)
                    && !self.is_blocked_pair(viewer, p.author_id)
            })
            .cloned()
            .collect();
        // 按自增帖子 ID 倒序排列以模拟时间倒序流。
        out.sort_by(|a, b| b.id.cmp(&a.id));
        Ok(out)
    }
}

/// 构建帖子串联与自定义用户列表的 Axum 子路由。
pub(crate) fn router() -> Router<NativeState> {
    Router::new()
        .route("/api/v2/posts/threads", post(create_thread_ep))
        .route("/api/v2/posts/{id}/thread", get(get_thread_ep))
        .route("/api/v2/lists", get(list_owned_ep).post(create_list_ep))
        .route(
            "/api/v2/lists/{id}",
            get(get_list_ep).patch(patch_list_ep).delete(delete_list_ep),
        )
        .route(
            "/api/v2/lists/{id}/members/{user_id}",
            post(add_member_ep).delete(remove_member_ep),
        )
        .route("/api/v2/lists/{id}/timeline", get(timeline_ep))
}

/// `POST /api/v2/posts/threads`：发布新的帖子串联。
async fn create_thread_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Json(input): Json<CreateThreadInput>,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    let mut g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    Ok(Json(V2Response::ok(g.create_thread(user, input)?)))
}

/// `GET /api/v2/posts/{id}/thread`：按任意串联内帖子 ID 获取完整串联内容。
async fn get_thread_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Path(id): Path<u64>,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    let g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    Ok(Json(V2Response::ok(g.get_thread(user, id)?)))
}

/// `GET /api/v2/lists`：获取当前登录用户创建的全部列表。
async fn list_owned_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
) -> Result<Json<V2Response<Vec<UserListSummary>>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    let g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    Ok(Json(V2Response::ok(g.owned_lists(user))))
}

/// `POST /api/v2/lists`：创建新的用户自定义列表。
async fn create_list_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Json(input): Json<CreateListInput>,
) -> Result<Json<V2Response<UserListSummary>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    let mut g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    Ok(Json(V2Response::ok(g.create_list(user, input)?)))
}

/// `GET /api/v2/lists/{id}`：获取单个列表详情（公开列表或属主可见）。
async fn get_list_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Path(id): Path<u64>,
) -> Result<Json<V2Response<UserListSummary>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    let g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    Ok(Json(V2Response::ok(g.get_list(user, id)?)))
}

/// `PATCH /api/v2/lists/{id}`：局部修改本人拥有的列表元数据。
async fn patch_list_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Path(id): Path<u64>,
    Json(input): Json<PatchListInput>,
) -> Result<Json<V2Response<UserListSummary>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    let mut g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    Ok(Json(V2Response::ok(g.patch_list(user, id, input)?)))
}

/// `DELETE /api/v2/lists/{id}`：删除本人拥有的列表。
async fn delete_list_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Path(id): Path<u64>,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    let mut g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    Ok(Json(V2Response::ok(g.delete_list(user, id)?)))
}

/// `POST /api/v2/lists/{id}/members/{user_id}`：向列表添加指定用户成员。
async fn add_member_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Path((id, user_id)): Path<(u64, u64)>,
) -> Result<Json<V2Response<UserListSummary>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    let mut g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    Ok(Json(V2Response::ok(g.add_member(user, id, user_id)?)))
}

/// `DELETE /api/v2/lists/{id}/members/{user_id}`：从列表移除指定用户成员。
async fn remove_member_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Path((id, user_id)): Path<(u64, u64)>,
) -> Result<Json<V2Response<UserListSummary>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    let mut g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    Ok(Json(V2Response::ok(g.remove_member(user, id, user_id)?)))
}

/// `GET /api/v2/lists/{id}/timeline`：拉取列表成员聚合时间线。
async fn timeline_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Path(id): Path<u64>,
) -> Result<Json<V2Response<Vec<ThreadPost>>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    let g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    Ok(Json(V2Response::ok(g.timeline(user, id)?)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::StatusCode;

    /// 验证串联长度上下限、双向屏蔽隔离、单用户列表上限、私密列表隐藏及成员上限约束。
    #[test]
    fn threads_and_lists_enforce_limits_privacy_and_blocks() {
        let mut store = SocialStore::default();
        store.add_block(1, 99);
        assert_eq!(
            store
                .create_thread(
                    1,
                    CreateThreadInput {
                        items: vec![],
                        visibility: None
                    }
                )
                .unwrap_err()
                .status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
        let over: Vec<Value> = (0..26).map(|i| json!(format!("p{i}"))).collect();
        assert_eq!(
            store
                .create_thread(
                    1,
                    CreateThreadInput {
                        items: over,
                        visibility: None
                    }
                )
                .unwrap_err()
                .status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
        let created = store
            .create_thread(
                1,
                CreateThreadInput {
                    items: vec![json!("a"), json!("b")],
                    visibility: Some("public".into()),
                },
            )
            .unwrap();
        let pid = created["posts"][0]["id"].as_u64().unwrap();
        assert_eq!(
            store.get_thread(99, pid).unwrap_err().status(),
            StatusCode::NOT_FOUND
        );

        for i in 0..20 {
            store
                .create_list(
                    1,
                    CreateListInput {
                        name: format!("List {i}"),
                        description: None,
                        visibility: Some(if i == 0 { "private" } else { "public" }.into()),
                    },
                )
                .unwrap();
        }
        assert_eq!(
            store
                .create_list(
                    1,
                    CreateListInput {
                        name: "L21".into(),
                        description: None,
                        visibility: None
                    }
                )
                .unwrap_err()
                .status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
        assert_eq!(
            store.get_list(2, 1).unwrap_err().status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            store.add_member(1, 1, 99).unwrap_err().status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
        for m in 100..300 {
            store.add_member(1, 1, m).unwrap();
        }
        assert_eq!(
            store.add_member(1, 1, 999).unwrap_err().status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
    }
}
