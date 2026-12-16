// 函数式查询转发助手。
// 将多行查询与单行查询封装为独立异步函数并委托给 `OraclePool`，
// 便于偏函数式组织的查询代码统一导入使用。

use crate::db::{oracle::BindMap, pool::OraclePool, row::DbRow, DbError};

/// 通过指定 `OraclePool` 执行命名参数查询并返回全部结果行。
pub async fn query_rows(
    pool: &OraclePool,
    sql: impl Into<String>,
    binds: BindMap,
) -> Result<Vec<DbRow>, DbError> {
    pool.query_rows(sql, binds).await
}

/// 通过指定 `OraclePool` 执行命名参数查询并返回首行（无记录时为 `None`）。
pub async fn query_one(
    pool: &OraclePool,
    sql: impl Into<String>,
    binds: BindMap,
) -> Result<Option<DbRow>, DbError> {
    pool.query_one(sql, binds).await
}
