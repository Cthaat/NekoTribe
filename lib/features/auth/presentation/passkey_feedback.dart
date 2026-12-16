// Passkey 认证与注册错误映射工具，将原生 `passkeys` 插件异常与后端 503 状态转为本地化提示。
// 供登录页及账号安全设置页共用；用户主动取消系统认证器弹窗时返回 null，以便界面静默忽略而不展示错误条。

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:passkeys/exceptions.dart';

import '../../../core/network/api_exception.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/widgets/status_views.dart';

/// 将 Passkey 操作抛出的异常转换为本地化错误文案；若为用户主动取消认证则返回 null。
String? passkeyError(BuildContext context, Object error) {
  final l10n = AppLocalizations.of(context);
  // 用户主动关闭生物识别/安全密钥对话框属于正常中断，不视为需要报错的故障
  if (error is PasskeyAuthCancelledException) return null;
  if (error is ApiException && error.statusCode == 503) {
    return l10n.t('passkeys.server_unavailable');
  }
  // 域名关联失败（含 Windows 端 RP ID 校验未通过或 Apple/Android 关联文件配置不匹配）
  if (error is DomainNotAssociatedException) {
    return l10n.t('passkeys.domain_unavailable');
  }
  // 平台或设备缺少 FIDO2/WebAuthn 硬件及插件实现
  if (error is DeviceNotSupportedException ||
      error is PasskeyUnsupportedException ||
      error is MissingPluginException ||
      error is UnsupportedError ||
      error is UnimplementedError) {
    return l10n.t('passkeys.device_unavailable');
  }
  if (error is NoCredentialsAvailableException) {
    return l10n.t('passkeys.no_available_credentials');
  }
  return ErrorView.describe(context, error);
}
