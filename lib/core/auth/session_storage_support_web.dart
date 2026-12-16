// Web 平台的会话安全存储可用性检测实现。
// 由 `token_store.dart` 在 `dart.library.js_interop` 可用时条件导入，用于在写入会话前校验 Web Crypto 加密前置条件。

import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:web/web.dart' as web;

/// 检查浏览器当前上下文是否支持 `flutter_secure_storage` 的 Web 加密存储。
///
/// 仅在安全上下文（HTTPS 或 localhost）且 `window.crypto.subtle` 可用时返回 `true`，
/// 避免在非安全 HTTP 页面下发生静默失败或明文降级。
bool get sessionStorageSupported {
  // 非安全上下文中浏览器会禁用 SubtleCrypto，直接判定不支持。
  if (!web.window.isSecureContext) return false;
  // 进一步检测 Web Crypto Subtle 接口是否存在，兼容受限浏览器或嵌入式 WebView。
  final crypto = web.window.getProperty<JSObject?>('crypto'.toJS);
  return crypto?.getProperty<JSObject?>('subtle'.toJS) != null;
}
