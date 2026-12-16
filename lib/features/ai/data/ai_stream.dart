// AI 生成请求的通用传输与 SSE（Server-Sent Events）流解析层。
// 供写作、知识库问答、群组草稿和审核建议等 AI 生成接口复用：
// 当调用方提供 `onDelta` 回调时协商 `text/event-stream` 流式响应，否则降级为标准 JSON 请求。

import 'dart:async';
import 'dart:convert';

import 'package:dio/dio.dart';

import '../../../core/network/api_client.dart';
import '../../../core/network/api_exception.dart';
import '../../../core/utils/json_utils.dart';

/// 发送 AI 生成请求并解码最终业务结果。
///
/// 未传入 `onDelta` 时直接复用 `ApiClient.requestData` 的常规 JSON 通道；
/// 传入 `onDelta` 时通过底层 `Dio` 发起流式请求，自行处理非 200 错误信封（含 `retry-after`）
/// 并将 200 流交由 `readAiStream` 逐事件消费。
Future<T> generateAiData<T>(
  ApiClient client,
  String path, {
  required String method,
  Object? data,
  CancelToken? cancelToken,
  required T Function(Object?) decode,
  void Function(String)? onDelta,
}) async {
  // 无增量预览需求时直接走标准 JSON 请求与统一错误处理链路。
  if (onDelta == null) {
    return client.requestData<T>(
      path,
      method: method,
      data: data,
      cancelToken: cancelToken,
      decode: decode,
    );
  }
  // 流式模式下显式声明接收 SSE、禁用重定向，并放行所有状态码以便手动读取错误流内容。
  final response = await client.raw.request<ResponseBody>(
    path,
    data: data,
    cancelToken: cancelToken,
    options: Options(
      method: method,
      responseType: ResponseType.stream,
      headers: {'Accept': 'text/event-stream'},
      followRedirects: false,
      validateStatus: (_) => true,
    ),
  );
  final body = response.data;
  if (body == null) throw const FormatException('Missing generation response');
  // 非 200 响应不会下发 SSE 帧，需完整读取错误响应体并转换为带限流重试时间的 `ApiException`。
  if (response.statusCode != 200) {
    final status = response.statusCode ?? 500;
    final raw = await utf8.decoder.bind(body.stream).join();
    final json = toMap(jsonDecode(raw));
    final payload = json['data'] is Map ? toMap(json['data']) : json;
    throw ApiException(
      statusCode: status,
      code: payload['code'] as int? ?? status * 100 + 1,
      message: payload['message'] as String? ?? 'Generation failed',
      retryAfterSeconds: int.tryParse(
        response.headers.value('retry-after') ?? '',
      ),
    );
  }
  return readAiStream(body, decode, onDelta);
}

/// 解析 AI 生成接口返回的 SSE 字节流。
///
/// 按空行切分事件帧：`delta` 事件实时回调 `onDelta` 推送增量文本；
/// `done` 事件（且 `code == 200`）交由 `decode` 产出最终返回值；
/// `failed` 事件映射为 `ApiException`；流在收到 `done` 前意外结束则抛出 `FormatException`。
Future<T> readAiStream<T>(
  ResponseBody response,
  T Function(Object?) decode,
  void Function(String) onDelta,
) async {
  String? event;
  String? data;
  final lines = StreamIterator(
    utf8.decoder.bind(response.stream).transform(const LineSplitter()),
  );
  try {
    while (await lines.moveNext()) {
      final line = lines.current;
      if (line.startsWith('event: ')) event = line.substring(7);
      if (line.startsWith('data: ')) data = line.substring(6);
      // SSE 协议以空行作为单个事件帧的结束标记，未集齐事件名与数据前继续读取。
      if (line.isNotEmpty || event == null || data == null) continue;
      final payload = toMap(jsonDecode(data));
      if (event == 'delta' && payload['text'] is String) {
        onDelta(payload['text'] as String);
      } else if (event == 'done' &&
          payload['code'] == 200 &&
          payload.containsKey('data')) {
        return decode(payload['data']);
      } else if (event == 'failed') {
        final code = payload['code'] as int? ?? 50001;
        throw ApiException(
          code: code,
          statusCode: code ~/ 100,
          message: payload['message'] as String? ?? 'Generation failed',
        );
      }
      // 重置当前帧缓存，准备解析下一条 SSE 事件。
      event = null;
      data = null;
    }
    throw const FormatException('Generation stream ended before completion');
  } finally {
    // 无论正常结束还是异常中断，都主动取消底层流迭代以释放网络连接。
    unawaited(lines.cancel());
  }
}
