// 后端部署端点（API 就绪接口与静态媒体资源）可用性探测与状态归类。
// 通过条件导入在原生端走 `HttpClient`、Web 端走 Fetch API 发起非重定向短超时探测，
// 供设置页及端点切换流程并发校验 `AppConfig` 中的 API 与存储基址是否就绪。

import 'dart:convert';

import '../config/app_config.dart';
import '../storage/asset_url_resolver.dart';
import 'endpoint_probe_native.dart'
    if (dart.library.js_interop) 'endpoint_probe_web.dart';

/// 单个后端端点的探测就绪状态。
///
/// - `ready`：状态码与响应协议均校验通过；
/// - `unavailable`：服务端明确返回 503 且标识为不可用；
/// - `unsupported`：路由不存在（404/405）或响应体/媒体头不符合预期协议；
/// - `unreachable`：网络异常、超时、被重定向或返回其他非预期状态码。
enum EndpointReadiness { ready, unavailable, unsupported, unreachable }

/// 一次部署检测返回的 API 与媒体存储就绪结果对。
typedef EndpointChecks = ({EndpointReadiness api, EndpointReadiness media});

/// 并发探测 `config` 中的 API 就绪接口与默认头像静态资源，避免串行等待放大超时。
Future<EndpointChecks> probeDeploymentEndpoints(AppConfig config) async {
  final api = probeEndpointReadiness(config.apiBaseUrl);
  final mediaUrl = AssetUrlResolver(
    config,
  ).resolve(AssetUrlResolver.defaultAvatarPath);
  final media = _probeMedia(Uri.parse(mediaUrl));
  return (api: await api, media: await media);
}

/// 规范化 API 基址并请求 `/api/ready`（5 秒超时、4 KiB 响应体上限）。
///
/// 任何网络错误、超时或超限解析异常统一折叠为 `EndpointReadiness.unreachable`。
Future<EndpointReadiness> probeEndpointReadiness(String address) async {
  final base = AppConfig.fromCustom(apiBaseUrl: address).apiBaseUrl;
  final url = Uri.parse('$base/api/ready');
  try {
    final response = await requestEndpointProbe(
      url,
      const Duration(seconds: 5),
      4096,
    );
    return classifyEndpointReadiness(response.status, response.body);
  } catch (_) {
    return EndpointReadiness.unreachable;
  }
}

/// 以 `HEAD` 方式探测媒体存储的默认头像地址，不拉取响应体（`limit = 0`）。
Future<EndpointReadiness> _probeMedia(Uri url) async {
  try {
    final response = await requestEndpointProbe(
      url,
      const Duration(seconds: 5),
      0,
      head: true,
    );
    return classifyMediaReadiness(
      response.status,
      response.contentType,
      response.contentLength,
    );
  } catch (_) {
    return EndpointReadiness.unreachable;
  }
}

/// 根据媒体 `HEAD` 响应的状态码与头信息判定静态资源服务是否就绪。
///
/// 仅当返回 200、MIME 主类型为 `image/png` 且 `Content-Length` 为正整数时视为 `ready`，
/// 用以排除 SPA 回退 HTML 页或空响应造成的误判。
EndpointReadiness classifyMediaReadiness(
  int status,
  String? contentType,
  String? contentLength,
) {
  if (status == 503) return EndpointReadiness.unavailable;
  if (status == 404 || status == 405) return EndpointReadiness.unsupported;
  if (status != 200) return EndpointReadiness.unreachable;
  final mime = contentType?.split(';').first.trim().toLowerCase();
  final length = int.tryParse(contentLength ?? '', radix: 10);
  return mime == 'image/png' && length != null && length > 0
      ? EndpointReadiness.ready
      : EndpointReadiness.unsupported;
}

/// 依据 `/api/ready` 的 HTTP 状态码与 JSON 载荷严格归类 API 就绪状态。
///
/// 必须满足 `200` 对应 `{"status":"ready"}` 或 `503` 对应 `{"status":"unavailable"}`，
/// 防止前端静态站或旧版网关对未知路径返回 200 HTML 导致误认为后端可用。
EndpointReadiness classifyEndpointReadiness(int status, List<int> body) {
  if (status == 404 || status == 405) return EndpointReadiness.unsupported;
  if (status != 200 && status != 503) return EndpointReadiness.unreachable;
  try {
    final result = jsonDecode(utf8.decode(body));
    if (result is Map) {
      if (status == 200 && result['status'] == 'ready') {
        return EndpointReadiness.ready;
      }
      if (status == 503 && result['status'] == 'unavailable') {
        return EndpointReadiness.unavailable;
      }
    }
  } on FormatException {
    // A frontend or older proxy can return HTML with 200 for unknown paths.
  }
  return EndpointReadiness.unsupported;
}
