// 非 Web 平台的通话运行环境探测默认实现。
// 由 `call_media.dart` 通过条件导入在原生端选用；原生端不受浏览器 HTTPS 安全上下文或
// WebRTC DOM API 限制，因此默认均视为满足通话前提条件。

/// 原生端默认处于安全上下文，恒返回 true。
bool get callSecureContext => true;

/// 原生端不依赖浏览器 WebRTC 接口检测，恒返回 true（具体平台支持由上层进一步判定）。
bool get callBrowserSupported => true;
