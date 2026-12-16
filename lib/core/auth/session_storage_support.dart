// 非 Web 平台的会话安全存储可用性检测实现。
// 由 `token_store.dart` 条件导入；Web 平台会替换为 `session_storage_support_web.dart`。

/// 当前运行环境是否支持安全持久化会话令牌。
///
/// 移动端与桌面端直接依赖系统安全存储（Keychain / Keystore / libsecret 等），始终可用。
bool get sessionStorageSupported => true;
