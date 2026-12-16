// 显式数据库事务抽象与 Oracle 实现。
// 提供 `Transaction` trait 以支持业务仓储在生产连接与内存/Mock 测试实现之间解耦，
// 并由 `OracleTx` 在同一条 `oracle::Connection` 上串联多条查询、普通写入及大文本 CLOB 写入。
// 关键不变量：事务内不会自动提交，必须由调用方根据结果显式 `commit` 或 `rollback`。

use crate::db::{
    oracle::{bind_refs, bind_values, BindMap, DbError, ExecuteResult},
    row::{oracle_row_to_db_row, DbRow},
    value::DbValue,
};
use oracle::sql_type::Clob;
use std::io::Write;

/// All queries and writes use one connection without auto-committing.
/// 显式事务接口：确保事务内全部读写共享同一底层连接，且不会自动提交。
pub trait Transaction {
    /// 在当前事务上下文中执行查询并返回所有匹配行（可见本事务尚未提交的修改）。
    fn query(&self, sql: &str, binds: BindMap) -> Result<Vec<DbRow>, DbError>;
    /// 在当前事务上下文中执行 DML 写语句并返回受影响行数（不提交）。
    fn execute(&self, sql: &str, binds: BindMap) -> Result<u64, DbError>;
    /// 在当前事务中附带大文本参数执行写语句；默认实现退化为普通字符串绑定，
    /// Oracle 实现会覆写为真正的临时 `CLOB` 绑定以突破 VARCHAR2 长度上限。
    fn execute_clob(
        &self,
        sql: &str,
        mut binds: BindMap,
        name: &str,
        body: &str,
    ) -> Result<u64, DbError> {
        binds.insert(name.into(), DbValue::String(body.to_owned()));
        self.execute(sql, binds)
    }
    /// 提交当前事务内的所有写入变更。
    fn commit(&self) -> Result<(), DbError>;
    /// 回滚当前事务内的所有未提交变更。
    fn rollback(&self) -> Result<(), DbError>;
}

/// 借用单条 `oracle::Connection` 的显式事务句柄，通常在 `OraclePool::run_blocking` 闭包内创建。
pub struct OracleTx<'a> {
    /// 事务独占使用的底层同步 Oracle 连接引用。
    connection: &'a oracle::Connection,
}

// 为 `OracleTx` 实现通用 `Transaction` 接口，桥接底层命名绑定查询、写入及临时 CLOB 绑定。
impl Transaction for OracleTx<'_> {
    fn query(&self, sql: &str, binds: BindMap) -> Result<Vec<DbRow>, DbError> {
        let values = bind_values(binds);
        let refs = bind_refs(&values);
        self.connection
            .query_named(sql, &refs)?
            .map(|row| oracle_row_to_db_row(&row?))
            .collect()
    }

    fn execute(&self, sql: &str, binds: BindMap) -> Result<u64, DbError> {
        Ok(OracleTx::execute(self, sql, binds)?.rows_affected)
    }

    fn execute_clob(
        &self,
        sql: &str,
        binds: BindMap,
        name: &str,
        body: &str,
    ) -> Result<u64, DbError> {
        // 在当前连接上分配临时 CLOB 并写入 UTF-8 字节，规避 Oracle VARCHAR2 4000 字节绑定限制。
        let mut clob = Clob::new(self.connection)?;
        clob.write_all(body.as_bytes())
            .map_err(|_| DbError::SchemaNotReady)?;
        let values = bind_values(binds);
        let mut refs = bind_refs(&values);
        // 将临时 CLOB 句柄以命名参数追加到绑定引用切片中，参与同一条 DML 语句执行。
        refs.push((name, &clob));
        Ok(self.connection.execute_named(sql, &refs)?.row_count()?)
    }

    fn commit(&self) -> Result<(), DbError> {
        OracleTx::commit(self)
    }

    fn rollback(&self) -> Result<(), DbError> {
        OracleTx::rollback(self)
    }
}

impl<'a> OracleTx<'a> {
    /// 基于现有同步 Oracle 连接构造显式事务包装器。
    pub fn new(connection: &'a oracle::Connection) -> Self {
        Self { connection }
    }

    /// 在当前事务连接上执行命名参数 DML 语句并返回 `ExecuteResult`（不提交）。
    pub fn execute(&self, sql: &str, binds: BindMap) -> Result<ExecuteResult, DbError> {
        let bind_values = crate::db::oracle::bind_values(binds);
        let bind_refs = crate::db::oracle::bind_refs(&bind_values);
        let statement = self.connection.execute_named(sql, &bind_refs)?;
        Ok(ExecuteResult {
            rows_affected: statement.row_count()?,
        })
    }

    /// 提交当前连接上累积的事务修改。
    pub fn commit(&self) -> Result<(), DbError> {
        self.connection.commit()?;
        Ok(())
    }

    /// 回滚当前连接上未提交的事务修改。
    pub fn rollback(&self) -> Result<(), DbError> {
        self.connection.rollback()?;
        Ok(())
    }
}
