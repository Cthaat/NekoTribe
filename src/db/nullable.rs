// 可选文本空值规整工具。
// 在组装 Oracle 写入或更新参数前，将纯空白字符串统一折叠为 `None`（对应数据库 `NULL`），
// 避免空白脏数据入库，并与 Oracle 将空字符串视为 `NULL` 的语义保持一致。

/// 为可选文本类型提供空串规整为 `None` 的扩展能力。
pub trait NullableExt {
    /// 裁剪首尾空白字符；若结果为空串则返回 `None`，否则返回裁剪后的 `Some(String)`。
    fn null_if_empty(self) -> Option<String>;
}

// 为 `Option<String>` 实现空白折叠逻辑，供 DTO / 请求字段转入 `DbValue` 前链式调用。
impl NullableExt for Option<String> {
    fn null_if_empty(self) -> Option<String> {
        self.and_then(|value| {
            // 先去除首尾空白再判空，确保纯空格或换行输入同样被规范化为 NULL。
            let trimmed = value.trim().to_string();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        })
    }
}
