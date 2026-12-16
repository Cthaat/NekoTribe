// 本地持久化存储键名常量表。
// 统一管理 `FlutterSecureStorage`（认证凭据与设备指纹）及 `SharedPreferences`（界面偏好、草稿与端点覆盖）的键名，
// 所有键均使用 `nekotribe.` 命名空间前缀以避免与第三方插件冲突。

/// 应用内全部本地存储键名的静态常量集合。
class StorageKeys {
  StorageKeys._();

  // Secure storage (auth)
  /// 访问令牌键名，存入系统安全存储。
  static const String accessToken = 'nekotribe.access_token';
  /// 刷新令牌键名，存入系统安全存储。
  static const String refreshToken = 'nekotribe.refresh_token';
  /// 会话 ID 键名，在 `TokenStore` 中同时充当令牌对完整落盘的提交标记。
  static const String sessionId = 'nekotribe.session_id';
  /// 访问令牌过期时间（ISO8601 字符串）。
  static const String accessTokenExpiresAt =
      'nekotribe.access_token_expires_at';
  /// 刷新令牌过期时间（ISO8601 字符串）。
  static const String refreshTokenExpiresAt =
      'nekotribe.refresh_token_expires_at';
  /// 当前登录用户序列化缓存键名。
  static const String currentUser = 'nekotribe.current_user';
  /// 设备唯一指纹键名（`fp_<uuid>`）。
  static const String deviceFingerprint = 'nekotribe.device_fingerprint';

  // Shared preferences (UI)
  /// 主题模式（light / dark / system）。
  static const String themeMode = 'nekotribe.theme_mode';
  /// 动态主题种子色值。
  static const String themeSeedColor = 'nekotribe.theme_seed_color';
  /// 全局字体缩放档位。
  static const String fontSize = 'nekotribe.font_size';
  /// 紧凑布局开关。
  static const String compactMode = 'nekotribe.compact_mode';
  /// Liquid Glass 玻璃质感强度配置。
  static const String liquidGlassIntensity = 'nekotribe.liquid_glass_intensity';
  /// 用户选择的界面语言代码。
  static const String locale = 'nekotribe.locale';
  /// 本地发帖编辑器草稿内容。
  static const String draftPost = 'nekotribe.draft_post';

  // Shared preferences (network endpoint override)
  /// 用户手动配置或选择的后端端点 JSON 覆盖。
  static const String endpointOverride = 'nekotribe.endpoint_override';
}
