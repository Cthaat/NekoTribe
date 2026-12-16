//! Internal authority check. Callers must authenticate before use and recheck at delivery.
// 社区公开条款（terms）权威发布状态校验模块。
// 计算内置条款目录 JSON 的确定性 SHA-256 摘要，并与 Oracle 单例权威表 `n_ai_terms_active` 比对，
// 确保知识检索与审核建议所使用的规则文本始终与数据库当前启用版本一致（支持无锁读与写事务有界加锁读）。
use crate::{
    ai::public_terms_source,
    db::{
        oracle::{bind_refs, bind_values, BindMap},
        row::{oracle_row_to_db_row, DbRow},
        value::DbValue,
    },
};
use serde_json::Value;
use sha2::{Digest, Sha256};

/// 条款权威状态核验错误类型。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// 调用方传入的查看者 ID 超出安全正整数范围。
    InvalidViewer,
    /// 数据库权威记录缺失、多行异常、已禁用或与内置条款目录摘要不一致。
    Unavailable,
}
/// 通过权威核验后返回的条款目录指纹与线上生效代数。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Authority {
    pub digest: String,
    pub generation: i64,
}
/// 读取权威表记录的同步接口，用于解耦 Oracle 查询与单元测试桩。
pub trait Reader {
    fn load(&self) -> Result<Vec<DbRow>, Error>;
}

/// 基于内置条款目录计算确定性 SHA-256 摘要（使用协议前缀与字段长度前缀避免拼接碰撞）。
pub fn catalog_digest(raw: &Value) -> Result<String, Error> {
    let catalog = public_terms_source::parse(raw).map_err(|_| Error::Unavailable)?;
    let mut hash = Sha256::new();
    hash.update(b"neko-ai-terms-catalog-v1\0");
    for row in catalog {
        for field in [row.id.to_string(), row.version] {
            hash.update(format!("{}:", field.len()).as_bytes());
            hash.update(field.as_bytes());
        }
    }
    Ok(hex::encode(hash.finalize()))
}

/// `viewer` must come from the selected backend's verified authentication, not user input.
/// 校验内置条款目录与权威存储当前激活记录是否一致；`viewer` 必须来自已验证的身份认证上下文。
pub fn read(reader: &impl Reader, viewer: i64, raw: &Value) -> Result<Authority, Error> {
    if !(1..=9_007_199_254_740_991).contains(&viewer) {
        return Err(Error::InvalidViewer);
    }
    let digest = catalog_digest(raw)?;
    let rows = reader.load().map_err(|_| Error::Unavailable)?;
    // 单例权威表必须且仅允许返回一行有效记录。
    if rows.len() != 1 {
        return Err(Error::Unavailable);
    }
    let row = &rows[0];
    let actual = row
        .get("CATALOG_DIGEST")
        .and_then(DbValue::as_str)
        .ok_or(Error::Unavailable)?;
    // Oracle is read as text; avoid lossy float-to-integer conversions.
    // Oracle 数值列按字符串取出后直接解析为 `i64`，避免经浮点数中转导致大整数精度丢失。
    let number = |key: &str| {
        row.get(key)
            .and_then(DbValue::as_str)
            .and_then(|v| v.parse::<i64>().ok())
            .ok_or(Error::Unavailable)
    };
    let generation = number("GENERATION")?;
    if actual != digest
        || number("ENABLED")? != 1
        || !(1..=999_999_999_999_999).contains(&generation)
    {
        return Err(Error::Unavailable);
    }
    Ok(Authority { digest, generation })
}

/// 绑定 Oracle 连接与加锁策略（`true` 表示写事务 `FOR UPDATE WAIT 5`）的权威读取器。
pub(crate) struct OracleReader<'a>(pub(crate) &'a oracle::Connection, pub(crate) bool);
/// 构造单例权威表查询 SQL：普通路径无锁，写事务路径使用有界 5 秒锁等待防止无限阻塞。
fn authority_query(lock: bool) -> &'static str {
    if lock {
        "SELECT catalog_digest,generation,enabled FROM n_ai_terms_active WHERE singleton_id=:singleton_id FOR UPDATE WAIT 5"
    } else {
        "SELECT catalog_digest,generation,enabled FROM n_ai_terms_active WHERE singleton_id=:singleton_id"
    }
}
impl Reader for OracleReader<'_> {
    fn load(&self) -> Result<Vec<DbRow>, Error> {
        let binds = bind_values(BindMap::from([("singleton_id".into(), DbValue::I64(1))]));
        let mut rows = self
            .0
            .query_named(authority_query(self.1), &bind_refs(&binds))
            .map_err(|_| Error::Unavailable)?;
        // 最多读取 2 行：若出现第 2 行说明单例约束异常，由上层 `rows.len() != 1` 拒绝。
        let mut output = Vec::new();
        for _ in 0..2 {
            let Some(row) = rows.next().transpose().map_err(|_| Error::Unavailable)? else {
                break;
            };
            output.push(oracle_row_to_db_row(&row).map_err(|_| Error::Unavailable)?);
        }
        Ok(output)
    }
}
/// Read the current durable marker. This function does not authenticate the caller.
/// 无锁读取 Oracle 当前持久化的条款权威标记；本函数不负责调用方身份认证。
pub fn read_from_oracle(
    connection: &oracle::Connection,
    viewer: i64,
    raw: &Value,
) -> Result<Authority, Error> {
    read(&OracleReader(connection, false), viewer, raw)
}
/// Only call within a write transaction; commit or rollback must release the lock.
/// 在写事务内以 `FOR UPDATE WAIT 5` 读取并锁定条款权威记录，防止保存期间条款发生切换；事务提交或回滚时释放锁。
pub fn read_from_oracle_locked(
    connection: &oracle::Connection,
    viewer: i64,
    raw: &Value,
) -> Result<Authority, Error> {
    read(&OracleReader(connection, true), viewer, raw)
}

#[cfg(test)]
mod lock_tests {
    use super::*;
    #[test]
    fn ordinary_authority_queries_remain_unlocked_and_write_checks_wait_bounded() {
        assert!(!authority_query(false).contains("FOR UPDATE"));
        assert!(authority_query(true).ends_with("FOR UPDATE WAIT 5"));
    }
}
