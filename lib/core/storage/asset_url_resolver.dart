// 静态资源与媒体文件 URL 解析器。
// 基于当前 `AppConfig.storageBaseUrl` 将缺省头像、历史上传路径和相对资源路径规范化为完整地址，
// 供头像/图片渲染组件以及 `endpoint_probe.dart` 媒体探活共用。

import '../config/app_config.dart';

/// 负责把服务端返回的媒体路径与当前存储基址拼接为可直接请求的 URL。
class AssetUrlResolver {
  AssetUrlResolver(this.config);

  final AppConfig config;

  /// 默认头像的规范相对路径，同时用作部署媒体端点的探活目标。
  static const String defaultAvatarPath = '/storage/default-avatar.png';

  /// 将原始资源 `url` 解析为最终地址。
  ///
  /// 处理规则：
  /// 1. 空值或默认头像旧别名统一回落到 `defaultAvatarPath`；
  /// 2. 已是 `http(s)://` 绝对地址或 `/api/` 接口代理路径则原样返回；
  /// 3. 兼容旧版 `/upload/`、`/uploads/` 前缀，统一归一化为 `/storage/` 后再拼接存储基址。
  String resolve(String? url) {
    if (url == null || url.trim().isEmpty) {
      return _join(config.storageBaseUrl, defaultAvatarPath);
    }
    final trimmed = url.trim();
    if (trimmed == '/default-avatar.png' || trimmed == 'default-avatar.png') {
      return _join(config.storageBaseUrl, defaultAvatarPath);
    }
    if (_absoluteHttp.hasMatch(trimmed) || trimmed.startsWith('/api/')) {
      return trimmed;
    }
    // 将遗留的 `/upload/` 或 `/uploads/` 前缀统一重写为当前存储前缀 `/storage/`。
    final path = trimmed.replaceFirst(_legacyStorage, '/storage/');
    return _join(config.storageBaseUrl, path);
  }

  static final _absoluteHttp = RegExp(r'^https?://', caseSensitive: false);
  static final _legacyStorage = RegExp(r'^/uploads?/+');

  /// 安全拼接基址与相对路径，规范化连接处的单个斜杠。
  String _join(String base, String path) {
    if (base.endsWith('/') && path.startsWith('/')) {
      return base.substring(0, base.length - 1) + path;
    }
    if (!base.endsWith('/') && !path.startsWith('/')) {
      return '$base/$path';
    }
    return '$base$path';
  }
}
