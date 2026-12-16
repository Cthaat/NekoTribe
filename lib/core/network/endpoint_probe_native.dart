// 原生平台（Android / iOS / Desktop）端点探测的底层 HTTP 实现。
// 由 `endpoint_probe.dart` 在非 Web 环境下条件导入，基于 `dart:io` 的 `HttpClient`
// 执行禁止重定向、限制响应体大小与硬超时控制的 `GET` / `HEAD` 探活请求。

import 'dart:io';
import 'dart:typed_data';

import 'endpoint_probe_response.dart';

/// 向指定 `uri` 发起单次原生 HTTP 探活请求，并在结束后强制关闭客户端连接。
///
/// `head` 为 `true` 时执行 `HEAD` 探测媒体头；否则执行 `GET` 并在状态码为 200/503 时
/// 最多读取 `limit` 字节响应体，超出即抛出 `FormatException` 防止异常大响应耗尽内存。
Future<EndpointProbeResponse> requestEndpointProbe(
  Uri uri,
  Duration timeout,
  int limit, {
  bool head = false,
}) async {
  final client = HttpClient();
  Future<EndpointProbeResponse> read() async {
    final request = await client.openUrl(head ? 'HEAD' : 'GET', uri);
    // 禁止自动跟随重定向，让 3xx 状态码直接回传给上层判定为不可达/异常配置。
    request.followRedirects = false;
    request.headers.set(
      HttpHeaders.acceptHeader,
      head ? 'image/png' : 'application/json',
    );
    final response = await request.close();
    final bytes = BytesBuilder(copy: false);
    // 仅对 GET 的 200/503 响应读取 body，并按剩余额度做流式上限保护，避免整包读入过大载荷。
    if (!head && (response.statusCode == 200 || response.statusCode == 503)) {
      await for (final chunk in response) {
        if (chunk.length > limit - bytes.length) {
          throw const FormatException('Invalid readiness response');
        }
        bytes.add(chunk);
      }
    }
    return (
      status: response.statusCode,
      body: bytes.takeBytes(),
      contentType: response.headers.value(HttpHeaders.contentTypeHeader),
      contentLength: response.headers.value(HttpHeaders.contentLengthHeader),
    );
  }

  // 将建连与读流纳入同一超时窗口，退出时强制销毁底层套接字避免句柄泄漏。
  try {
    return await read().timeout(timeout);
  } finally {
    client.close(force: true);
  }
}
