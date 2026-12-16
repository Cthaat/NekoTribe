// 分页查询参数解析与 Oracle 行号窗口计算模块。
// 将客户端传入的 `page` / `page_size` 字符串解析并钳位到安全边界，
// 输出兼容 Oracle `ROW_NUMBER()` / `ROWNUM` 闭区间筛选的 1-based 起止行号 `[start_row, end_row]`。
// 关键不变量：页码限制在 `[1, 10_000]`，单页条数限制在 `[1, 100]`，防止深分页与超大页拖垮数据库。

/// 已校验且钳位后的分页状态与 Oracle 1-based 行范围。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PageState {
    /// 当前页码（从 1 开始，范围 1..=10_000）。
    pub page: u32,
    /// 每页记录数（范围 1..=100）。
    pub page_size: u32,
    /// 当前页在结果集中的起始行号（含，1-based，供 Oracle `rn >= :start_row` 使用）。
    pub start_row: u64,
    /// 当前页在结果集中的结束行号（含，1-based，供 Oracle `rn <= :end_row` 使用）。
    pub end_row: u64,
}

impl PageState {
    /// 从原始查询参数解析并构造 `PageState`。
    /// 缺失、非正或无法解析的参数会回退至默认值（`page = 1`, `page_size = 20`）再按上下界钳位。
    pub fn from_query(page: Option<&str>, page_size: Option<&str>) -> Self {
        let page = parse_positive(page, 1).clamp(1, 10_000);
        let page_size = parse_positive(page_size, 20).clamp(1, 100);
        // 使用 u64 计算 1-based 闭区间 [start_row, end_row]，避免乘法溢出并直接对齐 Oracle 行号语义。
        let start_row = u64::from(page.saturating_sub(1)) * u64::from(page_size) + 1;
        let end_row = u64::from(page) * u64::from(page_size);

        Self {
            page,
            page_size,
            start_row,
            end_row,
        }
    }
}

/// 将可选字符串安全解析为严格大于 0 的 `u32`；空值、零、负数、非数字或超出 `u32` 上限时返回 `fallback`。
fn parse_positive(raw: Option<&str>, fallback: u32) -> u32 {
    // 先按 i64 解析以显式区分负数，再过滤 > 0 并收窄为 u32，避免溢出或非正数生效。
    raw.and_then(|value| value.trim().parse::<i64>().ok())
        .filter(|value| *value > 0)
        .and_then(|value| u32::try_from(value).ok())
        .unwrap_or(fallback)
}
