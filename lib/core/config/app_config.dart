// 应用后端端点配置模型、Web 混合传输安全检测及配置加载/持久化入口。
// 启动阶段由 `main.dart` 通过 `AppConfigLoader` 加载并注入 Riverpod，
// 运行时供 `ApiClient`、实时连接服务与 `AssetUrlResolver` 统一消费，支持动态切换端点。

import 'dart:convert';

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:shared_preferences/shared_preferences.dart';

import '../constants/storage_keys.dart';
import 'app_config_asset.dart'
    if (dart.library.js_interop) 'app_config_asset_web.dart';

/// 在 HTTPS 浏览器页面中尝试配置明文远程端点（混合内容传输）时抛出的异常。
class BrowserEndpointTransportException implements Exception {
  const BrowserEndpointTransportException();
}

/// 当前浏览器页面地址；仅在 Web 平台返回 `Uri.base`，原生平台返回 `null`。
Uri? get currentBrowserPage => kIsWeb ? Uri.base : null;

/// 检查给定端点配置在 HTTPS 浏览器页面中是否会触发混合内容（明文 `http` / `ws` 访问非回环主机）。
///
/// 本地回环地址（`localhost`、`*.localhost`、`::1` 及 `127.0.0.0/8`）被视为浏览器安全上下文特例而放行。
bool hasMixedEndpointTransport(AppConfig config, Uri? browserPage) {
  if (browserPage?.scheme != 'https') return false;
  return [config.apiBaseUrl, config.wsBaseUrl, config.storageBaseUrl].any((
    address,
  ) {
    final endpoint = Uri.tryParse(address);
    if (endpoint == null ||
        (endpoint.scheme != 'http' && endpoint.scheme != 'ws')) {
      return false;
    }
    // 归一化主机名并去掉 FQDN 尾部点号，防止 `localhost.` 等形式误判。
    final host = endpoint.host.toLowerCase().replaceFirst(RegExp(r'\.$'), '');
    if (host == 'localhost' || host.endsWith('.localhost')) return false;
    if (host == '::1' || host == '0:0:0:0:0:0:0:1') return false;
    // 严格校验合法 IPv4 127.x.x.x 回环网段，其余主机均判定为不安全的混合传输。
    final ipv4 = host.split('.');
    return ipv4.length != 4 ||
        ipv4.first != '127' ||
        !ipv4.every((byte) {
          final value = int.tryParse(byte);
          return RegExp(r'^\d{1,3}$').hasMatch(byte) &&
              value != null &&
              value <= 255;
        });
  });
}

/// 一个端点预设（一组完整的 API / WS / Storage 基址）。
class EndpointPreset {
  const EndpointPreset({
    required this.id,
    required this.label,
    required this.apiBaseUrl,
    required this.wsBaseUrl,
    required this.storageBaseUrl,
    this.description,
  });

  final String id;
  final String label;
  final String? description;
  final String apiBaseUrl;
  final String wsBaseUrl;
  final String storageBaseUrl;

  /// 解析单个预设配置，复用 `AppConfig.fromJson` 自动补全缺省的 WS 与 Storage 基址。
  static EndpointPreset fromJson(Map<String, dynamic> json) {
    final endpoints = AppConfig.fromJson(json);
    return EndpointPreset(
      id: (json['id'] as String?) ?? '',
      label: (json['label'] as String?) ?? (json['id'] as String?) ?? '',
      description: json['description'] as String?,
      apiBaseUrl: endpoints.apiBaseUrl,
      wsBaseUrl: endpoints.wsBaseUrl,
      storageBaseUrl: endpoints.storageBaseUrl,
    );
  }
}

/// 从 `assets/config/app_config.json` 加载得到的不可变包，
/// 包含默认值（首次启动 fallback）和预置端点列表。
class AppConfigBundle {
  const AppConfigBundle({
    required this.defaults,
    required this.presets,
    this.groupPostShareBaseUrl = '',
  });

  final AppConfig defaults;
  final List<EndpointPreset> presets;

  /// 用于生成群组帖子外部分享链接的 Web 基址，空字符串表示降级使用当前浏览器入口。
  final String groupPostShareBaseUrl;

  /// 解析配置文件根对象，确保未声明 `presetId` 的默认配置使用空字符串而非 `null`（区分自定义配置）。
  static AppConfigBundle fromJson(Map<String, dynamic> json) {
    final defaultsJson = (json['defaults'] as Map<String, dynamic>?) ?? {};
    final defaults = AppConfig.fromJson(defaultsJson);
    final raw = (json['presets'] as List?) ?? const [];
    final presets = raw
        .whereType<Map<String, dynamic>>()
        .map(EndpointPreset.fromJson)
        .toList(growable: false);
    final shareBase = json['groupPostShareBaseUrl'];
    return AppConfigBundle(
      defaults: defaults.presetId == null
          ? defaults.copyWith(presetId: '')
          : defaults,
      presets: presets,
      groupPostShareBaseUrl: shareBase is String ? shareBase : '',
    );
  }
}

/// 运行时使用的端点配置。所有网络层组件（ApiClient / RealtimeService /
/// AssetUrlResolver）都依赖此对象，切换 baseurl 即可整体重建。
class AppConfig {
  const AppConfig({
    required this.apiBaseUrl,
    required this.wsBaseUrl,
    required this.storageBaseUrl,
    this.presetId,
  });

  /// 从纯源地址（不含子路径的 HTTP/HTTPS Origin）构造同源三端配置。
  factory AppConfig.fromOrigin(String address) {
    final origin = _parseBase(address, const {'http', 'https'});
    if (origin.path.isNotEmpty && origin.path != '/') {
      throw const FormatException('Expected an HTTP or HTTPS origin');
    }
    return _sharedBase(origin);
  }

  /// 从用户自定义基址构造配置；未单独指定的 WS 或 Storage 基址自动从 `apiBaseUrl` 派生。
  factory AppConfig.fromCustom({
    required String apiBaseUrl,
    String wsBaseUrl = '',
    String storageBaseUrl = '',
  }) {
    final api = _parseBase(apiBaseUrl, const {'http', 'https'});
    final shared = _sharedBase(api);
    return shared.copyWith(
      wsBaseUrl: wsBaseUrl.trim().isEmpty
          ? null
          : _baseWithoutTrailingSlashes(
              _parseBase(wsBaseUrl, const {'ws', 'wss'}),
            ),
      storageBaseUrl: storageBaseUrl.trim().isEmpty
          ? null
          : _baseWithoutTrailingSlashes(
              _parseBase(storageBaseUrl, const {'http', 'https'}),
            ),
    );
  }

  /// 校验端点基址：仅允许指定协议与合法端口，拒绝包含凭证（`@`）、查询参数、锚点或空白字符的输入。
  static Uri _parseBase(String address, Set<String> schemes) {
    final value = address.trim();
    final uri = Uri.tryParse(value);
    if (uri == null ||
        !schemes.contains(uri.scheme) ||
        uri.host.isEmpty ||
        uri.authority.contains('@') ||
        uri.hasQuery ||
        uri.hasFragment ||
        RegExp(r'\s').hasMatch(value) ||
        (uri.hasPort && (uri.port < 1 || uri.port > 65535))) {
      throw const FormatException('Invalid backend base URL');
    }
    return uri;
  }

  /// 去除基址末尾连续斜杠，保证下游拼接相对路径时不会出现双斜杠。
  static String _baseWithoutTrailingSlashes(Uri uri) =>
      uri.toString().replaceFirst(RegExp(r'/+$'), '');

  /// 根据 API 基址推导同源的 WS（`https` -> `wss` / `http` -> `ws`）与 Storage 基址。
  static AppConfig _sharedBase(Uri api) {
    final base = _baseWithoutTrailingSlashes(api);
    final websocketScheme = api.scheme == 'https' ? 'wss' : 'ws';
    return AppConfig(
      presetId: 'custom',
      apiBaseUrl: base,
      wsBaseUrl: _baseWithoutTrailingSlashes(
        api.replace(scheme: websocketScheme),
      ),
      storageBaseUrl: base,
    );
  }

  /// 当前选中的预设 id；若为 `null` 或 `custom` 表示用户输入的自定义端点。
  final String? presetId;
  final String apiBaseUrl;
  final String wsBaseUrl;
  final String storageBaseUrl;

  /// 是否处于用户自定义端点模式。
  bool get isCustom => presetId == null || presetId == 'custom';

  /// 返回修改部分字段后的新配置副本；`clearPresetId` 为 `true` 时显式清空 `presetId`。
  AppConfig copyWith({
    String? apiBaseUrl,
    String? wsBaseUrl,
    String? storageBaseUrl,
    String? presetId,
    bool clearPresetId = false,
  }) {
    return AppConfig(
      apiBaseUrl: apiBaseUrl ?? this.apiBaseUrl,
      wsBaseUrl: wsBaseUrl ?? this.wsBaseUrl,
      storageBaseUrl: storageBaseUrl ?? this.storageBaseUrl,
      presetId: clearPresetId ? null : (presetId ?? this.presetId),
    );
  }

  /// 序列化为持久化到 `SharedPreferences` 的 JSON 结构。
  Map<String, dynamic> toJson() => {
    'presetId': presetId,
    'apiBaseUrl': apiBaseUrl,
    'wsBaseUrl': wsBaseUrl,
    'storageBaseUrl': storageBaseUrl,
  };

  /// 从 JSON 还原配置；若仅提供了 `apiBaseUrl`，则自动补全缺失的 WS / Storage 基址。
  static AppConfig fromJson(Map<String, dynamic> json) {
    final config = AppConfig(
      apiBaseUrl: (json['apiBaseUrl'] as String?) ?? '',
      wsBaseUrl: (json['wsBaseUrl'] as String?) ?? '',
      storageBaseUrl: (json['storageBaseUrl'] as String?) ?? '',
      presetId: json['presetId'] as String?,
    );
    final missingRealtime = config.wsBaseUrl.trim().isEmpty;
    final missingStorage = config.storageBaseUrl.trim().isEmpty;
    if (config.apiBaseUrl.trim().isEmpty ||
        (!missingRealtime && !missingStorage)) {
      return config;
    }
    try {
      final shared = AppConfig.fromCustom(apiBaseUrl: config.apiBaseUrl);
      return config.copyWith(
        apiBaseUrl: shared.apiBaseUrl,
        wsBaseUrl: missingRealtime ? shared.wsBaseUrl : null,
        storageBaseUrl: missingStorage ? shared.storageBaseUrl : null,
      );
    } on FormatException {
      // Keep the configured values available for manual correction.
      // 配置文件中存在非法 URL 时不直接崩溃，原样保留以便用户在设置页手动修正。
      return config;
    }
  }
}

/// 启动加载 + 运行时持久化：
/// 1. 读取 `assets/config/app_config.json`
/// 2. 读取 SharedPreferences 中是否存在用户覆盖
/// 3. 合并得到当前 AppConfig
class AppConfigLoader {
  AppConfigLoader._();

  static const String assetPath = 'assets/config/app_config.json';

  /// 编译期 `--dart-define` 默认值；用户持久化设置仍拥有更高优先级。
  static const String _envApi = String.fromEnvironment(
    'API_BASE_URL',
    defaultValue: '',
  );
  static const String _envWs = String.fromEnvironment(
    'WS_BASE_URL',
    defaultValue: '',
  );
  static const String _envStorage = String.fromEnvironment(
    'STORAGE_BASE_URL',
    defaultValue: '',
  );

  /// 加载内置配置文件包；资产缺失、超时或 JSON 格式损坏时安全降级为空配置。
  static Future<AppConfigBundle> loadBundle() async {
    try {
      final raw = await loadAppConfigAsset(assetPath);
      final decoded = jsonDecode(raw);
      if (decoded is Map<String, dynamic>) {
        return AppConfigBundle.fromJson(decoded);
      }
    } catch (_) {
      // ignore — fall through to safe defaults
    }
    return const AppConfigBundle(
      defaults: AppConfig(apiBaseUrl: '', wsBaseUrl: '', storageBaseUrl: ''),
      presets: [],
    );
  }

  /// 计算应用启动时使用的初始 AppConfig（优先级：
  /// SharedPreferences override → --dart-define → bundle.defaults）。
  static Future<AppConfig> initialConfig(AppConfigBundle bundle) async {
    return await readOverride() ?? buildDefaults(bundle);
  }

  /// 合并编译期环境变量覆盖与 `bundle.defaults`，生成未设置用户覆盖时的默认端点配置。
  static AppConfig buildDefaults(AppConfigBundle bundle) {
    if (_envApi.isNotEmpty || _envWs.isNotEmpty || _envStorage.isNotEmpty) {
      AppConfig? derived;
      if (_envApi.isNotEmpty) {
        try {
          // 若仅指定了 API_BASE_URL，则尝试自动派生配套的 WS 与 Storage 基址。
          derived = AppConfig.fromCustom(apiBaseUrl: _envApi);
        } on FormatException {
          // Preserve independently configured bases for an invalid API override.
        }
      }
      return AppConfig(
        apiBaseUrl: _envApi.isNotEmpty
            ? (derived?.apiBaseUrl ?? _envApi)
            : bundle.defaults.apiBaseUrl,
        wsBaseUrl: _envWs.isNotEmpty
            ? _envWs
            : (derived?.wsBaseUrl ?? bundle.defaults.wsBaseUrl),
        storageBaseUrl: _envStorage.isNotEmpty
            ? _envStorage
            : (derived?.storageBaseUrl ?? bundle.defaults.storageBaseUrl),
        presetId: 'custom',
      );
    }
    return bundle.defaults;
  }

  /// 从 `SharedPreferences` 读取用户持久化的端点覆盖，并校验合法性；无效或不存在时返回 `null`。
  static Future<AppConfig?> readOverride() async {
    final prefs = await SharedPreferences.getInstance();
    // A failed setString or remove can still change the legacy in-memory cache.
    // 先从磁盘重新同步，避免前一次失败的持久化操作残留在内存缓存中导致读取失真。
    await prefs.reload();
    final raw = prefs.getString(StorageKeys.endpointOverride);
    if (raw == null || raw.isEmpty) return null;
    try {
      final decoded = jsonDecode(raw);
      if (decoded is Map<String, dynamic>) {
        final presetId = decoded['presetId'] as String?;
        return AppConfig.fromCustom(
          apiBaseUrl: (decoded['apiBaseUrl'] as String?) ?? '',
          wsBaseUrl: (decoded['wsBaseUrl'] as String?) ?? '',
          storageBaseUrl: (decoded['storageBaseUrl'] as String?) ?? '',
        ).copyWith(presetId: presetId, clearPresetId: presetId == null);
      }
    } catch (_) {}
    return null;
  }

  /// 将用户选择的端点覆盖写入 `SharedPreferences`，持久化失败时抛出 `StateError`。
  static Future<void> writeOverride(AppConfig config) async {
    final prefs = await SharedPreferences.getInstance();
    final saved = await prefs.setString(
      StorageKeys.endpointOverride,
      jsonEncode(config.toJson()),
    );
    if (!saved) throw StateError('Endpoint settings were not saved');
  }

  /// 清除用户持久化的端点覆盖以恢复默认配置，清除失败时抛出 `StateError`。
  static Future<void> clearOverride() async {
    final prefs = await SharedPreferences.getInstance();
    if (!await prefs.remove(StorageKeys.endpointOverride)) {
      throw StateError('Endpoint settings were not cleared');
    }
  }
}
