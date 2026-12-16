// 非 Web 平台的应用配置资产加载实现。
// 由 `app_config.dart` 条件导入；Web 平台会替换为 `app_config_asset_web.dart` 以绕过强缓存并校验同源加载。

import 'package:flutter/services.dart' show rootBundle;

/// 从原生应用内置的 Flutter 资产包中读取指定路径的配置文件文本。
Future<String> loadAppConfigAsset(String assetPath) =>
    rootBundle.loadString(assetPath);
