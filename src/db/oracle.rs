// Oracle 底层驱动适配层。
// 定义命名参数映射表 `BindMap`、数据库错误枚举 `DbError`、写操作影响行数 `ExecuteResult`
// 及中间绑定载体 `OracleBindValue`，负责建连与将 `DbValue` 转换为 `oracle` crate 所需的 `&dyn ToSql` 引用。
// 上游由 `db::pool` 与 `db::tx` 调用，下游直接与 `oracle::Connection` 交互。

use std::collections::BTreeMap;

use oracle::sql_type::ToSql;

use crate::{config::env::OracleConfig, db::value::DbValue};

/// SQL 命名绑定参数映射表，使用 `BTreeMap` 保持键序稳定，键名可带或不带前导冒号 `:`。
pub type BindMap = BTreeMap<String, DbValue>;

/// 数据库层统一错误类型，涵盖驱动错误、阻塞线程池异常、并发许可关闭及结果契约不匹配。
#[derive(Debug, thiserror::Error)]
pub enum DbError {
    /// 透传底层 Oracle 客户端驱动返回的错误（如建连、SQL 语法、约束冲突、关闭失败）。
    #[error(transparent)]
    Oracle(#[from] oracle::Error),
    /// `tokio::task::spawn_blocking` 托管的同步数据库任务发生 panic 或被取消。
    #[error("blocking task failed: {0}")]
    Join(#[from] tokio::task::JoinError),
    /// 连接并发限流信号量已关闭，无法继续申请执行许可。
    #[error("database concurrency limiter closed")]
    SemaphoreClosed,
    /// 数据库 Schema 未就绪或 CLOB 写入等底层前置条件失败。
    #[error("database schema is not ready")]
    SchemaNotReady,
    /// 期望读取数值列（如序列 `ID` 或聚合 `TOTAL`）但缺失或无法解析为数字。
    #[error("expected numeric value for column {0}")]
    ExpectedNumber(String),
}

/// 写语句（INSERT/UPDATE/DELETE）执行后的结果摘要。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecuteResult {
    /// 本次 DML 语句实际影响的行数。
    pub rows_affected: u64,
}

/// 具备所有权的 Oracle 绑定值包装，用于延长底层值生命周期以构造 `&dyn ToSql` 切片。
#[derive(Debug)]
pub enum OracleBindValue {
    /// 空值占位，借用 `Option<String>::None` 向 Oracle 绑定 `NULL`。
    NullString(Option<String>),
    /// 普通文本、JSON 文本及时间字符串对应的字符绑定值。
    String(String),
    /// 64 位有符号整数绑定值。
    I64(i64),
    /// 64 位浮点数绑定值。
    F64(f64),
    /// 布尔值转换后的数值标记（0/1），适配 Oracle 缺少原生布尔列类型的习惯。
    BoolNumber(i32),
}

impl OracleBindValue {
    /// 返回指向内部具体类型的 `ToSql` trait 对象引用，供 `query_named`/`execute_named` 使用。
    pub fn as_to_sql(&self) -> &dyn ToSql {
        match self {
            Self::NullString(value) => value,
            Self::String(value) => value,
            Self::I64(value) => value,
            Self::F64(value) => value,
            Self::BoolNumber(value) => value,
        }
    }
}

/// 按给定 `OracleConfig` 建立一条同步 Oracle 连接（需在阻塞线程中调用）。
pub fn connect(config: &OracleConfig) -> Result<oracle::Connection, DbError> {
    Ok(oracle::Connection::connect(
        &config.user,
        &config.password,
        config.connect_string(),
    )?)
}

/// 将上层 `BindMap` 转换为拥有所有权的 `(参数名, OracleBindValue)` 列表。
/// 会自动剥离参数名前导 `:`，以匹配 `oracle` 驱动的命名绑定约定。
pub fn bind_values(binds: BindMap) -> Vec<(String, OracleBindValue)> {
    binds
        .into_iter()
        .map(|(key, value)| {
            // 将语义变体收敛为 Oracle 驱动可直接绑定的原生 Rust 类型。
            let bind = match value {
                DbValue::Null => OracleBindValue::NullString(None),
                DbValue::String(value)
                | DbValue::JsonString(value)
                | DbValue::TimestampString(value) => OracleBindValue::String(value),
                DbValue::I64(value) => OracleBindValue::I64(value),
                DbValue::F64(value) => OracleBindValue::F64(value),
                DbValue::BoolNumber(value) => OracleBindValue::BoolNumber(i32::from(value)),
            };
            // `oracle` crate 要求命名参数键不带前导 `:`，同时兼容上层写 `:id` 或 `id` 两种习惯。
            (key.trim_start_matches(':').to_string(), bind)
        })
        .collect()
}

/// 从已物化的 `OracleBindValue` 切片借用生成 `(&str, &dyn ToSql)` 视图，供驱动执行方法直接消费。
pub fn bind_refs(values: &[(String, OracleBindValue)]) -> Vec<(&str, &dyn ToSql)> {
    values
        .iter()
        .map(|(key, value)| (key.as_str(), value.as_to_sql()))
        .collect()
}
