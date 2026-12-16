// 有界并发的 Oracle 异步执行池。
// 不维护空闲长连接，而是使用 Tokio `Semaphore` 限制同时活跃的 Oracle 连接上限，
// 并在 `spawn_blocking` 阻塞线程池中执行“建连 -> 回调 -> 显式关闭”完整生命周期。
// 关键不变量：连接关闭失败绝不被静默忽略，即使前置写操作已提交也必须向上暴露错误。

use std::sync::Arc;

use tokio::sync::Semaphore;

use crate::{
    config::env::OracleConfig,
    db::{
        oracle::{self, BindMap, DbError, ExecuteResult},
        row::{oracle_row_to_db_row, DbRow},
    },
};

/// 轻量可克隆的 Oracle 执行池句柄，内部通过 `Arc<Semaphore>` 在多请求间共享并发上限。
#[derive(Clone)]
pub struct OraclePool {
    /// 建连所需的 Oracle 账号、密码及连接串配置。
    config: OracleConfig,
    /// 控制最大并发活跃连接数的信号量，防止瞬时高并发打爆数据库会话上限。
    semaphore: Arc<Semaphore>,
}

/// 合并业务操作结果与连接关闭结果。
/// 优先检查 `closed?`，确保连接关闭错误（包括提交之后的关闭异常）始终向上传播而不会被吞掉。
fn complete_operation<T>(
    result: Result<T, DbError>,
    closed: Result<(), DbError>,
) -> Result<T, DbError> {
    closed?;
    result
}

#[cfg(test)]
mod lifecycle_tests {
    use super::*;
    #[test]
    fn connection_close_failure_is_not_ignored() {
        assert!(complete_operation(Ok(1), Err(DbError::SemaphoreClosed)).is_err());
        assert_eq!(complete_operation(Ok(1), Ok(())).unwrap(), 1);
        assert!(complete_operation::<u64>(Err(DbError::SemaphoreClosed), Ok(())).is_err())
    }
}

impl OraclePool {
    /// 根据 `OracleConfig` 创建执行池；若 `pool_max` 为 0 则保底钳位到 1，防止永久无法获取许可。
    pub fn new(config: OracleConfig) -> Self {
        let max = config.pool_max.max(1);
        Self {
            config,
            semaphore: Arc::new(Semaphore::new(max)),
        }
    }

    /// 执行命名参数查询并将结果集全部物化为 `Vec<DbRow>` 返回。
    pub async fn query_rows(
        &self,
        sql: impl Into<String>,
        binds: BindMap,
    ) -> Result<Vec<DbRow>, DbError> {
        let sql = sql.into();
        self.run_blocking(move |connection| {
            let bind_values = oracle::bind_values(binds);
            let bind_refs = oracle::bind_refs(&bind_values);
            let rows = connection.query_named(&sql, &bind_refs)?;
            rows.map(|row| oracle_row_to_db_row(&row?)).collect()
        })
        .await
    }

    /// 执行查询并仅取首行结果；结果集为空时返回 `Ok(None)`。
    pub async fn query_one(
        &self,
        sql: impl Into<String>,
        binds: BindMap,
    ) -> Result<Option<DbRow>, DbError> {
        Ok(self.query_rows(sql, binds).await?.into_iter().next())
    }

    /// 执行单条命名参数写语句并立即提交事务，返回受影响行数。
    /// 若需多条 SQL 保持原子性，应通过 `run_blocking` 配合 `OracleTx` 手动控制提交与回滚。
    pub async fn execute(
        &self,
        sql: impl Into<String>,
        binds: BindMap,
    ) -> Result<ExecuteResult, DbError> {
        let sql = sql.into();
        self.run_blocking(move |connection| {
            let bind_values = oracle::bind_values(binds);
            let bind_refs = oracle::bind_refs(&bind_values);
            let statement = connection.execute_named(&sql, &bind_refs)?;
            let rows_affected = statement.row_count()?;
            // Oracle 驱动默认不自动提交，单语句写入需显式 commit 持久化。
            connection.commit()?;
            Ok(ExecuteResult { rows_affected })
        })
        .await
    }

    /// 从指定 Oracle 序列获取下一个主键 ID（要求调用方传入可信的静态序列名）。
    pub async fn next_id(&self, sequence_name: &str) -> Result<i64, DbError> {
        let sql = format!("SELECT {sequence_name}.NEXTVAL AS ID FROM dual");
        let row = self
            .query_one(sql, BindMap::new())
            .await?
            .ok_or_else(|| DbError::ExpectedNumber("ID".to_string()))?;
        row.get("ID")
            .and_then(|value| value.as_i64())
            .ok_or_else(|| DbError::ExpectedNumber("ID".to_string()))
    }

    /// 执行计数查询并提取 `TOTAL` 列的非负整数值；调用方 SQL 必须将聚合结果别名为 `TOTAL`。
    pub async fn count(&self, sql: impl Into<String>, binds: BindMap) -> Result<u64, DbError> {
        let row = self
            .query_one(sql, binds)
            .await?
            .ok_or_else(|| DbError::ExpectedNumber("TOTAL".to_string()))?;
        row.get("TOTAL")
            .and_then(|value| value.as_i64())
            .and_then(|value| u64::try_from(value).ok())
            .ok_or_else(|| DbError::ExpectedNumber("TOTAL".to_string()))
    }

    /// 在受信号量保护的阻塞工作线程中执行自定义 Oracle 连接回调。
    /// 供 `OraclePool` 自身及需要显式事务（`OracleTx`）的仓储模块共享连接生命周期管理。
    pub(crate) async fn run_blocking<F, T>(&self, operation: F) -> Result<T, DbError>
    where
        F: FnOnce(&::oracle::Connection) -> Result<T, DbError> + Send + 'static,
        T: Send + 'static,
    {
        // 先异步申请 owned permit，避免阻塞线程池被无上限的同步建连任务占满。
        let permit = self
            .semaphore
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| DbError::SemaphoreClosed)?;
        let config = self.config.clone();

        tokio::task::spawn_blocking(move || {
            // 将许可移入阻塞闭包，确保直至连接彻底关闭、闭包退出时才释放并发名额。
            let _permit = permit;
            let connection = oracle::connect(&config)?;
            // This pool bounds per-operation connections and does not retain idle connections.
            // 通过 RAII 守卫记录当前活跃 Oracle 连接数指标，退出作用域时自动扣减。
            let _connection_count = crate::observability::metrics().oracle_connection();
            let result = operation(&connection);
            // Close errors are part of the store outcome, including after a
            // committed touch. Never authorize a later revoke on that error.
            // 显式关闭连接并将关闭异常并入最终返回值，避免依赖 Drop 悄悄吞掉网络/会话错误。
            complete_operation(result, connection.close().map_err(DbError::from))
        })
        .await?
    }
}
