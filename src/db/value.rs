// 与具体驱动解耦的动态数据库值模型。
// 同时承担入库绑定参数载体（转 `OracleBindValue`）与查询结果单元格载体（存于 `DbRow`），
// 并借助 `#[serde(untagged)]` 支持在测试夹具或日志中直接序列化为对应的 JSON 基本类型。

use serde::{Deserialize, Serialize};

/// 通用数据库字段值枚举。
/// 使用 `#[serde(untagged)]` 按原生值形态序列化，不附带额外枚举标签包装。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DbValue {
    /// 数据库 `NULL` 空值。
    Null,
    /// 普通字符串值（Oracle 行读取时所有非空列也先统一落入此变体）。
    String(String),
    /// 64 位有符号整数值。
    I64(i64),
    /// 64 位浮点数值。
    F64(f64),
    /// 布尔标志，绑定至 Oracle 时会转换为数值 `0`/`1`。
    BoolNumber(bool),
    /// 已序列化为 JSON 文本的字段值（语义区分于普通文本，绑定仍按字符串传递）。
    JsonString(String),
    /// 格式化后的时间戳字符串（语义区分于普通文本，由 SQL 侧或约定格式解析）。
    TimestampString(String),
}

impl DbValue {
    /// 将可选字符串折叠为 `DbValue`：`Some` 转为 `String`，`None` 转为 `Null`。
    pub fn from_option_string(value: Option<String>) -> Self {
        value.map(Self::String).unwrap_or(Self::Null)
    }

    /// 尝试将当前值解释为 `i64`：数值/布尔直接转换，文本类变体按十进制解析，空值或非法文本返回 `None`。
    pub fn as_i64(&self) -> Option<i64> {
        match self {
            Self::I64(value) => Some(*value),
            Self::F64(value) => Some(*value as i64),
            Self::BoolNumber(value) => Some(i64::from(*value)),
            // Oracle 结果行统一以字符串读取，因此 ID / 计数列通常以 String 变体存在，此处按整数解析。
            Self::String(value) | Self::JsonString(value) | Self::TimestampString(value) => {
                value.parse::<i64>().ok()
            }
            Self::Null => None,
        }
    }

    /// 仅当内部为文本类变体（`String`/`JsonString`/`TimestampString`）时借用其字符串切片，其余返回 `None`。
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(value) | Self::JsonString(value) | Self::TimestampString(value) => {
                Some(value)
            }
            _ => None,
        }
    }
}
