// GitHub OAuth 轮询授权流程与账号绑定领域模型。
// 反序列化阶段对 `flow_id`/`flow_key` 熵格式、授权链接目标主机与路径以及凭据防泄漏实施严格校验，
// 防止服务端配置异常或中间人篡改导致客户端在外部浏览器打开恶意 URL 或泄露轮询密钥。

import '../../../core/utils/json_utils.dart';

// 256-bit 随机值经无填充 Base64URL 编码后的固定 43 位正则格式
final _flowValue = RegExp(r'^[A-Za-z0-9_-]{43}$');

/// 一次 GitHub OAuth 轮询授权会话描述符，包含公开流程 ID、客户端私有轮询密钥及待跳转授权链接。
class GitHubOAuthFlow {
  const GitHubOAuthFlow._(this.id, this.key, this.authorizationUrl);

  /// 严格校验并解析后端创建的 OAuth 流程数据，任何安全不变量不满足均抛出 `FormatException`。
  factory GitHubOAuthFlow.fromJson(Map<String, dynamic> json) {
    final id = json['flow_id'];
    final key = json['flow_key'];
    final rawUrl = json['authorization_url'];
    final url = rawUrl is String ? Uri.tryParse(rawUrl) : null;
    // 同时约束：ID/Key 均为 43 位随机串且互异、有效期固定 300 秒、授权地址严格指向 GitHub 官方端点、
    // 且轮询私钥 `flow_key` 未被编码或明文夹带进外部浏览器跳转链接中
    if (id is! String ||
        !_flowValue.hasMatch(id) ||
        key is! String ||
        !_flowValue.hasMatch(key) ||
        id == key ||
        json['expires_in'] != 300 ||
        url == null ||
        url.scheme != 'https' ||
        url.host != 'github.com' ||
        url.port != 443 ||
        url.userInfo.isNotEmpty ||
        url.path != '/login/oauth/authorize' ||
        url.hasFragment ||
        Uri.decodeComponent(rawUrl as String).contains(key) ||
        url.queryParametersAll.containsKey('flow_key')) {
      throw const FormatException('Invalid GitHub OAuth flow');
    }
    return GitHubOAuthFlow._(id, key, url);
  }

  /// 服务端流程标识，拼接在轮询端点路径中。
  final String id;

  /// 客户端专有轮询密钥，仅在后端轮询请求体中提交，绝不外泄到浏览器 URL。
  final String key;

  /// 经安全白名单校验的 GitHub OAuth 授权页链接。
  final Uri authorizationUrl;

  /// 客户端允许轮询的最大持续时间，与服务端 300 秒过期策略保持一致。
  static const duration = Duration(minutes: 5);
}

/// 当前账号已绑定的 GitHub 身份信息模型。
class GitHubLink {
  /// 构造 GitHub 绑定记录。
  const GitHubLink(this.id, this.login, this.linkedAt);

  /// 解析 GitHub 绑定响应，要求 `github_user_id` 为正整数字符串且登录名与绑定时间有效。
  factory GitHubLink.fromJson(Map<String, dynamic> json) {
    final id = json['github_user_id'];
    final login = json['github_login'];
    final linkedAt = toDateTime(json['linked_at']);
    if (id is! String ||
        !RegExp(r'^[1-9][0-9]*$').hasMatch(id) ||
        login is! String ||
        login.isEmpty ||
        linkedAt == null) {
      throw const FormatException('Invalid GitHub link');
    }
    return GitHubLink(id, login, linkedAt);
  }

  /// GitHub 数字用户 ID（以字符串保存以避免精度问题）。
  final String id;

  /// GitHub 用户名（handle）。
  final String login;

  /// 完成绑定的时间戳。
  final DateTime linkedAt;
}
