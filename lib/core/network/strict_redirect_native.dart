// 原生平台 API 专用 `Dio` 实例工厂。
// 与 `strict_redirect_web.dart` 通过条件导入对称暴露 `createApiDio`；
// 原生端底层 `HttpClient` 原生支持禁止重定向，直接使用默认 `Dio` 即可。

import 'package:dio/dio.dart';

/// 创建原生平台 API 请求使用的 `Dio` 实例。
Dio createApiDio() => Dio();
