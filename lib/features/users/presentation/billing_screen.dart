// 账单与资源入口适配页，承接 `/account/billing` 路由并委托 `AccountResourcesScreen`
// 以默认账号资源与数据导出视角进行展示。

import 'package:flutter/material.dart';

import 'account_resources_screen.dart';

/// 账单与账号存储资源页面包装组件。
class BillingScreen extends StatelessWidget {
  const BillingScreen({super.key});

  @override
  Widget build(BuildContext context) => const AccountResourcesScreen();
}
