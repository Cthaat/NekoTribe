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

pub const MAX_THREAD_POSTS: usize = 25;
pub const MAX_LISTS_PER_USER: usize = 20;
pub const MAX_MEMBERS_PER_LIST: usize = 200;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadPost {
    pub id: u64,
    pub author_id: u64,
    pub thread_id: u64,
    pub thread_position: usize,
    pub content: String,
    pub visibility: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserListSummary {
    pub id: u64,
    pub owner_id: u64,
    pub name: String,
    pub description: String,
    pub visibility: String,
    pub member_count: usize,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone)]
struct StoredList {
    summary: UserListSummary,
    members: HashSet<u64>,
}

#[derive(Debug, Deserialize)]
pub struct CreateThreadInput {
    pub items: Vec<Value>,
    pub visibility: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CreateListInput {
    pub name: String,
    pub description: Option<String>,
    pub visibility: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
pub struct PatchListInput {
    pub name: Option<String>,
    pub description: Option<String>,
    pub visibility: Option<String>,
}

pub struct SocialStore {
    next_post_id: u64,
    next_thread_id: u64,
    next_list_id: u64,
    posts: HashMap<u64, ThreadPost>,
    lists: HashMap<u64, StoredList>,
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

fn shared_store() -> &'static Arc<Mutex<SocialStore>> {
    static STORE: OnceLock<Arc<Mutex<SocialStore>>> = OnceLock::new();
    STORE.get_or_init(|| Arc::new(Mutex::new(SocialStore::default())))
}

impl SocialStore {
    pub fn add_block(&mut self, a: u64, b: u64) {
        self.blocked.insert((a, b));
    }

    pub fn is_blocked_pair(&self, a: u64, b: u64) -> bool {
        self.blocked.contains(&(a, b)) || self.blocked.contains(&(b, a))
    }

    pub fn create_thread(
        &mut self,
        author_id: u64,
        input: CreateThreadInput,
    ) -> Result<Value, ApiError> {
        if input.items.is_empty() || input.items.len() > MAX_THREAD_POSTS {
            return Err(ApiError::unprocessable("帖子串联长度须为 1-25 条"));
        }
        let vis = match input.visibility.as_deref() {
            Some("followers") => "followers",
            Some("private") => "private",
            _ => "public",
        };
        let mut contents = Vec::with_capacity(input.items.len());
        for item in input.items {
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

    pub fn get_thread(&self, viewer: u64, post_id: u64) -> Result<Value, ApiError> {
        let can_view = |p: &ThreadPost| {
            p.author_id == viewer
                || (p.visibility == "public" && !self.is_blocked_pair(viewer, p.author_id))
        };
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

    fn summary(list: &StoredList) -> UserListSummary {
        let mut s = list.summary.clone();
        s.member_count = list.members.len();
        s
    }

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

    pub fn get_list(&self, viewer: u64, list_id: u64) -> Result<UserListSummary, ApiError> {
        let row = self
            .lists
            .get(&list_id)
            .filter(|l| l.summary.visibility == "public" || l.summary.owner_id == viewer)
            .ok_or_else(|| ApiError::not_found("列表不存在"))?;
        Ok(Self::summary(row))
    }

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
        if !row.members.contains(&target) {
            if row.members.len() >= MAX_MEMBERS_PER_LIST {
                return Err(ApiError::unprocessable("单个列表最多包含 200 名成员"));
            }
            row.members.insert(target);
        }
        Ok(Self::summary(row))
    }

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
        out.sort_by(|a, b| b.id.cmp(&a.id));
        Ok(out)
    }
}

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

async fn create_thread_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Json(input): Json<CreateThreadInput>,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    if let Ok(crate::b31::oracle_store::B31OracleOutcome::Json(res)) = state
        .repository
        .run_b31_oracle(crate::b31::oracle_store::B31OracleOp::CreateThread {
            user,
            items: input.items.clone(),
            visibility: input.visibility.clone().unwrap_or_else(|| "public".into()),
        })
        .await
    {
        return Ok(Json(V2Response::ok(res?)));
    }
    let mut g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    Ok(Json(V2Response::ok(g.create_thread(user, input)?)))
}

async fn get_thread_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Path(id): Path<u64>,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    if let Ok(crate::b31::oracle_store::B31OracleOutcome::Json(res)) = state
        .repository
        .run_b31_oracle(crate::b31::oracle_store::B31OracleOp::GetThread {
            viewer: user,
            post_id: id,
        })
        .await
    {
        return Ok(Json(V2Response::ok(res?)));
    }
    let g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    Ok(Json(V2Response::ok(g.get_thread(user, id)?)))
}

async fn list_owned_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    if let Ok(crate::b31::oracle_store::B31OracleOutcome::Json(res)) = state
        .repository
        .run_b31_oracle(crate::b31::oracle_store::B31OracleOp::OwnedLists { user })
        .await
    {
        return Ok(Json(V2Response::ok(res?)));
    }
    let g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    Ok(Json(V2Response::ok(
        serde_json::to_value(g.owned_lists(user)).unwrap_or_else(|_| json!([])),
    )))
}

async fn create_list_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Json(input): Json<CreateListInput>,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    if let Ok(crate::b31::oracle_store::B31OracleOutcome::Json(res)) = state
        .repository
        .run_b31_oracle(crate::b31::oracle_store::B31OracleOp::CreateList {
            user,
            name: input.name.clone(),
            description: input.description.clone(),
            visibility: input.visibility.clone(),
        })
        .await
    {
        return Ok(Json(V2Response::ok(res?)));
    }
    let mut g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    Ok(Json(V2Response::ok(
        serde_json::to_value(g.create_list(user, input)?).unwrap_or(Value::Null),
    )))
}

async fn get_list_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Path(id): Path<u64>,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    if let Ok(crate::b31::oracle_store::B31OracleOutcome::Json(res)) = state
        .repository
        .run_b31_oracle(crate::b31::oracle_store::B31OracleOp::GetList {
            viewer: user,
            list_id: id,
        })
        .await
    {
        return Ok(Json(V2Response::ok(res?)));
    }
    let g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    Ok(Json(V2Response::ok(
        serde_json::to_value(g.get_list(user, id)?).unwrap_or(Value::Null),
    )))
}

async fn patch_list_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Path(id): Path<u64>,
    Json(input): Json<PatchListInput>,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    if let Ok(crate::b31::oracle_store::B31OracleOutcome::Json(res)) = state
        .repository
        .run_b31_oracle(crate::b31::oracle_store::B31OracleOp::PatchList {
            user,
            list_id: id,
            name: input.name.clone(),
            description: input.description.clone(),
            visibility: input.visibility.clone(),
        })
        .await
    {
        return Ok(Json(V2Response::ok(res?)));
    }
    let mut g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    Ok(Json(V2Response::ok(
        serde_json::to_value(g.patch_list(user, id, input)?).unwrap_or(Value::Null),
    )))
}

async fn delete_list_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Path(id): Path<u64>,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    if let Ok(crate::b31::oracle_store::B31OracleOutcome::Json(res)) = state
        .repository
        .run_b31_oracle(crate::b31::oracle_store::B31OracleOp::DeleteList { user, list_id: id })
        .await
    {
        return Ok(Json(V2Response::ok(res?)));
    }
    let mut g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    Ok(Json(V2Response::ok(g.delete_list(user, id)?)))
}

async fn add_member_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Path((id, user_id)): Path<(u64, u64)>,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    if let Ok(crate::b31::oracle_store::B31OracleOutcome::Json(res)) = state
        .repository
        .run_b31_oracle(crate::b31::oracle_store::B31OracleOp::AddListMember {
            user,
            list_id: id,
            target_id: user_id,
        })
        .await
    {
        return Ok(Json(V2Response::ok(res?)));
    }
    let mut g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    Ok(Json(V2Response::ok(
        serde_json::to_value(g.add_member(user, id, user_id)?).unwrap_or(Value::Null),
    )))
}

async fn remove_member_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Path((id, user_id)): Path<(u64, u64)>,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    if let Ok(crate::b31::oracle_store::B31OracleOutcome::Json(res)) = state
        .repository
        .run_b31_oracle(crate::b31::oracle_store::B31OracleOp::RemoveListMember {
            user,
            list_id: id,
            target_id: user_id,
        })
        .await
    {
        return Ok(Json(V2Response::ok(res?)));
    }
    let mut g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    Ok(Json(V2Response::ok(
        serde_json::to_value(g.remove_member(user, id, user_id)?).unwrap_or(Value::Null),
    )))
}

async fn timeline_ep(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Path(id): Path<u64>,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    if let Ok(crate::b31::oracle_store::B31OracleOutcome::Json(res)) = state
        .repository
        .run_b31_oracle(crate::b31::oracle_store::B31OracleOp::ListTimeline {
            viewer: user,
            list_id: id,
        })
        .await
    {
        return Ok(Json(V2Response::ok(res?)));
    }
    let g = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock"))?;
    Ok(Json(V2Response::ok(
        serde_json::to_value(g.timeline(user, id)?).unwrap_or_else(|_| json!([])),
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::StatusCode;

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
