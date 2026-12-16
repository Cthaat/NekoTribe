// S3 直传分片上传的完成确认 HTTP 处理器。
// 核心流程：鉴权与 UUIDv4 路径校验 -> 解析分片回执并计算指纹 -> 通过 `completion_store::claim`
// 原子抢占校验租约（或直接重放已完成结果） -> 调用 `promotion::validate` 合并分片、核验内容并晋升对象
// -> 调用 `completion_store::finish` 提交资产记录 -> 尽力删除临时 staging 对象。
// 关键不变量：失败回退严格区分可重试状态与终态，且仅在数据库确认提交后才清理临时对象。

use super::{
    completion_store::{self, Claim, Receipt},
    direct_upload::{actor, bad, body, down, ready, reply},
};
use crate::{
    auth::sessions::NativeState, db::pool::OraclePool, storage::local_http::LocalStorageConfig,
};
use axum::{
    body::Body,
    extract::{rejection::PathRejection, Path, State},
    http::Request,
    response::Response,
};

/// 处理直传上传会话完成请求：验证分片回执、晋升存储对象并提交媒体资产记录。
pub(crate) async fn complete(
    State(state): State<NativeState>,
    path: Result<Path<String>, PathRejection>,
    req: Request<Body>,
) -> Response {
    reply(
        async {
            // 从请求扩展中提取数据库连接池与存储配置，缺失时直接返回存储不可用。
            let pool = req
                .extensions()
                .get::<OraclePool>()
                .cloned()
                .ok_or_else(down)?;
            let config = req
                .extensions()
                .get::<LocalStorageConfig>()
                .cloned()
                .ok_or_else(down)?;
            // 校验访问令牌及数据库会话活性，确认调用方身份。
            let user = actor(&state, &pool, req.headers()).await?;
            // 严格要求路径参数为小写规范格式的 RFC4122 UUIDv4，防止非规范拼写绕过键值映射。
            let Path(id) = path.map_err(|_| bad())?;
            let uuid = uuid::Uuid::parse_str(&id).map_err(|_| bad())?;
            if uuid.get_version_num() != 4
                || uuid.get_variant() != uuid::Variant::RFC4122
                || uuid.to_string() != id
            {
                return Err(bad());
            }
            // 解析 JSON 分片回执并生成确定性 SHA-256 指纹，用于幂等重放与并发冲突检测。
            let receipt: Receipt = body(req).await?;
            let fp = receipt.fingerprint()?;
            ready(&pool, false).await?;
            let count = receipt.parts.len() as u64;
            let policy = state.storage_urls.clone();
            // 原子认领上传会话：获取 `verifying` 租约、重放已完成结果或返回权限/状态错误。
            let claim = pool
                .run_blocking(move |db| completion_store::claim(db, &id, user, fp, count, &policy))
                .await
                .map_err(|_| down())?;
            let session = match claim {
                Claim::Proceed(s) => s,
                Claim::Replay(v) => return Ok(v),
                Claim::Denied(e) => return Err(e),
            };
            let storage = config.s3.ok_or_else(down)?;
            // 在对象存储侧完成分片合并、摘要与格式核验，以及原图和预览变体的晋升写入。
            let asset =
                match super::promotion::validate(&storage, &session, &receipt, &state.storage_urls)
                    .await
                {
                    Ok(asset) => asset,
                    Err(err) => {
                        // Known stale inventory may be replaced; bad content is terminal. Preserve uncertain provider state.
                        // 仅在明确语义下推进状态：400 标记为终态 rejected；非恢复期的 409 允许回退 open 重传；
                        // 其余 5xx 或恢复期冲突保留 verifying 状态，避免覆盖不确定的远端对象状态。
                        let target = match err.status().as_u16() {
                            400 => "rejected",
                            409 if !session.recovering => "open",
                            _ => return Err(err),
                        };
                        pool.run_blocking(move |db| {
                            completion_store::transition(db, &session, target)?;
                            db.commit()?;
                            Ok(())
                        })
                        .await
                        .map_err(|_| down())?;
                        return Err(err);
                    }
                };
            let policy = state.storage_urls;
            let job = session.clone();
            // 同一事务内将会话置为 complete 并写入预留 `media_id` 对应的 `n_media_assets` 记录。
            let value = pool
                .run_blocking(move |db| completion_store::finish(db, &job, &asset, &policy))
                .await
                .map_err(|_| down())?;
            // Only staging is disposable after this confirmed commit. Lifecycle covers interrupted cleanup.
            // 数据库提交确认后临时 staging 对象不再需要，最佳努力删除，失败由存储生命周期规则回收。
            let _ = storage
                .control(&session.ns, reqwest::Method::DELETE, &[], None)
                .await;
            Ok(value)
        }
        .await,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_ordered_opaque_quoted_receipts_are_fingerprinted() {
        let parse = |v| serde_json::from_value::<Receipt>(v).unwrap().fingerprint();
        let p = |n: u64| serde_json::json!({"part_number":n,"etag":"\"example\""});
        assert!(parse(serde_json::json!({"parts":[p(2)]})).is_err());
        let ok = serde_json::json!({"parts":[{"part_number":1,"etag":"unquoted"}]});
        assert!(parse(ok).is_err());
        assert!(parse(serde_json::json!({"parts":[{"part_number":1,"etag":"\"é\""}]})).is_ok());
    }

    #[test]
    fn shared_object_identity_is_independent_of_provider_receipts() {
        use super::super::{direct_upload::Namespace, preview::variant_keys};
        let id = "123e4567-e89b-42d3-a456-426614174000";
        let prefix = format!("b13/v1/42/600123/{id}");
        for scope in ["public", "chat", "post"] {
            let ns = Namespace::new(42, 600123, id, scope, "media-eu.1".into()).unwrap();
            assert_eq!(ns.stage, format!("temp/{prefix}/source"));
            if scope == "public" {
                assert_eq!(ns.original, format!("posts/{prefix}/original"));
                assert_eq!(
                    variant_keys(&ns.original),
                    (
                        format!("posts/{prefix}/thumb.jpg"),
                        format!("posts/{prefix}/medium.jpg")
                    )
                );
            } else {
                assert!(!ns.public);
                assert_eq!(ns.original, format!("private/{scope}/{prefix}/original"));
            }
        }
        assert!(Namespace::new(0, 600123, id, "public", String::new()).is_err());
    }
}
