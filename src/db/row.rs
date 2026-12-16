// 数据库结果行抽象与 Oracle 行映射工具。
// 所有列在读取时统一将列名规整为 ASCII 大写并存入有序 `BTreeMap`，
// 消除 Oracle 未加引号标识符默认大写与上层大小写写法不一致导致的取值遗漏。

use std::collections::BTreeMap;

use crate::db::{oracle::DbError, value::DbValue};

/// 通用数据库结果行类型，键为全大写的列名，值为动态 `DbValue`。
pub type DbRow = BTreeMap<String, DbValue>;

/// 以大小写无关的方式从 `DbRow` 读取指定列的值（内部自动转成 ASCII 大写查表）。
pub fn row_value<'a>(row: &'a DbRow, key: &str) -> Option<&'a DbValue> {
    row.get(&key.to_ascii_uppercase())
}

/// 将单条 `oracle::Row` 物化为与驱动无关的 `DbRow`。
/// 按列位置以 `Option<String>` 统一提取各列数据，保留 `NULL` 语义并统一列名大小写。
pub fn oracle_row_to_db_row(row: &oracle::Row) -> Result<DbRow, DbError> {
    let mut output = DbRow::new();
    for (index, column) in row.column_info().iter().enumerate() {
        // 利用 oracle 驱动的通用文本转换能力按列下标读取，空值映射为 DbValue::Null。
        let value = row.get::<usize, Option<String>>(index)?;
        output.insert(
            column.name().to_ascii_uppercase(),
            DbValue::from_option_string(value),
        );
    }
    Ok(output)
}
