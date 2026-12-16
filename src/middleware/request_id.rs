// 全链路请求追踪 ID（`x-request-id`）中间件与任务级上下文传播模块。
// 位于路由中间件栈最外层：校验入站 `x-request-id` 是否满足可观测性契约正则且仅出现一次，
// 合法则透传复用、否则生成新的 UUID v4；随后同步写入请求头、Axum `Extensions`、Tokio `task_local!` 作用域，
// 并在下游完成后回写到响应头，供日志中间件和深层异步服务统一关联同一请求链路。

use axum::{
    body::Body,
    http::{header::HeaderName, HeaderValue, Request},
    middleware::Next,
    response::Response,
};
use std::{future::Future, sync::OnceLock};
use uuid::Uuid;

/// 请求与响应中传递链路追踪 ID 的标准 HTTP 头名。
const REQUEST_ID_HEADER: HeaderName = HeaderName::from_static("x-request-id");

/// 存放于请求 `Extensions` 及 Tokio 任务局部变量中的已校验请求 ID 包装类型。
#[derive(Clone)]
pub(crate) struct RequestId(pub String);

// 任务级局部存储，使无法直接访问 Axum `Request` 的深层异步函数也能获取当前请求 ID。
tokio::task_local! { static CURRENT: Option<RequestId>; }

/// 读取当前异步任务上下文中的 `RequestId`；在非请求作用域（如后台定时任务）调用时安全返回 `None`。
pub(crate) fn current() -> Option<RequestId> {
    CURRENT.try_with(Clone::clone).ok().flatten()
}

/// 在指定 `RequestId` 的任务局部作用域内驱动 `future`，确保内部任意 `.await` 节点均可见该 ID。
pub(crate) async fn scope<T>(id: Option<RequestId>, future: impl Future<Output = T>) -> T {
    CURRENT.scope(id, future).await
}

/// 校验/补齐 `x-request-id` 并贯穿整个请求响应周期的 Axum 中间件。
pub async fn request_id(mut request: Request<Body>, next: Next) -> Response {
    // 懒编译一次契约约定的请求 ID 校验正则，避免每请求重复编译。
    static PATTERN: OnceLock<regex::Regex> = OnceLock::new();
    let pattern = PATTERN.get_or_init(|| {
        regex::Regex::new(&crate::observability::contract().request_id_pattern)
            .expect("synchronized request ID pattern")
    });
    let all = request.headers().get_all(&REQUEST_ID_HEADER);
    let mut values = all.iter();
    // 仅当客户端恰好携带单个且符合正则规范的 `x-request-id` 时才采纳，防止重复头歧义或日志注入。
    let request_id = match (
        values.next().and_then(|header| header.to_str().ok()),
        values.next(),
    ) {
        (Some(value), None) if pattern.is_match(value) => value.to_owned(),
        _ => Uuid::new_v4().to_string(),
    };
    let header = HeaderValue::from_str(&request_id).expect("validated request ID");
    let id = RequestId(request_id);
    // 覆写请求头（清除非法或多值旧头）并注入 Extensions，供内层中间件及反向代理上游读取。
    request
        .headers_mut()
        .insert(REQUEST_ID_HEADER, header.clone());
    request.extensions_mut().insert(id.clone());
    // 在 task-local 作用域内执行下游处理器，并将最终请求 ID 回写至响应头返回调用方。
    let mut response = scope(Some(id), next.run(request)).await;
    response.headers_mut().insert(REQUEST_ID_HEADER, header);
    response
}
