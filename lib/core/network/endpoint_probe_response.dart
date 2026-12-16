// 端点探测跨平台共享响应结构定义。
// 统一 `endpoint_probe_native.dart` 与 `endpoint_probe_web.dart` 的底层返回格式，
// 供 `endpoint_probe.dart` 中的就绪状态分类函数消费。

/// 单次端点探活返回的原始状态码、响应体字节以及媒体校验所需的响应头。
typedef EndpointProbeResponse = ({
  int status,
  List<int> body,
  String? contentType,
  String? contentLength,
});
