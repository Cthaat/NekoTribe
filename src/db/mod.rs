// Oracle 数据库访问层模块入口。
// 集中暴露空值规整、驱动连接与绑定适配、有界并发执行池、查询助手、行映射、显式事务以及动态值类型，
// 供上层业务仓储与服务统一调用，并重导出 `DbError` 作为数据库层统一错误类型。

/// 可选字符串到数据库 NULL 语义的规整扩展。
pub mod nullable;
/// Oracle 驱动建连、命名参数绑定适配与错误/执行结果定义。
pub mod oracle;
/// 基于信号量限流的按需连接 Oracle 异步执行池。
pub mod pool;
/// 面向函数式调用风格的查询转发助手。
pub mod query;
/// 统一大小写列名的通用结果行 `DbRow` 与 Oracle 行转换逻辑。
pub mod row;
/// 单连接显式事务抽象 `Transaction` 与 `OracleTx` 实现（含 CLOB 写入）。
pub mod tx;
/// 与驱动解耦的动态数据库值枚举 `DbValue` 及类型读取辅助方法。
pub mod value;

/// 重导出统一数据库错误类型，便于上层直接引用 `crate::db::DbError`。
pub use oracle::DbError;
