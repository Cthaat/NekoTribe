// Web 平台的应用配置资产加载实现。
// 由 `app_config.dart` 在 `dart.library.js_interop` 可用时条件导入，通过 Fetch API
// 以同源、禁重定向和 `no-cache` 策略加载运行时部署的 `app_config.json`，并施加 5 秒超时保护。

import 'dart:js_interop';

import 'package:web/web.dart' as web;

/// 从当前文档基址同源拉取 Flutter Web 部署的配置文件文本。
///
/// 相比 `rootBundle`，此处显式使用 `cache: 'no-cache'` 以便运维替换服务端配置文件后生效，
/// 并通过 `mode: 'same-origin'` 与 `redirect: 'error'` 防止配置被重定向到不可信来源。
Future<String> loadAppConfigAsset(String assetPath) async {
  // 基于 <base href> 解析资产路径，兼容部署在子路径下的 Flutter Web 站点。
  final base = Uri.parse(web.document.baseURI);
  final uri = base.resolve('assets/$assetPath');
  final abort = web.AbortController();
  Future<String> load() async {
    final response = await web.window
        .fetch(
          uri.toString().toJS,
          web.RequestInit(
            credentials: 'same-origin',
            mode: 'same-origin',
            redirect: 'error',
            cache: 'no-cache',
            signal: abort.signal,
          ),
        )
        .toDart;
    if (!response.ok) {
      throw const FormatException('Flutter Web configuration is unavailable');
    }
    return (await response.text().toDart).toDart;
  }

  try {
    // 限制最长等待 5 秒，避免配置请求挂起阻塞应用首屏启动。
    return await load().timeout(const Duration(seconds: 5));
  } finally {
    // 无论成功、失败或超时均主动中止底层连接，释放浏览器请求槽位。
    abort.abort();
  }
}
