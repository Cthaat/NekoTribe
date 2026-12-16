// 核心 REST API 客户端，封装与后端 v2 接口通信的全部横切逻辑。
// 职责涵盖：标准客户端审计头注入、Bearer 鉴权与会话版本防串扰、单飞（single-flight）401 令牌刷新与自动重放、
// 端点切换即时失效、严禁重定向的敏感认证保护、Set-Cookie 令牌/受信任设备凭证提取，以及统一 v2 信封解包。

import 'dart:io' show Platform;

import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart';
import 'package:uuid/uuid.dart';

import '../auth/token_store.dart';
import '../config/app_config.dart';
import '../constants/api_paths.dart';
import 'api_exception.dart';
import 'api_response.dart';
import 'strict_redirect_native.dart'
    if (dart.library.js_interop) 'strict_redirect_web.dart';

/// 令牌刷新失败并清理本地会话后触发的登出回调类型。
typedef LogoutCallback = Future<void> Function();

/// 绑定到单个 `AppConfig` 实例的 HTTP 客户端；切换后端端点时通过 `dispose` 与 `endpointRevision` 整体退役重建。
class ApiClient {
  /// 初始化 `Dio` 实例并注册鉴权/401 恢复拦截器。
  ///
  /// 将 `validateStatus` 设为恒返回 `true`，使非 2xx 响应也进入统一的 `onResponse` 与 `_processResponse` 管线处理；
  /// 同时启用 `withCredentials` 以支持 Web 端随跨源请求携带和接收认证 Cookie。
  ApiClient({
    required this.config,
    required this.tokenStore,
    this.onLogout,
    Dio? dio,
  }) : _dio = dio ?? createApiDio(),
       _endpointRevision = tokenStore.endpointRevision {
    _dio.options
      ..baseUrl = config.apiBaseUrl
      ..connectTimeout = const Duration(seconds: 20)
      ..receiveTimeout = const Duration(seconds: 30)
      ..sendTimeout = const Duration(seconds: 60)
      ..responseType = ResponseType.json
      ..validateStatus = (_) => true;
    _dio.options.extra['withCredentials'] = true;
    _dio.interceptors.add(_buildInterceptor());
  }

  /// 当前客户端绑定的后端端点配置。
  final AppConfig config;

  /// 会话令牌、版本号及设备指纹存储源。
  final TokenStore tokenStore;

  /// 会话失效且成功清理本地凭据后通知上层重置认证态的回调。
  final LogoutCallback? onLogout;
  final Dio _dio;

  /// 构造时捕获的端点版本号，用于识别当前客户端是否已因切换后端而被淘汰。
  final int _endpointRevision;
  final _uuid = const Uuid();
  bool _disposed = false;

  /// 客户端是否已销毁或所属端点已过期；为 `true` 时所有请求和回调都应立即中止。
  bool get _inactive =>
      _disposed || _endpointRevision != tokenStore.endpointRevision;

  /// 当前正在执行的单飞刷新任务，避免并发 401 触发多次刷新导致刷新令牌被重放吊销。
  Future<void>? _refreshFuture;

  /// 与 `_refreshFuture` 绑定的会话版本号，确保不同会话周期不会复用旧刷新任务。
  int? _refreshRevision;

  /// 存储在 `RequestOptions.extra` 中的键：记录请求发起时的 `TokenStore.revision`。
  static const _authRevision = 'nekotribe.auth.revision';

  /// 存储在 `RequestOptions.extra` 中的键：标记该请求是否已经过一次 401 刷新重放，防止死循环。
  static const _authRetried = 'nekotribe.auth.retried';

  /// 服务端通过 `Set-Cookie` 下发的受信任设备 Cookie 名称。
  static const trustedDeviceCookie = 'nekotribe_trusted_device';

  /// 暴露底层 `Dio` 实例，供流式请求（如 SSE）或特殊文件上传场景复用拦截器与配置。
  Dio get raw => _dio;

  /// 标记客户端失效并强制关闭底层连接池，终止所有在途网络请求。
  void dispose() {
    if (_disposed) return;
    _disposed = true;
    _dio.close(force: true);
  }

  /// 构造端点已切换导致的取消异常，统一中断过期客户端的请求链路。
  DioException _endpointChanged(RequestOptions options) => DioException(
    requestOptions: options,
    type: DioExceptionType.cancel,
    error: StateError('Endpoint changed'),
  );

  /// 发起通用 API 请求并解包为 `ApiResponse<T>`。
  ///
  /// - 对登录、交互式认证及监听受信任设备凭证的请求强制关闭重定向（配合 Web 端 `_StrictRedirectAdapter`），
  ///   防止敏感凭据或 `Set-Cookie` 被重定向吞没或泄露；
  /// - 2xx 响应会先执行可选的 `validateSuccessEnvelope` 契约校验，再交由 `_processResponse` 解析；
  /// - 原生端在 2xx 响应中解析 `Set-Cookie` 提取合法的受信任设备凭证（若标记 `Secure` 则要求 HTTPS），并回调 `onTrustedDeviceProof`。
  Future<ApiResponse<T>> request<T>(
    String path, {
    String method = 'GET',
    Object? data,
    Map<String, dynamic>? query,
    Map<String, String>? headers,
    T Function(dynamic data)? decode,
    bool sendAuth = true,
    void Function(Object? envelope)? validateSuccessEnvelope,
    void Function(String proof)? onTrustedDeviceProof,
    CancelToken? cancelToken,
  }) async {
    if (_inactive) {
      throw _endpointChanged(RequestOptions(path: path, method: method));
    }
    final interactiveAuth = ApiPaths.isInteractiveAuthPath(path);
    final options = Options(
      method: method,
      headers: headers,
      // 交互式认证流程显式绑定发起时刻的会话版本，即使不携带 Bearer 也能在会话切换时被拦截取消。
      extra: interactiveAuth ? {_authRevision: tokenStore.revision} : null,
      // 登录、交互式认证或需捕获受信任设备 Cookie 时禁用自动重定向，保证首跳响应与响应头可见且安全。
      followRedirects:
          path == ApiPaths.authTokens ||
              interactiveAuth ||
              onTrustedDeviceProof != null
          ? false
          : null,
    );
    final response = await _dio.request<dynamic>(
      path,
      data: data,
      queryParameters: _sanitizeQuery(query),
      options: options,
      cancelToken: cancelToken,
    );
    if (_inactive) throw _endpointChanged(response.requestOptions);
    final status = response.statusCode ?? 0;
    if (status >= 200 && status < 300) {
      validateSuccessEnvelope?.call(response.data);
    }
    final result = await _processResponse<T>(
      path: path,
      method: method,
      data: data,
      query: query,
      headers: headers,
      response: response,
      decode: decode,
      sendAuth: sendAuth,
    );
    // Web 端浏览器会自行保管 HttpOnly Cookie 且 JS 无法读取 Set-Cookie，仅在原生端手动提取受信任设备凭证。
    if (!_inactive &&
        !kIsWeb &&
        onTrustedDeviceProof != null &&
        status >= 200 &&
        status < 300) {
      for (final header in _setCookieHeaderValues(response)) {
        final proof = _cookieValue(header, trustedDeviceCookie);
        final secure = header
            .split(';')
            .skip(1)
            .any((part) => part.trim().toLowerCase() == 'secure');
        if (proof != null &&
            isTrustedDeviceProof(proof) &&
            (!secure || response.requestOptions.uri.scheme == 'https')) {
          onTrustedDeviceProof(proof);
          break;
        }
      }
    }
    return result;
  }

  /// 发起请求并直接解包返回 `ApiResponse.data` 业务载荷。
  Future<T> requestData<T>(
    String path, {
    String method = 'GET',
    Object? data,
    Map<String, dynamic>? query,
    Map<String, String>? headers,
    T Function(dynamic data)? decode,
    bool sendAuth = true,
    void Function(Object? envelope)? validateSuccessEnvelope,
    CancelToken? cancelToken,
  }) async {
    final res = await request<T>(
      path,
      method: method,
      data: data,
      query: query,
      headers: headers,
      decode: decode,
      sendAuth: sendAuth,
      validateSuccessEnvelope: validateSuccessEnvelope,
      cancelToken: cancelToken,
    );
    return res.data;
  }

  /// 发起分页列表请求，兼容列表直接置于 `data` 或嵌套于 `data.items` / `data.meta` 的后端返回形态。
  Future<PagedResult<T>> requestPaged<T>(
    String path, {
    String method = 'GET',
    Object? data,
    Map<String, dynamic>? query,
    Map<String, String>? headers,
    required T Function(dynamic item) decodeItem,
    bool sendAuth = true,
    CancelToken? cancelToken,
  }) async {
    final res = await request<dynamic>(
      path,
      method: method,
      data: data,
      query: query,
      headers: headers,
      sendAuth: sendAuth,
      cancelToken: cancelToken,
    );
    return PagedResult<T>(
      items: _decodePagedItems(res.data, decodeItem),
      meta: res.meta ?? _decodePagedMeta(res.data),
    );
  }

  /// 发起列表请求并仅提取条目列表（丢弃分页元信息）。
  Future<List<T>> requestList<T>(
    String path, {
    String method = 'GET',
    Object? data,
    Map<String, dynamic>? query,
    Map<String, String>? headers,
    required T Function(dynamic item) decodeItem,
    bool sendAuth = true,
  }) async {
    final page = await requestPaged<T>(
      path,
      method: method,
      data: data,
      query: query,
      headers: headers,
      decodeItem: decodeItem,
      sendAuth: sendAuth,
    );
    return page.items;
  }

  /// 从分页响应载荷中提取列表元素：支持顶层 `List` 或 `{ items: [...] }` 包装格式。
  List<T> _decodePagedItems<T>(
    dynamic raw,
    T Function(dynamic item) decodeItem,
  ) {
    if (raw is List) {
      return raw.map(decodeItem).toList();
    }
    if (raw is Map) {
      final items = raw['items'];
      if (items is List) {
        return items.map(decodeItem).toList();
      }
    }
    return <T>[];
  }

  /// 当信封顶层无 `meta` 时，回退从 `data.meta` 中提取分页元数据。
  ApiMeta? _decodePagedMeta(dynamic raw) {
    if (raw is Map) {
      final meta = raw['meta'];
      if (meta is Map<String, dynamic>) {
        return ApiMeta.fromJson(meta);
      }
      if (meta is Map) {
        return ApiMeta.fromJson(Map<String, dynamic>.from(meta));
      }
    }
    return null;
  }

  /// 清理查询参数：过滤 `null` 值并将布尔值转为 `'true'` / `'false'` 字符串以匹配后端解析约定。
  Map<String, dynamic>? _sanitizeQuery(Map<String, dynamic>? query) {
    if (query == null) return null;
    final result = <String, dynamic>{};
    query.forEach((key, value) {
      if (value == null) return;
      if (value is bool) {
        result[key] = value ? 'true' : 'false';
      } else {
        result[key] = value;
      }
    });
    return result.isEmpty ? null : result;
  }

  /// 统一裁决 HTTP 状态码与 v2 响应信封：
  /// - 429 响应额外解析单个纯数字 `Retry-After` 秒数供限流冷却提示；
  /// - 对 v2 信封要求同时满足 HTTP 2xx 且业务 `code < 30000` 才视为成功，并在返回前合并认证 Cookie；
  /// - 非信封响应（如健康检查或原始二进制/文本）按 HTTP 2xx 判定成败。
  Future<ApiResponse<T>> _processResponse<T>({
    required String path,
    required String method,
    required Object? data,
    required Map<String, dynamic>? query,
    required Map<String, String>? headers,
    required Response<dynamic> response,
    required T Function(dynamic data)? decode,
    required bool sendAuth,
  }) async {
    final status = response.statusCode ?? 0;
    final body = response.data;
    // 仅对 429 限流响应解析单一整数秒形式的 Retry-After 头，忽略多值或 HTTP-date 格式。
    final retryAfterValues = status == 429
        ? response.headers['retry-after']
        : null;
    final retryAfter = retryAfterValues?.length == 1
        ? retryAfterValues!.single
        : null;
    final retryAfterSeconds =
        retryAfter != null && RegExp(r'^\d+$').hasMatch(retryAfter)
        ? int.tryParse(retryAfter)
        : null;

    // 401 自动刷新逻辑：通过 interceptor 实现，这里只处理统一响应
    if (body is Map<String, dynamic>) {
      final envelope = _v2Envelope(body);
      if (!_isV2Envelope(envelope)) {
        if (status >= 200 && status < 300) {
          return ApiResponse<T>(
            code: status,
            message: 'OK',
            data: decode == null ? body as T : decode(body),
          );
        }
        throw ApiException(
          code: status,
          statusCode: status,
          retryAfterSeconds: retryAfterSeconds,
          message: 'HTTP $status',
          data: body,
        );
      }
      final code = (envelope['code'] is num)
          ? (envelope['code'] as num).toInt()
          : status;
      final message = (envelope['message'] is String)
          ? envelope['message'] as String
          : 'request failed';
      final raw = envelope['data'];
      final metaJson = envelope['meta'];
      final meta = metaJson is Map<String, dynamic>
          ? ApiMeta.fromJson(metaJson)
          : null;
      if (status >= 200 && status < 300 && code < 30000) {
        final effectiveRaw = _mergeAuthCookiesIntoData(
          path: path,
          data: raw,
          response: response,
        );
        return ApiResponse<T>(
          code: code,
          message: message,
          data: decode == null ? effectiveRaw as T : decode(effectiveRaw),
          meta: meta,
        );
      }
      throw ApiException(
        code: code,
        statusCode: status,
        retryAfterSeconds: retryAfterSeconds,
        message: message,
        data: raw,
      );
    }

    if (status >= 200 && status < 300) {
      final decoded = decode == null ? body as T : decode(body);
      return ApiResponse<T>(code: status, message: 'OK', data: decoded);
    }

    throw ApiException(
      code: status,
      statusCode: status,
      retryAfterSeconds: retryAfterSeconds,
      message: 'HTTP $status',
      data: body,
    );
  }

  /// 识别并展开可能被外层代理再包裹了一层 `data` 的 v2 响应信封。
  Map<String, dynamic> _v2Envelope(Map<String, dynamic> body) {
    if (body['code'] is num || body.containsKey('meta')) return body;
    final nested = body['data'];
    if (nested is Map<String, dynamic> &&
        (nested['code'] is num || nested.containsKey('meta'))) {
      return nested;
    }
    return body;
  }

  /// 判断字典是否符合后端 v2 响应信封结构（含数值 `code`、`meta`，或同时含 `data` 与字符串 `message`）。
  bool _isV2Envelope(Map<String, dynamic> body) {
    if (body['code'] is num || body.containsKey('meta')) return true;
    return body.containsKey('data') && body['message'] is String;
  }

  /// 构建核心请求/响应/错误拦截器：
  /// 1. `onRequest`：注入请求追踪与设备标识头、按路径策略附加 Bearer 令牌，并校验端点及会话版本未过期；
  /// 2. `onResponse`：拦截非 401 的跨会话过期响应，并对符合条件的 401 触发单飞刷新与原请求重放；
  /// 3. `onError`：对异常通道抛出的 401 执行与 `onResponse` 一致的刷新恢复逻辑。
  Interceptor _buildInterceptor() {
    return InterceptorsWrapper(
      onRequest: (options, handler) async {
        if (_inactive) {
          handler.reject(_endpointChanged(options));
          return;
        }
        final sendBearer =
            !ApiPaths.isAuthEntryPath(options.path) ||
            ApiPaths.isRefreshPath(options.path);
        if (sendBearer) {
          options.extra.putIfAbsent(_authRevision, () => tokenStore.revision);
        }
        // 标准头
        options.headers['x-request-id'] = _uuid.v4();
        options.headers['x-client-platform'] = _platformTag();
        try {
          options.headers['x-device-fingerprint'] = await tokenStore
              .deviceFingerprint();
        } catch (_) {}
        options.headers['x-device-info'] = _deviceInfo();

        // refresh path 也需要 access token；登录入口不需要

        if (sendBearer) {
          final pair = await tokenStore.read();
          if (pair != null && pair.accessToken.isNotEmpty) {
            options.headers['Authorization'] = 'Bearer ${pair.accessToken}';
          }
        }
        if (!options.headers.keys.any((key) => key.toLowerCase() == 'accept')) {
          options.headers['Accept'] = 'application/json';
        }
        // 异步读取设备指纹/令牌期间可能发生了端点或会话切换，放行前再次复核防止脏请求发出。
        if (_inactive) {
          handler.reject(_endpointChanged(options));
          return;
        }
        final revision = options.extra[_authRevision];
        if (revision is int && revision != tokenStore.revision) {
          handler.reject(
            DioException(
              requestOptions: options,
              type: DioExceptionType.cancel,
              error: StateError('Session changed'),
            ),
          );
          return;
        }
        handler.next(options);
      },
      onResponse: (response, handler) async {
        if (_inactive) {
          handler.reject(_endpointChanged(response.requestOptions));
          return;
        }
        // 请求在途期间若发生登录/登出导致会话版本变化，则直接丢弃非 401 响应，避免旧账号数据回写到新界面。
        final revision = response.requestOptions.extra[_authRevision];
        if (response.statusCode != 401 &&
            revision is int &&
            revision != tokenStore.revision) {
          handler.reject(
            DioException(
              requestOptions: response.requestOptions,
              type: DioExceptionType.cancel,
              error: StateError('Session changed'),
            ),
          );
          return;
        }
        final path = response.requestOptions.path;
        final status = response.statusCode ?? 0;
        final isAuthEntry = ApiPaths.isAuthEntryPath(path);
        final isRefresh = ApiPaths.isRefreshPath(path);

        // 仅对普通业务接口的 401 自动刷新；排除登录入口、刷新接口本身及敏感凭证校验接口。
        if (status == 401 &&
            !isAuthEntry &&
            !isRefresh &&
            !ApiPaths.isCredentialMutationPath(
              path,
              method: response.requestOptions.method,
            )) {
          try {
            final retry = await _recoverUnauthorized(response.requestOptions);
            if (_inactive) {
              handler.reject(_endpointChanged(response.requestOptions));
              return;
            }
            if (retry != null) {
              handler.resolve(retry);
              return;
            }
          } on DioException catch (error) {
            handler.reject(error);
            return;
          }
        }
        handler.next(response);
      },
      onError: (DioException err, handler) async {
        if (_inactive) {
          handler.next(_endpointChanged(err.requestOptions));
          return;
        }
        final path = err.requestOptions.path;
        final status = err.response?.statusCode ?? 0;
        final isAuthEntry = ApiPaths.isAuthEntryPath(path);
        final isRefresh = ApiPaths.isRefreshPath(path);

        if (status == 401 &&
            !isAuthEntry &&
            !isRefresh &&
            !ApiPaths.isCredentialMutationPath(
              path,
              method: err.requestOptions.method,
            )) {
          try {
            final retry = await _recoverUnauthorized(err.requestOptions);
            if (_inactive) {
              handler.next(_endpointChanged(err.requestOptions));
              return;
            }
            if (retry != null) {
              handler.resolve(retry);
              return;
            }
          } on DioException catch (error) {
            handler.next(error);
            return;
          }
        }
        handler.next(err);
      },
    );
  }

  /// 按会话版本号条件清理失效会话；仅当本客户端确实完成了版本递增清理时才触发 `onLogout` 回调。
  Future<void> _clearCurrent(int revision) async {
    if (_inactive) return;
    try {
      final cleared = await tokenStore.clearIfCurrent(revision);
      // 校验 revision == revision + 1，防止清理后瞬间又有新登录写入时误触发登出导航。
      if (cleared && tokenStore.revision == revision + 1) {
        await onLogout?.call();
      }
    } catch (_) {
      // Return the original authentication failure even if local cleanup fails.
    }
  }

  /// 执行 401 恢复流程：尝试刷新令牌并在同一会话版本内重放原请求一次。
  ///
  /// 若已重放过一次仍返回 401 或刷新失败，则清理当前会话并返回 `null`（将原始 401 交给上层处理）；
  /// 若请求体是已消费的 `FormData`，仅完成令牌刷新而不重放，避免读取已关闭的文件流报错。
  Future<Response<dynamic>?> _recoverUnauthorized(
    RequestOptions options,
  ) async {
    final revision = options.extra[_authRevision];
    if (_inactive || revision is! int || revision != tokenStore.revision) {
      return null;
    }
    if (options.extra[_authRetried] == true) {
      await _clearCurrent(revision);
      return null;
    }
    try {
      await _refreshToken(revision);
    } catch (_) {
      await _clearCurrent(revision);
      return null;
    }
    if (_inactive || revision != tokenStore.revision) return null;
    final body = options.data;
    // Refresh the session, but leave the caller to submit a fresh upload.
    if (body is FormData && body.isFinalized) return null;
    // 移除旧 Authorization 头，令 _dio.fetch 重新经过 onRequest 注入刚刷新的 Bearer 令牌。
    options.extra[_authRetried] = true;
    options.headers.remove('Authorization');
    return _dio.fetch<dynamic>(options);
  }

  /// 针对指定会话版本执行单飞（single-flight）令牌刷新：并发调用共享同一个 `Future`。
  Future<void> _refreshToken(int revision) {
    final existing = _refreshFuture;
    if (existing != null && _refreshRevision == revision) return existing;
    late final Future<void> refresh;
    refresh = _performRefreshToken(revision).whenComplete(() {
      if (identical(_refreshFuture, refresh)) {
        _refreshFuture = null;
      }
    });
    _refreshFuture = refresh;
    _refreshRevision = revision;
    return refresh;
  }

  /// 调用 `PATCH /api/v2/auth/tokens/current` 换取新令牌对并安全写回 `TokenStore`。
  ///
  /// 同时在 JSON Body 与 `Cookie` 头中携带 `refresh_token` 以兼容移动端与 Cookie 鉴权策略；
  /// 落盘前校验响应 `sessionId` 一致性及响应体与 `Set-Cookie` 令牌的一致性，防止串号或中间响应异常。
  Future<void> _performRefreshToken(int revision) async {
    final pair = await tokenStore.read();
    if (_inactive || pair == null || revision != tokenStore.revision) {
      throw ApiException(
        code: 40101,
        message: 'No refresh token',
        statusCode: 401,
      );
    }
    final response = await _dio.patch<dynamic>(
      ApiPaths.authTokensCurrent,
      data: {'refresh_token': pair.refreshToken},
      options: Options(
        extra: {_authRevision: revision},
        headers: {'Cookie': 'refresh_token=${pair.refreshToken}'},
      ),
    );
    if (_inactive) throw _endpointChanged(response.requestOptions);
    final body = response.data;
    if (body is Map<String, dynamic> && body['code'] == 200) {
      final data = body['data'] as Map<String, dynamic>?;
      if (data != null) {
        final cookies = _authCookiesFromResponse(response);
        final updated = TokenPair.fromJson(data);
        // 严禁刷新响应更改 sessionId，且若响应同时附带认证 Cookie，则必须与 JSON 中的令牌完全一致。
        if (updated.sessionId != pair.sessionId ||
            (cookies.accessToken != null &&
                cookies.accessToken != updated.accessToken) ||
            (cookies.refreshToken != null &&
                cookies.refreshToken != updated.refreshToken)) {
          throw const FormatException('Invalid refresh session or cookies');
        }
        if (!await tokenStore.writeIfCurrent(updated, revision)) {
          throw StateError('Session changed');
        }
      } else {
        throw StateError('Invalid refresh response');
      }
    } else {
      throw ApiException(
        code: 40101,
        message: 'Refresh failed',
        statusCode: 401,
        data: body,
      );
    }
  }

  /// 生成上报给后端的 `x-client-platform` 平台标识标签。
  String _platformTag() {
    if (kIsWeb) return 'flutter-web';
    try {
      if (Platform.isAndroid) return 'flutter-android';
      if (Platform.isIOS) return 'flutter-ios';
      if (Platform.isWindows) return 'flutter-windows';
      if (Platform.isMacOS) return 'flutter-macos';
      if (Platform.isLinux) return 'flutter-linux';
    } catch (_) {}
    return 'flutter';
  }

  /// 生成上报给后端的 `x-device-info` 系统/运行环境摘要，用于会话管理列表展示。
  String _deviceInfo() {
    if (kIsWeb) return 'flutter-web/${defaultTargetPlatform.name}';
    try {
      return '${Platform.operatingSystem}/${Platform.operatingSystemVersion}';
    } catch (_) {
      return 'flutter-unknown';
    }
  }

  /// 将登录或刷新响应 `Set-Cookie` 中的认证令牌合并到响应 JSON 字典中，屏蔽 Cookie 与 Body 两种下发方式的差异。
  dynamic _mergeAuthCookiesIntoData({
    required String path,
    required dynamic data,
    required Response<dynamic> response,
  }) {
    if (data is! Map) return data;
    final cookies = _authCookiesFromResponse(response);
    if (cookies.isEmpty) return data;

    final normalized = Map<String, dynamic>.from(data);
    if (ApiPaths.isRefreshPath(path)) {
      _putCookieTokens(normalized, cookies);
      return normalized;
    }

    if (!ApiPaths.isAuthEntryPath(path)) return data;
    // GitHub OAuth 登录完成接口将登录结果嵌套在 `login` 子对象中，常规登录则在顶层 `tokens` 下。
    if (ApiPaths.isGitHubLoginCompletion(path)) {
      final login = normalized['login'];
      if (login is Map) {
        final loginData = Map<String, dynamic>.from(login);
        _mergeLoginCookies(loginData, cookies);
        normalized['login'] = loginData;
      }
    } else {
      _mergeLoginCookies(normalized, cookies);
    }
    return normalized;
  }

  /// 将 Cookie 令牌写入登录响应对象中的 `tokens` 子字典（若存在）。
  void _mergeLoginCookies(Map<String, dynamic> login, _AuthCookies cookies) {
    final tokens = login['tokens'];
    if (tokens is Map) {
      final tokenMap = Map<String, dynamic>.from(tokens);
      _putCookieTokens(tokenMap, cookies);
      login['tokens'] = tokenMap;
    }
  }

  /// 用非空的 Cookie 令牌字段覆盖/补全目标映射中的 `access_token` 与 `refresh_token`。
  void _putCookieTokens(Map<String, dynamic> target, _AuthCookies cookies) {
    final accessToken = cookies.accessToken;
    final refreshToken = cookies.refreshToken;
    if (accessToken != null && accessToken.isNotEmpty) {
      target['access_token'] = accessToken;
    }
    if (refreshToken != null && refreshToken.isNotEmpty) {
      target['refresh_token'] = refreshToken;
    }
  }

  /// 从响应的所有 `Set-Cookie` 头中提取首个匹配的 `access_token` 与 `refresh_token`。
  _AuthCookies _authCookiesFromResponse(Response<dynamic> response) {
    String? accessToken;
    String? refreshToken;
    for (final header in _setCookieHeaderValues(response)) {
      accessToken ??= _cookieValue(header, 'access_token');
      refreshToken ??= _cookieValue(header, 'refresh_token');
    }
    return _AuthCookies(accessToken: accessToken, refreshToken: refreshToken);
  }

  /// 大小写无关地获取响应头中的 `Set-Cookie` 列表。
  List<String> _setCookieHeaderValues(Response<dynamic> response) {
    final direct = response.headers['set-cookie'];
    if (direct != null && direct.isNotEmpty) return direct;
    for (final entry in response.headers.map.entries) {
      if (entry.key.toLowerCase() == 'set-cookie') {
        return entry.value;
      }
    }
    return const [];
  }

  /// 解析单条 `Set-Cookie` 头首段 `name=value`，匹配指定 `name` 时返回其值，否则返回 `null`。
  String? _cookieValue(String setCookieHeader, String name) {
    final pair = setCookieHeader.split(';').first.trim();
    final equals = pair.indexOf('=');
    if (equals <= 0) return null;
    if (pair.substring(0, equals).trim() != name) return null;
    return pair.substring(equals + 1).trim();
  }
}

/// 从响应 `Set-Cookie` 中解析出的认证令牌临时载体。
class _AuthCookies {
  const _AuthCookies({this.accessToken, this.refreshToken});

  final String? accessToken;
  final String? refreshToken;

  /// 是否未从响应头中提取到任何有效令牌。
  bool get isEmpty =>
      (accessToken == null || accessToken!.isEmpty) &&
      (refreshToken == null || refreshToken!.isEmpty);
}
