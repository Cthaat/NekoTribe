// Web 平台 API 专用 `Dio` 实例工厂与严格禁止重定向的 Fetch 适配器。
// 浏览器 XHR 无法拦截 3xx 自动重定向；当请求显式设置 `followRedirects = false` 时，
// 由本文件改用 Fetch API（`redirect: 'error'`）发起请求，并完整支持取消、超时及 SSE 流式读取。

import 'dart:js_interop';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:web/web.dart' as web;

/// 创建 Web 端 API 使用的 `Dio` 实例，并挂载严格重定向拦截适配器。
Dio createApiDio() {
  final dio = Dio();
  dio.httpClientAdapter = _StrictRedirectAdapter(dio.httpClientAdapter);
  return dio;
}

/// 面向 Web 端的 `HttpClientAdapter` 包装器：允许重定向的请求委托给默认适配器，
/// 禁止重定向的请求改走 Fetch API，避免 XHR 自动跟随 3xx 泄露凭据或绕过端点校验。
///
/// XHR follows redirects automatically. Use Fetch for requests that forbid them.
class _StrictRedirectAdapter implements HttpClientAdapter {
  _StrictRedirectAdapter(this._defaultAdapter);

  final HttpClientAdapter _defaultAdapter;

  /// 追踪仍在执行中的 Fetch 控制器，供 `close(force: true)` 统一中止在途请求。
  final _active = <web.AbortController>{};

  @override
  Future<ResponseBody> fetch(
    RequestOptions options,
    Stream<Uint8List>? requestStream,
    Future<void>? cancelFuture,
  ) {
    // 允许自动跟随重定向的请求直接交由 Dio 默认浏览器适配器处理。
    if (options.followRedirects) {
      return _defaultAdapter.fetch(options, requestStream, cancelFuture);
    }
    return _fetchWithoutRedirects(options, requestStream, cancelFuture);
  }

  /// 通过 Fetch API 执行禁止重定向的请求，并统一协调取消信号、总超时及流式生命周期。
  Future<ResponseBody> _fetchWithoutRedirects(
    RequestOptions options,
    Stream<Uint8List>? requestStream,
    Future<void>? cancelFuture,
  ) async {
    final abort = web.AbortController();
    _active.add(abort);
    cancelFuture?.then((_) => abort.abort());
    void close() {
      _active.remove(abort);
      abort.abort();
    }

    // Fetch 无独立分阶段超时控制，将连接、发送与接收超时累加为单次请求总超时。
    var streaming = false;
    final timeout =
        (options.connectTimeout ?? Duration.zero) +
        (options.sendTimeout ?? Duration.zero) +
        (options.receiveTimeout ?? Duration.zero);
    try {
      final request = _send(options, requestStream, abort.signal, close);
      final result = timeout == Duration.zero
          ? await request
          : await request.timeout(
              timeout,
              onTimeout: () => throw DioException.receiveTimeout(
                timeout: timeout,
                requestOptions: options,
              ),
            );
      // SSE 流式响应需保持连接直到调用方消费结束或主动关闭，因此跳过 finally 中的立即 abort。
      streaming =
          options.responseType == ResponseType.stream &&
          result.statusCode == 200 &&
          result.headers[Headers.contentTypeHeader]?.first.startsWith(
                'text/event-stream',
              ) ==
              true;
      return result;
    } finally {
      if (!streaming) close();
    }
  }

  /// 构造 Fetch 请求参数、发送网络请求，并按是否为 SSE 流分别封装 `ResponseBody`。
  Future<ResponseBody> _send(
    RequestOptions options,
    Stream<Uint8List>? requestStream,
    web.AbortSignal signal,
    void Function() close,
  ) async {
    // 浏览器 Fetch 禁止手动指定 Content-Length，此处过滤后由浏览器根据 body 自动计算。
    final headers = web.Headers();
    options.headers.forEach((name, value) {
      if (name.toLowerCase() != Headers.contentLengthHeader) {
        headers.set(
          name,
          value is Iterable ? value.join(', ') : value.toString(),
        );
      }
    });
    // Fetch 请求体需先汇总为 `Blob`；读取请求流期间持续响应外部取消信号。
    web.Blob? body;
    if (requestStream != null) {
      final parts = <JSUint8Array>[];
      await for (final chunk in requestStream) {
        if (signal.aborted) {
          throw DioException.requestCancelled(
            requestOptions: options,
            reason: null,
          );
        }
        parts.add(chunk.toJS);
      }
      body = web.Blob(parts.toJS);
    }
    // 使用 `redirect: 'error'` 阻止浏览器静默跟随 3xx，同时按 `withCredentials` 切换跨域凭据策略。
    final response = await web.window
        .fetch(
          options.uri.toString().toJS,
          web.RequestInit(
            method: options.method,
            headers: headers,
            body: body,
            credentials: options.extra['withCredentials'] == true
                ? 'include'
                : 'same-origin',
            redirect: 'error',
            cache: 'no-store',
            signal: signal,
          ),
        )
        .toDart;
    final responseHeaders = <String, List<String>>{};
    _FetchHeaders(response.headers).forEach(
      ((String value, String name) {
        responseHeaders[name] = [value];
      }).toJS,
    );
    // 仅当调用方要求流式响应且返回 200 `text/event-stream` 时保持流式读取；其余情况直接缓冲完整字节。
    final stream = response.body;
    if (options.responseType == ResponseType.stream &&
        response.status == 200 &&
        response.headers
                .get(Headers.contentTypeHeader)
                ?.startsWith('text/event-stream') ==
            true &&
        stream != null) {
      return ResponseBody(
        _readEvents(stream, close),
        response.status,
        headers: responseHeaders,
        statusMessage: response.statusText,
        onClose: close,
      );
    }
    final bytes = (await response.arrayBuffer().toDart).toDart.asUint8List();
    return ResponseBody.fromBytes(
      bytes,
      response.status,
      headers: responseHeaders,
      statusMessage: response.statusText,
    );
  }

  /// 将浏览器 `ReadableStream` 转为 Dart 异步字节流，消费结束或报错后释放锁并清理连接。
  Stream<Uint8List> _readEvents(
    web.ReadableStream stream,
    void Function() close,
  ) async* {
    final reader = web.ReadableStreamDefaultReader(stream);
    try {
      while (true) {
        final chunk = await reader.read().toDart;
        if (chunk.done) return;
        yield (chunk.value as JSUint8Array).toDart;
      }
    } finally {
      reader.releaseLock();
      close();
    }
  }

  /// 关闭适配器；`force` 为 `true` 时立即中止所有尚未完成的 Fetch 请求。
  @override
  void close({bool force = false}) {
    if (force) {
      for (final request in _active) {
        request.abort();
      }
    }
    _defaultAdapter.close(force: force);
  }
}

/// 暴露 JS `Headers.prototype.forEach` 的最小 interop 扩展类型，用于遍历响应头键值对。
extension type _FetchHeaders(JSObject _) implements JSObject {
  external void forEach(JSFunction callback);
}
