// HTTP SSE 流式响应中间件与任务局部增量通道模块：
// 当客户端通过 `Accept: text/event-stream` 协商流式响应时，在独立异步任务中注入 `DELTAS` 通道
// 供下游 AI 传输层实时推送 `delta` 帧，并在 Handler 完成后将最终 JSON 结果封装为 `done` 或 `failed` 终结帧；
// 若客户端提前断连，则借助 `CancelOnDrop` 立即中止后台推理任务。
use axum::{
    body::{Body, Bytes, to_bytes},
    http::{Request, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::{convert::Infallible, future::Future};
use tokio::{sync::mpsc, task::JoinHandle};

tokio::task_local! {
    /// 任务局部增量帧发送器；非流式请求或在 `without_deltas` 受限作用域内为 `None`。
    static DELTAS: Option<mpsc::Sender<Bytes>>;
}

/// 获取当前异步任务关联的 SSE 增量帧发送器（若未启用流式输出或处于受限作用域则返回 `None`）。
pub(crate) fn sender() -> Option<mpsc::Sender<Bytes>> {
    DELTAS.try_with(Clone::clone).ok().flatten()
}

/// 在子异步作用域内屏蔽 `DELTAS` 发送器，确保受限或中间阶段推理不会向客户端泄露增量文本。
pub(crate) async fn without_deltas<T>(operation: impl Future<Output = T>) -> T {
    DELTAS.scope(None, operation).await
}

/// 将单段增量文本编码为 `event: delta` SSE 字节帧。
pub(crate) fn delta(text: &str) -> Bytes {
    frame("delta", &json!({ "text": text }))
}

/// 按 SSE 协议格式拼接事件名与单行 JSON 载荷。
fn frame(kind: &str, data: &Value) -> Bytes {
    Bytes::from(format!("event: {kind}\ndata: {data}\n\n"))
}

/// 构造无法解析下游响应体时的兜底 50001 错误 JSON 载荷。
fn failed() -> Value {
    json!({ "code": 50001, "message": "服务器内部错误", "data": null, "meta": null })
}

/// 将下游 Handler 返回的 HTTP 响应体转换为 SSE 终结事件帧（2xx -> `done`，其余或非 JSON -> `failed`）。
async fn terminal(response: Response) -> Bytes {
    let success = response.status().is_success();
    let result = to_bytes(response.into_body(), 1024 * 1024)
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    match result {
        Some(value) => frame(if success { "done" } else { "failed" }, &value),
        None => frame("failed", &failed()),
    }
}

/// 包装 SSE 响应头：声明 UTF-8 事件流、禁止缓存并关闭反向代理缓冲以保证首字节实时送达。
fn event_response(body: Body) -> Response {
    (
        [
            (header::CONTENT_TYPE, "text/event-stream; charset=utf-8"),
            (header::CACHE_CONTROL, "private, no-store"),
            (header::HeaderName::from_static("x-accel-buffering"), "no"),
        ],
        body,
    )
        .into_response()
}

/// 响应流生命周期守卫：当客户端断开连接导致流被 drop 时自动中止后台 Handler 任务。
struct CancelOnDrop(JoinHandle<Response>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Axum SSE 中间件：根据 `Accept` 头决定透传常规响应或切换为事件流并桥接增量帧与终结事件。
pub(crate) async fn stream_response(request: Request<Body>, next: Next) -> Response {
    let accept = request
        .headers()
        .get(header::ACCEPT)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    // 仅当 Accept 显式包含 text/event-stream 且未被 q=0 禁用时启用流式协议
    let streamed = accept.split(',').any(|entry| {
        let mut parts = entry.split(';').map(str::trim);
        parts
            .next()
            .is_some_and(|kind| kind.eq_ignore_ascii_case("text/event-stream"))
            && !parts.any(|param| param == "q=0")
    });
    if !streamed {
        return next.run(request).await;
    }

    // 有界通道提供自然背压；同时把当前 RequestId 透传至子任务，保证审计日志可关联
    let (sender, mut events) = mpsc::channel(8);
    let id = request.extensions().get::<crate::middleware::request_id::RequestId>().cloned();
    let mut task = CancelOnDrop(tokio::spawn(crate::middleware::request_id::scope(
        id, DELTAS.scope(Some(sender), next.run(request)),
    )));
    // Prioritize queued deltas when a provider emits its last chunk and returns together.
    // 在发送首个 SSE 响应头之前等待首条增量或 Handler 提前结束：
    // 若未产出任何增量即返回非 2xx 错误（如鉴权/参数失败），则直接按原始 HTTP 状态码响应。
    let first = tokio::select! {
        biased;
        Some(chunk) = events.recv() => chunk,
        result = &mut task.0 => {
            return match result {
                Ok(response) if response.status().is_success() => event_response(Body::from(terminal(response).await)),
                Ok(response) => response,
                Err(_) => (axum::http::StatusCode::INTERNAL_SERVER_ERROR, axum::Json(failed())).into_response(),
            };
        }
    };
    // 已确认存在增量数据：依次吐出首帧、剩余增量帧，待发送端全部关闭后再等待任务结果发送终结帧
    let remaining = futures_util::stream::unfold(
        (events, Some(task), Some(first)),
        |(mut events, mut task, first)| async move {
            if let Some(first) = first {
                return Some((Ok::<_, Infallible>(first), (events, task, None)));
            }
            if let Some(event) = events.recv().await {
                return Some((Ok(event), (events, task, None)));
            }
            let mut completed = task.take()?;
            let last = match (&mut completed.0).await {
                Ok(response) => terminal(response).await,
                Err(_) => frame("failed", &failed()),
            };
            Some((Ok(last), (events, None, None)))
        },
    );
    event_response(Body::from_stream(remaining))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Json, Router, middleware, routing::post};
    use tower::ServiceExt;

    #[tokio::test]
    async fn generation_stream_terminates_after_the_handler_result() {
        let app = Router::new().route(
            "/",
            post(|| async {
                sender().unwrap().send(delta("draft")).await.unwrap();
                (
                    axum::http::StatusCode::CONFLICT,
                    Json(json!({"code":40901,"data":null})),
                )
            })
            .layer(middleware::from_fn(stream_response)),
        );
        let result = app
            .oneshot(
                Request::post("/")
                    .header(header::ACCEPT, "text/event-stream")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            result.headers()[header::CONTENT_TYPE],
            "text/event-stream; charset=utf-8"
        );
        let body = to_bytes(result.into_body(), 4096).await.unwrap();
        let body = std::str::from_utf8(&body).unwrap();
        assert!(body.starts_with("event: delta\ndata: {\"text\":\"draft\"}\n\n"));
        assert!(body.ends_with("event: failed\ndata: {\"code\":40901,\"data\":null}\n\n"));
    }

    #[tokio::test]
    async fn restricted_inference_cannot_access_the_response_delta_sender() {
        let (response_sender, mut events) = mpsc::channel(8);
        DELTAS
            .scope(Some(response_sender), async {
                without_deltas(async {
                    tokio::task::yield_now().await;
                    assert!(sender().is_none());
                })
                .await;
                sender().unwrap().send(delta("public draft")).await.unwrap();
            })
            .await;
        assert_eq!(events.recv().await.unwrap(), delta("public draft"));
        assert!(events.recv().await.is_none());
    }
}
