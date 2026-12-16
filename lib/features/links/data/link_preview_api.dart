// 外部链接预览元数据 HTTP 接口封装，对接后端 `/link-preview` 端点抓取目标网页摘要。
// 请求发出前强制经 `normalizePreviewUrl` 校验并规范化目标地址，支持通过 `CancelToken` 随视图销毁取消；
// 响应体要求必须包含 `preview` 键，其值为 null 表示该链接无可用预览元数据而非协议错误。

import 'package:dio/dio.dart';

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/utils/json_utils.dart';
import '../domain/link_preview.dart';

/// 链接预览 API 客户端，由 `ContentLinkPreview` 的 Riverpod 异步 Provider 按需调用。
class LinkPreviewApi {
  /// 使用共享 `ApiClient` 构造链接预览客户端。
  LinkPreviewApi(this._client);

  final ApiClient _client;

  /// 拉取指定外部链接的预览摘要；若 URL 未通过安全归一化校验则直接抛出 `FormatException`。
  Future<V2LinkPreview?> read(Uri url, {required CancelToken cancelToken}) {
    final target = normalizePreviewUrl(url.toString());
    if (target == null) {
      throw const FormatException('Invalid URL for link preview');
    }
    return _client.requestData<V2LinkPreview?>(
      ApiPaths.linkPreview,
      query: {'url': target.toString()},
      cancelToken: cancelToken,
      decode: (value) {
        final envelope = toMap(value);
        // 显式区分“缺少 preview 字段的契约错误”与“服务端返回 preview: null 的无摘要状态”
        if (!envelope.containsKey('preview')) {
          throw const FormatException('Missing link preview');
        }
        final data = envelope['preview'];
        return data == null ? null : V2LinkPreview.fromJson(toMap(data));
      },
    );
  }
}
