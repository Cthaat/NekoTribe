// Web 平台端点探测的底层 Fetch API 实现。
// 由 `endpoint_probe.dart` 在支持 `dart.library.js_interop` 时条件导入，
// 借助 `window.fetch`、`ReadableStream` 与 `AbortController` 执行无凭据、禁重定向且带体积上限的探活。

import 'dart:js_interop';
import 'dart:typed_data';

import 'package:web/web.dart' as web;
import 'endpoint_probe_response.dart';

/// 在浏览器环境通过 Fetch API 向 `uri` 发起单次 `GET` / `HEAD` 探活请求。
///
/// 全程受 `timeout` 与 `limit` 双重约束，无论正常结束、超时还是超限均会在 `finally` 中
/// 触发 `AbortController.abort()` 以中止残留网络流。
Future<EndpointProbeResponse> requestEndpointProbe(
  Uri uri,
  Duration timeout,
  int limit, {
  bool head = false,
}) async {
  final abort = web.AbortController();
  Future<EndpointProbeResponse> read() async {
    // 显式关闭凭据发送、禁止跟随重定向并绕过浏览器缓存，避免受旧缓存或登录态干扰。
    final response = await web.window
        .fetch(
          uri.toString().toJS,
          web.RequestInit(
            method: head ? 'HEAD' : 'GET',
            headers: web.Headers()
              ..set('Accept', head ? 'image/png' : 'application/json'),
            credentials: 'omit',
            redirect: 'error',
            cache: 'no-store',
            signal: abort.signal,
          ),
        )
        .toDart;
    final stream = response.body;
    final bytes = BytesBuilder(copy: false);
    // 对 GET 的 200/503 响应按块流式读取并检查累计字节数，防止异常大页面直接占满内存。
    if (!head &&
        (response.status == 200 || response.status == 503) &&
        stream != null) {
      final reader = web.ReadableStreamDefaultReader(stream);
      try {
        while (true) {
          final result = await reader.read().toDart;
          if (result.done) break;
          final chunk = (result.value as JSUint8Array).toDart;
          if (chunk.length > limit - bytes.length) {
            throw const FormatException('Invalid readiness response');
          }
          bytes.add(chunk);
        }
      } finally {
        reader.releaseLock();
      }
    }
    return (
      status: response.status,
      body: bytes.takeBytes(),
      contentType: response.headers.get('content-type'),
      contentLength: response.headers.get('content-length'),
    );
  }

  // 外层统一控制总超时；结束或异常后立即 abort，释放未消费完的 Fetch 连接。
  try {
    return await read().timeout(timeout);
  } finally {
    abort.abort();
  }
}
