// AI 请求配额限流（HTTP 429）错误识别与本地化提示文案生成工具。
// 供审核建议弹窗和群组草稿等 AI 生成界面统一展示配额耗尽及建议重试秒数。

import '../../../core/network/api_exception.dart';
import '../../../shared/i18n/app_localizations.dart';

/// 从异常中提取 AI 配额限流的重试等待秒数。
///
/// 非 HTTP 429 的 `ApiException` 返回 `null`；
/// 若响应头 `retryAfterSeconds` 处于 `1..60` 合理区间则返回该秒数，否则返回 `0`（降级为不展示倒计时）。
int? aiQuotaRetry(Object error) {
  if (error is! ApiException || error.statusCode != 429) return null;
  final seconds = error.retryAfterSeconds;
  return seconds != null && seconds >= 1 && seconds <= 60 ? seconds : 0;
}

/// 根据等待秒数格式化本地化的 AI 配额限流提示文案。
///
/// 当 `seconds == 0` 时使用无倒计时的通用限流提示，否则渲染带 `{seconds}` 占位符的重试文案。
String aiQuotaNotice(AppLocalizations l10n, int seconds) => l10n
    .t(seconds == 0 ? 'ai.groupDraft.quota' : 'ai.groupDraft.quotaRetry')
    .replaceAll('{seconds}', '$seconds');
