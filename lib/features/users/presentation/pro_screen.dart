// Pro / AI 配额入口适配页，承接 `/account/pro` 路由并委托 `AccountResourcesScreen`
// 以 `quotaFirst: true` 模式突出展示 AI 配额与账号资源信息。

import 'package:flutter/material.dart';

import 'account_resources_screen.dart';

/// AI 配额与 Pro 资源页面包装组件。
class ProScreen extends StatelessWidget {
  const ProScreen({super.key});

  @override
  Widget build(BuildContext context) =>
      const AccountResourcesScreen(quotaFirst: true);
}
