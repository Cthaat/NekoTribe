// API v2 统一响应信封与分页元数据契约定义。
// 所有 v2 接口成功/失败响应均采用 `{ code, message, data, meta }` 顶层结构：
// 成功时约定 `code = 200`，失败时由 `ApiError` 写入五位业务错误码并将 `data` 置为 `None`。

use serde::Serialize;

/// API v2 标准响应信封，泛型参数 `T` 为接口业务载荷类型。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct V2Response<T>
where
    T: Serialize,
{
    /// 业务状态码：200 表示成功，其余为五位业务错误码（如 40001、40404、50001）。
    pub code: i32,
    /// 面向客户端的简要提示或错误文案。
    pub message: String,
    /// 具体业务载荷；无载荷或错误场景通常使用 `Option<()>` 序列化为 `null`。
    pub data: T,
    /// 可选附加元信息（如分页统计）；非分页接口为 `None`（序列化为 `null`）。
    pub meta: Option<V2Meta>,
}

/// 不携带业务载荷（`data: null`）的标准 v2 响应类型别名，常用于错误响应与无内容确认。
pub type V2NullResponse = V2Response<Option<()>>;

/// API v2 列表接口的分页元数据结构体；各字段为 `None` 时自动省略输出。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct V2Meta {
    /// 当前页码（1-based）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page: Option<u32>,
    /// 每页条数。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_size: Option<u32>,
    /// 满足筛选条件的总记录数。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    /// 是否存在下一页，供前端控制加载更多或分页按钮状态。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_next: Option<bool>,
}

impl<T> V2Response<T>
where
    T: Serialize,
{
    /// 构造默认成功消息 `"success"` 的业务成功响应（`code = 200`）。
    pub fn ok(data: T) -> Self {
        Self::ok_with_message(data, "success")
    }

    /// 构造带自定义成功提示文案的业务成功响应（`code = 200`, `meta = None`）。
    pub fn ok_with_message(data: T, message: impl Into<String>) -> Self {
        Self {
            code: 200,
            message: message.into(),
            data,
            meta: None,
        }
    }

    /// 为已有响应附加分页或扩展元信息 `V2Meta`，支持链式构建。
    pub fn with_meta(mut self, meta: V2Meta) -> Self {
        self.meta = Some(meta);
        self
    }
}

impl V2Response<Option<()>> {
    /// 构造 `code = 200` 且 `data = None` 的纯提示成功响应（如删除、登出确认）。
    pub fn null(message: impl Into<String>) -> Self {
        Self {
            code: 200,
            message: message.into(),
            data: None,
            meta: None,
        }
    }
}

impl V2Meta {
    /// 根据页码、每页大小与总记录数构造分页元数据，并自动推导 `has_next`。
    pub fn page(page: u32, page_size: u32, total: u64) -> Self {
        Self {
            page: Some(page),
            page_size: Some(page_size),
            total: Some(total),
            // 升宽至 u64 后比较 `page * page_size < total`，避免大页码相乘溢出。
            has_next: Some(u64::from(page) * u64::from(page_size) < total),
        }
    }
}
