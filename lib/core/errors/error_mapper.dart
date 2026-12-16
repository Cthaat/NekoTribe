// 网络与业务异常归一化映射工具。
// 将 `DioException`、既有 `ApiException` 及其他未预期异常统一转换为 `ApiException`，
// 便于业务控制器与 UI 层使用一致的错误码和提示文案处理失败路径。

import 'package:dio/dio.dart';

import '../network/api_exception.dart';

/// 异常映射静态工具类。
class ErrorMapper {
  ErrorMapper._();

  /// 将任意捕获对象归一化为 `ApiException`。
  ///
  /// 对 `DioException` 优先尝试解包服务端 v2 错误信封（支持一层 `data` 嵌套），
  /// 缺失结构化响应体时回退为按 `DioExceptionType` 生成的通用网络错误描述；
  /// 非网络异常则统一归类为内部兜底错误码 `50001`。
  static ApiException toApiException(Object error) {
    if (error is ApiException) return error;
    if (error is DioException) {
      final status = error.response?.statusCode ?? 0;
      final body = error.response?.data;
      if (body is Map<String, dynamic>) {
        final envelope = _v2Envelope(body);
        final code = (envelope['code'] is num)
            ? (envelope['code'] as num).toInt()
            : status;
        final message = (envelope['message'] is String)
            ? envelope['message'] as String
            : error.message ?? 'Network error';
        return ApiException(
          code: code,
          statusCode: status,
          message: message,
          data: envelope['data'],
          cause: error,
        );
      }
      final message = _describeDio(error);
      return ApiException(
        code: status,
        statusCode: status,
        message: message,
        data: body,
        cause: error,
      );
    }
    return ApiException(code: 50001, message: error.toString(), cause: error);
  }

  /// 根据 `DioExceptionType` 生成面向调试与降级提示的英文错误摘要。
  static String _describeDio(DioException error) {
    switch (error.type) {
      case DioExceptionType.connectionTimeout:
      case DioExceptionType.sendTimeout:
      case DioExceptionType.receiveTimeout:
        return 'Network timeout';
      case DioExceptionType.connectionError:
        return 'Network error';
      case DioExceptionType.badCertificate:
        return 'Certificate error';
      case DioExceptionType.cancel:
        return 'Request cancelled';
      case DioExceptionType.badResponse:
        return 'Server error (${error.response?.statusCode ?? 'unknown'})';
      case DioExceptionType.unknown:
      // ignore: unreachable_switch_default
      default:
        return error.message ?? 'Unknown network error';
    }
  }

  /// 兼容部分网关或代理外层再包一层 `data` 的响应结构，提取包含 `code` 或 `meta` 的内层 v2 信封。
  static Map<String, dynamic> _v2Envelope(Map<String, dynamic> body) {
    if (body['code'] is num || body.containsKey('meta')) return body;
    final nested = body['data'];
    if (nested is Map<String, dynamic> &&
        (nested['code'] is num || nested.containsKey('meta'))) {
      return nested;
    }
    return body;
  }
}
