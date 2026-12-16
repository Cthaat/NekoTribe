// 交互级登录前置守卫工具：用于在游客点击需鉴权的社交互动（点赞、回复、收藏等）时，
// 给出统一提示并压入登录路由，而不强行阻断公开页面的浏览体验。

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../i18n/app_localizations.dart';
import '../providers/providers.dart';

/// 校验当前用户是否已登录；已登录时返回 `true`，未登录时弹出提示并跳转 `/auth/login` 后返回 `false`。
///
/// 可传入自定义 `message` 覆盖默认的 `auth.sign_in_required` 文案；调用方应根据返回值决定是否中止后续动作。
bool requireAuthenticatedAction(
  BuildContext context,
  WidgetRef ref, {
  String? message,
}) {
  final session = ref.read(authSessionProvider);
  if (session.isAuthenticated) return true;
  // 游客触发写操作时通过 `SnackBar` 说明原因，并以 `push` 打开登录页以便登录后回到原上下文。
  final l10n = AppLocalizations.of(context);
  ScaffoldMessenger.of(context).showSnackBar(
    SnackBar(content: Text(message ?? l10n.t('auth.sign_in_required'))),
  );
  context.push('/auth/login');
  return false;
}
