// 标准化 API 异常模型。
// 由 `ApiClient` 与 `ErrorMapper` 构造并向上抛出，同时承载后端 v2 业务码、HTTP 状态码、
// 限流退避秒数及附加错误载荷，便于表现层执行精细化错误分支处理。

/// 封装接口业务失败或网络传输异常的标准异常对象。
class ApiException implements Exception {
  ApiException({
    required this.code,
    required this.message,
    this.statusCode,
    this.retryAfterSeconds,
    this.data,
    this.cause,
  });

  /// 后端 v2 业务错误码（无信封时回退为 HTTP 状态码或客户端内部兜底码）。
  final int code;

  /// 服务端返回或本地映射的可读错误描述。
  final String message;

  /// 原始 HTTP 状态码（无响应或非 HTTP 异常时可为 `null` 或 `0`）。
  final int? statusCode;

  /// HTTP 429 限流响应中从 `Retry-After` 头解析得到的建议等待秒数。
  final int? retryAfterSeconds;

  /// 服务端随错误返回的附加数据（如字段校验详情或二次验证挑战上下文）。
  final dynamic data;

  /// 触发此异常的原始底层异常对象，便于日志排查。
  final Object? cause;

  /// 是否为未认证或凭证失效错误（HTTP 401 或业务码 40101）。
  bool get isUnauthorized => statusCode == 401 || code == 40101;

  /// 是否为无权限访问错误（HTTP 403 或业务码 40301）。
  bool get isForbidden => statusCode == 403 || code == 40301;

  /// 是否为目标资源不存在错误（HTTP 404 或业务码 40401）。
  bool get isNotFound => statusCode == 404 || code == 40401;

  /// 是否为请求参数语义校验失败（HTTP 422 或业务码 42201）。
  bool get isValidation => statusCode == 422 || code == 42201;

  /// 是否为请求格式或前置条件错误（HTTP 400 或业务码 40001）。
  bool get isBadRequest => statusCode == 400 || code == 40001;

  /// 格式化关键诊断字段，避免在日志中意外泄露过大的 `data` 载荷。
  @override
  String toString() =>
      'ApiException(code: $code, statusCode: $statusCode, message: $message)';
}
