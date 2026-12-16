// 文件职责：实现 B2.3 知识库文档（knowledge-docs）迁移账本合成与专属 Schema 就绪检测。
// 核心流程：selected() 根据环境变量 NEKOTRIBE_B23_LEDGER_SCOPE 选择并缓存对应的嵌入式 B2.3 契约 -> compose() 校验目标契约与所选账本兼容后扩展 migrationChecksums -> check_knowledge_docs() 委托 readiness::check_b22_catalog 核验知识库表结构。
// 上下游交互：由 readiness::catalog() 与 readiness::load_b22_catalog() 调用 compose()；由知识库模块入口调用 check_knowledge_docs()。
// 关键不变量：仅接受 `b21-b22` 与 `b13-b21-b22` 两种作用域值，任何未知配置 fail-closed 报错；合成过程保证既有迁移步骤校验和完全保持不变。
use std::sync::OnceLock;

use serde_json::Value;

use crate::{auth::sessions::SessionStoreError, db::oracle::DbError};

/// 若启用了 B2.3 账本作用域，校验 `spec` 的账本结构一致且其全部既有 `migrationChecksums` 为 B2.3 账本的子集，随后升级为扩展后的联合校验和映射。
pub(super) fn compose(spec: &mut Value) -> Result<(), SessionStoreError> {
    let Some(selected) = selected()? else {
        return Ok(());
    };
    if spec.get("ledger") != selected.get("ledger") {
        return Err(SessionStoreError);
    }
    let old = spec["migrationChecksums"]
        .as_object()
        .ok_or(SessionStoreError)?;
    let compatible = selected["migrationChecksums"]
        .as_object()
        .ok_or(SessionStoreError)?;
    // 确保扩展账本不会覆盖或削弱原特性声明的任意已有迁移步骤校验和。
    if !old
        .iter()
        .all(|(id, hash)| compatible.get(id) == Some(hash))
    {
        return Err(SessionStoreError);
    }
    spec["migrationChecksums"] = selected["migrationChecksums"].clone();
    Ok(())
}

/// 按环境变量 `NEKOTRIBE_B23_LEDGER_SCOPE` 返回惰性缓存的 B2.3 契约 JSON；未设置返回 `Ok(None)`，非法取值 fail-closed 返回错误。
fn selected() -> Result<Option<&'static Value>, SessionStoreError> {
    static STANDARD: OnceLock<Value> = OnceLock::new();
    static MEDIA: OnceLock<Value> = OnceLock::new();

    let Some(scope) = std::env::var_os("NEKOTRIBE_B23_LEDGER_SCOPE") else {
        return Ok(None);
    };
    let (bytes, cache) = match scope.to_str() {
        Some("b21-b22") => (
            include_str!("../../contracts/requirements/knowledge-docs-schema-catalog.b21-b22.json"),
            &STANDARD,
        ),
        Some("b13-b21-b22") => (
            include_str!(
                "../../contracts/requirements/knowledge-docs-schema-catalog.b13-b21-b22.json"
            ),
            &MEDIA,
        ),
        _ => return Err(SessionStoreError),
    };
    Ok(Some(cache.get_or_init(|| {
        serde_json::from_str(bytes).expect("pinned B2.3 catalog")
    })))
}

/// 校验知识库文档（B2.3）特性表及迁移账本就绪态；未启用合法 `NEKOTRIBE_B23_LEDGER_SCOPE` 时视为未就绪。
pub(crate) fn check_knowledge_docs(connection: &oracle::Connection) -> Result<(), DbError> {
    let spec = selected()
        .map_err(|_| DbError::SchemaNotReady)?
        .ok_or(DbError::SchemaNotReady)?;
    super::readiness::check_b22_catalog(connection, spec)
}
