// Web 平台的通话运行环境能力探测实现。
// 由 `call_media.dart` 在支持 `dart.library.js_interop` 时条件导入，用于在打开 WebRTC 媒体前
// 校验页面安全上下文及浏览器必备媒体 API 的可用性。

import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:web/web.dart' as web;

/// 当前浏览器页面是否处于安全上下文（HTTPS 或 localhost），`getUserMedia` 依赖此前提。
bool get callSecureContext => web.window.isSecureContext;

/// 当前浏览器是否同时暴露 `RTCPeerConnection` 与 `navigator.mediaDevices` 接口。
bool get callBrowserSupported =>
    web.window.getProperty<JSObject?>('RTCPeerConnection'.toJS) != null &&
    web.window.navigator.getProperty<JSObject?>('mediaDevices'.toJS) != null;
