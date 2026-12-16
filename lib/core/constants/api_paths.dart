// 后端 API v2 路径常量与鉴权路径分类工具。
// 既供各业务模块构造 REST 请求路径，也供 `ApiClient` 拦截器区分登录入口、
// 交互式认证流程、令牌刷新接口与凭证敏感变更接口的 401 处理策略。

/// 集中维护全部后端接口路径及其鉴权/安全分类规则的静态命名空间。
class ApiPaths {
  ApiPaths._();

  static const String health = '/api/health';
  static const String aiAvailability = '/api/v2/ai/availability';
  static const String aiConversations = '/api/v2/ai/conversations';
  static const String aiMediaDescribe = '/api/v2/ai/media/describe';
  static const String usersMeAiProvider = '/api/v2/users/me/ai-provider';

  // Auth
  static const String authOtp = '/api/v2/auth/otp';
  static const String authOtpVerification = '/api/v2/auth/otp/verification';
  static const String authRegistration = '/api/v2/auth/registration';
  static const String authTokens = '/api/v2/auth/tokens';
  static const String authTokensCurrent = '/api/v2/auth/tokens/current';
  static const String authPasswordReset = '/api/v2/auth/password-reset';
  static const String authSessions = '/api/v2/auth/sessions';
  static const String authSessionsOthers = '/api/v2/auth/sessions/others';
  static const String authTwoFactorChallenges =
      '/api/v2/auth/two-factor/challenges';
  static const String authPasskeyRegistrationOptions =
      '/api/v2/auth/passkeys/registration/options';
  static const String authPasskeyRegistrationVerification =
      '/api/v2/auth/passkeys/registration/verification';
  static const String authPasskeyAuthenticationOptions =
      '/api/v2/auth/passkeys/authentication/options';
  static const String authPasskeyAuthenticationVerification =
      '/api/v2/auth/passkeys/authentication/verification';
  static const String authGitHubLoginFlows =
      '/api/v2/auth/oauth/github/login/flows';

  // Users
  static const String usersMe = '/api/v2/users/me';
  static const String usersMeUsage = '/api/v2/users/me/usage';
  static const String usersMeExport = '/api/v2/users/me/export';
  static const String usersMeEmail = '/api/v2/users/me/email';
  static const String usersMeAvatar = '/api/v2/users/me/avatar';
  static const String usersMeSettings = '/api/v2/users/me/settings';
  static const String usersMeBlocks = '/api/v2/users/me/blocks';
  static const String usersMeMutes = '/api/v2/users/me/mutes';
  static const String usersMePosts = '/api/v2/users/me/posts';
  static const String usersMeDrafts = '/api/v2/users/me/drafts';
  static const String usersMePinnedPost = '/api/v2/users/me/pinned-post';
  static const String usersMePasskeys = '/api/v2/users/me/passkeys';
  static const String usersMeGitHub = '/api/v2/users/me/oauth/github';
  static const String usersMeGitHubFlows = '$usersMeGitHub/flows';
  static const String usersMeLikes = '/api/v2/users/me/likes';
  static const String usersMeBookmarks = '/api/v2/users/me/bookmarks';
  static const String usersMeGroups = '/api/v2/users/me/groups';
  static const String usersMeGroupInvites = '/api/v2/users/me/group-invites';
  static const String usersMeStatements = '/api/v2/users/me/account-statements';
  static const String usersMeTwoFactorSetup =
      '/api/v2/users/me/two-factor/setup';
  static const String usersMeTwoFactorConfirm =
      '/api/v2/users/me/two-factor/confirm';
  static const String usersMeTwoFactor = '/api/v2/users/me/two-factor';
  static const String users = '/api/v2/users';
  static const String userRecommendations = '/api/v2/users/recommendations';

  // Posts
  static const String posts = '/api/v2/posts';
  static const String linkPreview = '/api/v2/links/preview';
  static const String postsTrending = '/api/v2/posts/trending';
  static const String groupActivity = '/api/v2/feed/groups';
  static const String comments = '/api/v2/comments';
  static const String tags = '/api/v2/tags';
  static const String tagsTrending = '/api/v2/tags/trending';
  static const String reports = '/api/v2/reports';
  static const String recommendationsFeedback =
      '/api/v2/recommendations/feedback';

  // Media
  static const String media = '/api/v2/media';
  static const String privateMediaUpload = '$media/private';
  static const String mediaUploadsInit = '$media/uploads/init';
  static String mediaUploadComplete(String uploadId) =>
      '$media/uploads/$uploadId/complete';

  // Notifications
  static const String notifications = '/api/v2/notifications';
  static const String notificationsReadStatus =
      '/api/v2/notifications/read-status';

  // Groups
  static const String groups = '/api/v2/groups';
  static const String groupsPopular = '/api/v2/groups/popular';

  // Chat
  static const String chatGroups = '/api/v2/chat/groups';
  static const String chatDirectConversations =
      '/api/v2/chat/direct-conversations';
  static const String callIceServers = '/api/v2/calls/ice-servers';
  static const String chatChannels = '/api/v2/chat/channels';
  static const String chatMessages = '/api/v2/chat/messages';

  // Moderation
  static const String moderationStats = '/api/v2/moderation/stats';
  static const String moderationAiOperations =
      '/api/v2/moderation/ai/operations';
  static const String moderationContent = '/api/v2/moderation/content';
  static const String moderationContentBulkActions =
      '/api/v2/moderation/content/bulk-actions';
  static const String moderationReports = '/api/v2/moderation/reports';
  static const String moderationUsers = '/api/v2/moderation/users';
  static const String moderationAppeals = '/api/v2/moderation/appeals';
  static const String moderationSettings = '/api/v2/moderation/settings';

  // SentimentFlow
  static const String sentimentFlowConfig =
      '/api/v2/integrations/sentiment-flow/config';
  static const String sentimentFlowProxy =
      '/api/v2/integrations/sentiment-flow';

  /// 无需携带既有 Bearer 令牌、且 401 仅代表认证失败（不触发自动刷新）的登录/注册入口路径集合。
  static const Set<String> authEntryPaths = {
    authOtp,
    authOtpVerification,
    authRegistration,
    authTokens,
    authTwoFactorChallenges,
    authPasswordReset,
    authPasskeyAuthenticationOptions,
    authPasskeyAuthenticationVerification,
    authGitHubLoginFlows,
  };

  /// 判断路径是否属于交互式认证/凭据绑定流程（Passkey 或 GitHub OAuth）。
  ///
  /// 此类请求在 `ApiClient` 中会强制关闭重定向并绑定会话版本号，防止跨会话串扰或重定向泄露凭据。
  static bool isInteractiveAuthPath(String path) {
    final normalized = _normalize(path);
    return normalized.startsWith('/api/v2/auth/passkeys/') ||
        normalized == usersMePasskeys ||
        normalized.startsWith('$usersMePasskeys/') ||
        normalized == authGitHubLoginFlows ||
        _isOAuthCompletion(normalized, authGitHubLoginFlows) ||
        normalized == usersMeGitHub ||
        normalized == usersMeGitHubFlows ||
        _isOAuthCompletion(normalized, usersMeGitHubFlows);
  }

  /// 判断路径是否为 GitHub 登录 OAuth 流程完成回调端点（响应结构将 tokens 嵌套在 `login` 字段内）。
  static bool isGitHubLoginCompletion(String path) =>
      _isOAuthCompletion(_normalize(path), authGitHubLoginFlows);

  /// 匹配 `<flows>/<flowId>/complete` 形式的 OAuth 完成端点路径。
  static bool _isOAuthCompletion(String path, String flows) =>
      RegExp('^$flows/[^/]+/complete\$').hasMatch(path);

  /// 判断路径是否为认证入口端点（含动态挑战 ID 的二次验证端点与 GitHub 登录完成端点）。
  static bool isAuthEntryPath(String path) {
    final normalized = _normalize(path);
    if (authEntryPaths.contains(normalized) ||
        _isOAuthCompletion(normalized, authGitHubLoginFlows)) {
      return true;
    }
    // /api/v2/auth/two-factor/challenges/{id}
    return RegExp(
      r'^/api/v2/auth/two-factor/challenges/[^/]+$',
    ).hasMatch(normalized);
  }

  /// 判断路径是否为当前会话令牌刷新端点（`PATCH /api/v2/auth/tokens/current`）。
  static bool isRefreshPath(String path) {
    final normalized = _normalize(path);
    return normalized == authTokensCurrent;
  }

  // Incorrect credential/OTP is also 401; keep auth headers and identity guards,
  // but do not refresh/replay this mutation or clear a valid session on failure.
  /// 判断请求是否为敏感凭证变更接口（改邮箱、绑 Passkey/GitHub、配置 2FA 或注销账号）。
  ///
  /// 这些接口要求已登录态，但返回 401 通常代表用户输入的密码/验证码错误而非令牌过期，
  /// 因此禁止自动刷新重放，也不应清空当前仍有效的会话。
  static bool isCredentialMutationPath(String path, {String? method}) {
    final normalized = _normalize(path);
    return normalized == usersMeEmail ||
        normalized == authPasskeyRegistrationVerification ||
        _isOAuthCompletion(normalized, usersMeGitHubFlows) ||
        [
          usersMeTwoFactor,
          usersMeTwoFactorSetup,
          usersMeTwoFactorConfirm,
        ].contains(normalized) ||
        (normalized == usersMe && method?.toUpperCase() == 'DELETE');
  }

  /// 归一化请求路径：去除 scheme/host 及查询参数和锚点，仅保留纯路径段用于精确匹配。
  static String _normalize(String path) {
    try {
      final uri = Uri.parse(path);
      final p = uri.path;
      return p.isEmpty ? path : p;
    } catch (_) {
      final idx = path.indexOf(RegExp(r'[?#]'));
      return idx >= 0 ? path.substring(0, idx) : path;
    }
  }
}
