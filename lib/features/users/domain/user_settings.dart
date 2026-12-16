// 用户隐私、通知及 AI 情感分析设置模型与严格响应校验器（领域层）。
// 供 `UsersApi.getSettings` / `updateSettings` 调用，强制所有布尔开关、可见性字符串、
// `user_id`（JS 安全正整数）与 `ai_sentiment_top_k`（1..10）满足精确类型契约，杜绝静默默认值掩盖协议错误。

import '../../../core/utils/auth_input.dart';

// 统一抛出格式异常，防止残缺或类型漂移的设置响应覆盖端侧隐私开关状态。
Never _invalid() =>
    throw const FormatException('Invalid account settings response');
Map<String, dynamic> _record(Object? value) {
  if (value is! Map<String, dynamic>) _invalid();
  return value;
}

// 要求目标键必须严格为布尔类型（不接受 null/0/1 隐式转换）。
bool _boolean(Map<String, dynamic> data, String key) {
  final value = data[key];
  if (value is! bool) _invalid();
  return value;
}

// 要求目标键必须严格为字符串类型。
String _string(Map<String, dynamic> data, String key) {
  final value = data[key];
  if (value is! String) _invalid();
  return value;
}

/// 校验账号设置接口的外层响应信封（`code == 200`、非错误态、非空 `message`、合法 `meta` 及字典 `data`）。
void validateAccountSettingsEnvelope(Object? value) {
  final body = _record(value);
  if (body['code'] is! num ||
      body['code'] != 200 ||
      !body.containsKey('meta') ||
      (body.containsKey('error') && body['error'] != false)) {
    _invalid();
  }
  final message = body['message'];
  if (message is! String || trimAuthInput(message).isEmpty) _invalid();
  if (body['meta'] != null) {
    final meta = _record(body['meta']);
    if (meta['has_next'] != null && meta['has_next'] is! bool) _invalid();
  }
  _record(body['data']);
}

/// 当前用户的账号安全、社交隐私、通知渠道及 AI 情感分析配置快照。
class V2UserSettings {
  V2UserSettings({
    required this.userId,
    this.twoFactorEnabled = false,
    required this.loginAlerts,
    required this.profileVisibility,
    this.showOnlineStatus = false,
    this.allowDmFromStrangers = false,
    this.pushNotificationEnabled = false,
    this.emailNotificationEnabled = false,
    this.aiSentimentEnabled = false,
    this.aiSentimentModelId,
    this.aiSentimentReturnProbabilities = true,
    this.aiSentimentIncludeMetadata = false,
    this.aiSentimentTopK = 3,
    required this.updatedAt,
  });
  final int userId;
  final bool twoFactorEnabled,
      loginAlerts,
      showOnlineStatus,
      allowDmFromStrangers,
      pushNotificationEnabled,
      emailNotificationEnabled,
      aiSentimentEnabled,
      aiSentimentReturnProbabilities,
      aiSentimentIncludeMetadata;
  final String profileVisibility, updatedAt;

  /// 用户指定的 AI 情感分析模型标识；为 `null` 时使用服务端默认模型。
  final String? aiSentimentModelId;

  /// AI 情感分析返回候选标签数量（协议限定闭区间 `[1, 10]`）。
  final int aiSentimentTopK;

  /// 严格解析设置 JSON，校验整数边界、必填可空键 `ai_sentiment_model_id` 的存在性及全部开关精确类型。
  factory V2UserSettings.fromJson(Object? value) {
    final data = _record(value),
        id = data['user_id'],
        top = data['ai_sentiment_top_k'],
        model = data['ai_sentiment_model_id'];
    // 校验 user_id 属于 JS 安全正整数，且 ai_sentiment_top_k 为 [1, 10] 之间的精确整数。
    if (id is! num ||
        !id.isFinite ||
        id <= 0 ||
        id > 9007199254740991 ||
        id != id.toInt() ||
        top is! num ||
        !top.isFinite ||
        top < 1 ||
        top > 10 ||
        top != top.toInt()) {
      _invalid();
    }
    // 即使未指定自定义模型，服务端也必须显式返回键 `ai_sentiment_model_id: null`。
    if (!data.containsKey('ai_sentiment_model_id') ||
        (model != null && model is! String)) {
      _invalid();
    }
    return V2UserSettings(
      userId: id.toInt(),
      twoFactorEnabled: _boolean(data, 'two_factor_enabled'),
      loginAlerts: _boolean(data, 'login_alerts'),
      profileVisibility: _string(data, 'profile_visibility'),
      showOnlineStatus: _boolean(data, 'show_online_status'),
      allowDmFromStrangers: _boolean(data, 'allow_dm_from_strangers'),
      pushNotificationEnabled: _boolean(data, 'push_notification_enabled'),
      emailNotificationEnabled: _boolean(data, 'email_notification_enabled'),
      aiSentimentEnabled: _boolean(data, 'ai_sentiment_enabled'),
      aiSentimentModelId: model as String?,
      aiSentimentReturnProbabilities: _boolean(
        data,
        'ai_sentiment_return_probabilities',
      ),
      aiSentimentIncludeMetadata: _boolean(
        data,
        'ai_sentiment_include_metadata',
      ),
      aiSentimentTopK: top.toInt(),
      updatedAt: _string(data, 'updated_at'),
    );
  }
}
