// 应用全局 `GoRouter` 路由配置中心，集中定义生产路由清单、公开路由判定、鉴权与深链重定向守卫及壳层路由树。
// 上下游交互：订阅 `authSessionProvider` 驱动路由刷新；与 `AppShell`、`TabTransitionTracker` 协作处理主标签切换，
// 并使用 `DetailPage` 承载帖子、群组及聊天的详情侧滑转场。
// 关键不变量：会话尚在加载期间禁止触发跳转；所有群组静态子路径必须在 `/groups/:slug` 之前注册以防被参数通配吞没。

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../features/auth/presentation/forgot_password_screen.dart';
import '../../features/ai/presentation/ai_writing_screen.dart';
import '../../features/auth/presentation/login_screen.dart';
import '../../features/auth/presentation/register_screen.dart';
import '../../features/auth/presentation/terms_screen.dart';
import '../../features/auth/presentation/two_factor_screen.dart';
import '../../features/chat/presentation/channel_screen.dart';
import '../../features/chat/presentation/chat_home_screen.dart';
import '../../features/chat/presentation/conversation_screen.dart';
import '../../features/groups/presentation/group_manage_screen.dart';
import '../../features/groups/presentation/group_invite_screen.dart';
import '../../core/utils/group_invite.dart';
import '../../core/utils/ai_conversation_link.dart';
import '../../core/utils/group_post_link.dart';
import '../../features/groups/presentation/group_detail_screen.dart';
import '../../features/groups/presentation/group_post_detail_screen.dart';
import '../../features/groups/presentation/group_posts_screen.dart';
import '../../features/groups/presentation/groups_screen.dart';
import '../../features/moderation/presentation/moderation_screen.dart';
import '../../features/notifications/domain/notification_models.dart';
import '../../features/notifications/presentation/notifications_screen.dart';
import '../../features/posts/presentation/compose_post_screen.dart';
import '../../features/posts/presentation/edit_post_screen.dart';
import '../../features/posts/presentation/feed_screen.dart';
import '../../features/posts/presentation/post_detail_screen.dart';
import '../../features/posts/presentation/search_screen.dart';
import '../../features/posts/presentation/tag_screen.dart';
import '../../features/search/presentation/global_search_results.dart';
import '../../features/posts/presentation/tweet_timeline_screen.dart';
import '../../features/users/presentation/about_screen.dart';
import '../../features/users/presentation/account_analytics_screen.dart';
import '../../features/users/presentation/account_data_analytics_screen.dart';
import '../../features/users/presentation/account_screen.dart';
import '../../features/users/presentation/account_posts_screen.dart';
import '../../features/users/presentation/ai_provider_settings_screen.dart';
import '../../features/users/presentation/appearance_screen.dart';
import '../../features/users/presentation/billing_screen.dart';
import '../../features/users/presentation/endpoint_screen.dart';
import '../../features/users/presentation/profile_screen.dart';
import '../../features/users/presentation/profile_edit_screen.dart';
import '../../features/users/presentation/pro_screen.dart';
import '../../features/users/presentation/security_screen.dart';
import '../../features/users/presentation/sessions_screen.dart';
import '../../features/users/presentation/settings_screen.dart';
import '../../features/users/presentation/visibility_screen.dart';
import '../../features/users/presentation/statements_screen.dart';
import '../../features/users/presentation/user_posts_screen.dart';
import '../providers/providers.dart';
import 'app_shell.dart';
import 'detail_page.dart';
import 'tab_transition.dart';

/// 生产环境全量已注册路由路径集合，供路由覆盖校验与集成测试对齐使用。
/// 其中 `/discover/results` 按 `globalSearchEnabled` 特性开关动态纳入。
const productionRoutePaths = <String>{
  '/feed',
  '/discover',
  if (globalSearchEnabled) '/discover/results',
  '/notifications',
  '/chat',
  '/me',
  '/auth/login',
  '/auth/register',
  '/auth/sign-up',
  '/auth/forgot',
  '/auth/forgot-password',
  '/auth/2fa',
  '/auth/terms',
  '/meow',
  '/posts/:postId',
  '/posts/:postId/edit',
  '/tweet/:postId',
  '/tweet/search/:search',
  '/tweet/:type/:userId',
  '/tags/:tag',
  '/user/:userId/profile',
  '/user/:userId/notifications',
  '/users/:userId',
  '/users/:userId/posts',
  '/groups',
  '/groups/discover',
  '/groups/my',
  '/groups/invites',
  '/groups/invite',
  '/groups/invite/:code',
  '/groups/posts',
  '/groups/:slug',
  '/groups/:slug/manage',
  '/groups/:slug/posts/:postId',
  '/chat/conversation/:id',
  '/chat/groups/:groupId/channels/:channelId',
  '/settings',
  '/settings/appearance',
  '/settings/ai-provider',
  '/settings/billing',
  '/settings/pro',
  '/settings/security',
  '/settings/relationships',
  '/settings/sessions',
  '/settings/statements',
  '/settings/endpoint',
  '/account',
  '/account/overview',
  '/account/analytics',
  '/account/data',
  '/account/profile',
  '/account/settings',
  '/account/appearance',
  '/account/billing',
  '/account/pro',
  '/account/security',
  '/account/active',
  '/account/statements',
  '/account/posts',
  '/account/likes',
  '/account/bookmarks',
  '/moderation',
  '/moderation/content',
  '/moderation/reports',
  '/moderation/users',
  '/moderation/appeals',
  '/moderation/settings',
  '/sentiment',
  '/ai/writing',
  '/ai/knowledge',
  '/about',
};

/// 判断 `path` 是否属于未登录访客可直接访问的公开路由。
/// 会先通过 `Uri.tryParse` 剥离查询串与片段，避免参数干扰精确路径或前缀匹配。
bool isPublicRoutePath(String path) {
  final uriPath = Uri.tryParse(path)?.path ?? path;
  // 所有认证流程页（登录、注册、找回密码、2FA、服务条款）均属于访客可达路径。
  if (uriPath.startsWith('/auth')) return true;
  return uriPath == '/feed' ||
      uriPath == '/discover' ||
      (globalSearchEnabled && uriPath == '/discover/results') ||
      uriPath == '/about' ||
      uriPath == '/settings/endpoint' ||
      uriPath.startsWith('/posts/') ||
      uriPath.startsWith('/tweet/') ||
      uriPath.startsWith('/tags/') ||
      (uriPath.startsWith('/user/') && uriPath.endsWith('/profile')) ||
      uriPath.startsWith('/users/');
}

// 构建公开用户主页：严格校验 `userId` 为无前导零、无首尾空白且不超过 JS 安全整数上限（2^53 - 1）的正整数，非法值降级为 `0`。
Widget _publicProfile(BuildContext _, GoRouterState state) {
  final raw = state.pathParameters['userId'] ?? '';
  final id = RegExp(r'^[1-9][0-9]{0,15}$').hasMatch(raw) && raw.trim() == raw
      ? int.tryParse(raw)
      : null;
  return ProfileScreen(userId: id != null && id <= 9007199254740991 ? id : 0);
}

// 构建帖子详情页：解析路径 `postId` 与可选单值查询参数 `comment`（多值或越界时忽略），
// 并以 `(id, commentId)` 作为 `ValueKey` 确保同帖切换不同高亮评论时重新定位。
Widget _postDetail(BuildContext _, GoRouterState state) {
  final id = int.tryParse(state.pathParameters['postId'] ?? '') ?? 0;
  final candidates = state.uri.queryParametersAll['comment'];
  final raw = candidates?.length == 1 ? candidates!.single : '';
  final parsed =
      RegExp(r'^[1-9][0-9]{0,15}$').hasMatch(raw) && raw.trim() == raw
      ? int.tryParse(raw)
      : null;
  final commentId = parsed != null && parsed <= 9007199254740991
      ? parsed
      : null;
  return PostDetailScreen(
    key: ValueKey((id, commentId)),
    postId: id,
    commentId: commentId,
  );
}

/// 全局 `GoRouter` 单例 Provider，组装鉴权刷新桥接器、标签转场追踪器与全量路由树，并在销毁时释放监听。
final routerProvider = Provider<GoRouter>((ref) {
  final authRefresh = AuthRefreshNotifier(ref);
  ref.onDispose(authRefresh.dispose);
  final tabTracker = TabTransitionTracker();
  // 主标签路由工厂：为底栏/侧栏顶层页面注入方向感知转场。
  GoRoute tabRoute(String path, GoRouterWidgetBuilder builder) => GoRoute(
    path: path,
    pageBuilder: (context, state) => buildDirectionalTabPage(
      context,
      state,
      tabTracker,
      builder(context, state),
    ),
  );
  // 详情页路由工厂：封装 `DetailPage` 侧滑转场，并合并路径参数与查询参数供路由恢复与诊断使用。
  GoRoute detailRoute(String path, GoRouterWidgetBuilder builder) => GoRoute(
    path: path,
    pageBuilder: (context, state) => DetailPage(key: state.pageKey, name: state.name ?? state.path,
      restorationId: state.pageKey.value, arguments: {...state.pathParameters, ...state.uri.queryParameters}, child: builder(context, state)),
  );
  final router = GoRouter(
    initialLocation: '/feed',
    debugLogDiagnostics: false,
    refreshListenable: authRefresh,
    redirect: (context, state) {
      final session = ref.read(authSessionProvider);
      // 启动阶段会话尚未恢复完毕时暂缓重定向，防止已登录用户短暂闪跳至登录页。
      if (session.loading) return null;
      final loggedIn = session.isAuthenticated;
      final path = state.matchedLocation;
      final isAuthPath = path.startsWith('/auth');
      final isPublicPath = isPublicRoutePath(state.uri.path);
      // 未登录用户访问受保护路由：导向 `/auth/login`，并保留群帖深链或群邀请码参数以便登录后自动回跳。
      if (!loggedIn && !isAuthPath && !isPublicPath) {
        final groupPost = path == '/groups/posts'
            ? readGroupPostLink(state.uri)
            : null;
        if (groupPost != null) {
          return Uri(
            path: '/auth/login',
            queryParameters: groupPostLinkQuery(groupPost),
          ).toString();
        }
        final invite = path.startsWith('/groups/invite/')
            ? normalizeGroupInviteCode(state.pathParameters['code'])
            : null;
        return invite == null ? '/auth/login' : '/auth/login?code=$invite';
      }
      // 已登录用户停留在认证路径时自动离开：优先恢复携带的群邀请码或群帖深链，否则回退至 `/feed`。
      if (loggedIn && isAuthPath) {
        final groupPost = readGroupPostLink(state.uri);
        return groupInviteLocation(state.uri.queryParameters['code']) ??
            (groupPost == null ? '/feed' : groupPostLocation(groupPost));
      }
      return null;
    },
    routes: [
      // 认证独立路由组（不包含主壳层 `AppShell`），兼容 `/auth/sign-up`、`/auth/forgot-password` 等 Web 别名。
      GoRoute(
        path: '/auth/login',
        builder: (_, state) => LoginScreen(
          inviteCode: state.uri.queryParameters['code'],
          groupPostLink: readGroupPostLink(state.uri),
        ),
      ),
      GoRoute(
        path: '/auth/register',
        builder: (_, __) => const RegisterScreen(),
      ),
      GoRoute(
        path: '/auth/sign-up',
        builder: (_, __) => const RegisterScreen(),
      ),
      GoRoute(
        path: '/auth/forgot',
        builder: (_, __) => const ForgotPasswordScreen(),
      ),
      GoRoute(
        path: '/auth/forgot-password',
        builder: (_, __) => const ForgotPasswordScreen(),
      ),
      GoRoute(path: '/auth/terms', builder: (_, __) => const TermsScreen()),
      GoRoute(
        path: '/auth/2fa',
        builder: (_, state) {
          final extra = state.extra as Map<String, dynamic>?;
          return TwoFactorScreen(
            challengeId: extra?['challengeId'] as String? ?? '',
            account: extra?['account'] as String? ?? '',
            inviteCode: state.uri.queryParameters['code'],
            groupPostLink: readGroupPostLink(state.uri),
          );
        },
      ),
      // 主应用壳层路由：桌面端保持侧边栏常驻，移动端由 `AppShell` 根据是否为 primary tab 控制底栏显隐。
      ShellRoute(
        builder: (context, state, child) =>
            AppShell(tabTracker: tabTracker, child: child),
        routes: [
          tabRoute('/feed', (_, __) => const FeedScreen()),
          // 保持 `/discover` 位于 ShellRoute 内以确保桌面侧栏常驻；移动端在 `AppShell` 中隐藏底栏。
          // Keep discover in the shell so desktop side rail stays visible.
          // Mobile hides bottom NavigationBar for /discover (see AppShell).
          GoRoute(path: '/discover', builder: (_, __) => const SearchScreen()),
          if (globalSearchEnabled)
            GoRoute(
              path: '/discover/results',
              // 全站搜索结果页依赖 `state.extra` 传入非空搜索词，直接深链缺失词时回退至 `/discover`。
              redirect: (_, state) =>
                  state.extra is String && (state.extra as String).isNotEmpty
                      ? null
                      : '/discover',
              builder: (_, state) {
                final query = state.extra as String;
                return GlobalSearchResults(key: ValueKey(query), query: query);
              },
            ),
          tabRoute('/notifications', (_, __) => const NotificationsScreen()),
          tabRoute('/chat', (_, __) => const ChatHomeScreen()),
          GoRoute(
            path: '/ai/writing',
            builder: (_, state) {
              final id = readAiConversationLink(state.uri);
              return AiWritingRouteScreen(conversationId: id);
            },
          ),
          GoRoute(
            path: '/ai/knowledge',
            builder: (_, state) {
              final id = readAiConversationLink(state.uri);
              return AiWritingRouteScreen(knowledge: true, conversationId: id);
            },
          ),
          tabRoute('/me', (_, __) => const AccountScreen()),
          tabRoute('/groups', (_, __) => const GroupsScreen()),
          // 群组静态子标签页需注册在 `/groups/:slug` 之前，确保底栏/侧栏高亮留在群组且不被参数路由吞没。
          // Keep static group sub-tabs inside the shell so bottom/side nav
          // stays on Groups (must be registered before `/groups/:slug`).
          tabRoute(
            '/groups/discover',
            (_, __) => const GroupsScreen(initialTab: 0),
          ),
          tabRoute('/groups/my', (_, __) => const GroupsScreen(initialTab: 1)),
          tabRoute('/groups/invites', (_, state) {
            // 仅当查询参数 `invite` 为单一有效 ID 时提取目标邀请以在页面中高亮定位。
            final ids = state.uri.queryParametersAll['invite'];
            return GroupsScreen(
              initialTab: 2,
              inviteId: ids != null && ids.length == 1
                  ? notificationTargetId(ids.single)
                  : null,
            );
          }),
          GoRoute(
            path: '/moderation',
            builder: (_, __) => const ModerationScreen(),
          ),
          // 历史情感分析入口已并入 AI 知识页，保持重定向兼容旧链接。
          GoRoute(path: '/sentiment', redirect: (_, __) => '/ai/knowledge'),
          GoRoute(path: '/about', builder: (_, __) => const AboutScreen()),
          // 帖子详情、编辑、发帖与旧版 `/tweet/*` 兼容路由组。
          detailRoute('/posts/:postId', _postDetail),
      GoRoute(
        path: '/posts/:postId/edit',
        builder: (_, state) {
          final id = int.tryParse(state.pathParameters['postId'] ?? '') ?? 0;
          return EditPostScreen(postId: id);
        },
      ),
      GoRoute(path: '/meow', builder: (_, __) => const ComposePostScreen()),
      GoRoute(path: '/tweet/:postId', builder: _postDetail),
      GoRoute(
        path: '/tweet/search/:search',
        builder: (_, state) {
          final query = state.pathParameters['search'] ?? '';
          return SearchScreen(initialQuery: query);
        },
      ),
      GoRoute(
        path: '/tweet/:type/:userId',
        builder: (_, state) {
          final type = state.pathParameters['type'] ?? 'home';
          // 兼容旧版时间线类型：个人点赞与个人推文统一分流至 `AccountPostsScreen`。
          if (type == 'likes') {
            return const AccountPostsScreen(kind: AccountPostsKind.likes);
          }
          if (type == 'my_tweets') {
            return const AccountPostsScreen(kind: AccountPostsKind.posts);
          }
          final userId =
              int.tryParse(state.pathParameters['userId'] ?? '') ?? 0;
          return TweetTimelineScreen(type: type, userId: userId);
        },
      ),
      GoRoute(
        path: '/tags/:tag',
        builder: (_, state) {
          final tag = state.pathParameters['tag'] ?? '';
          return TagScreen(tag: tag);
        },
      ),
      GoRoute(path: '/user/:userId/profile', builder: _publicProfile),
      GoRoute(
        path: '/user/:userId/notifications',
        builder: (_, __) => const NotificationsScreen(),
      ),
      GoRoute(path: '/users/:userId', builder: _publicProfile),
      GoRoute(
        path: '/users/:userId/posts',
        builder: (_, state) {
          final userId =
              int.tryParse(state.pathParameters['userId'] ?? '') ?? 0;
          return UserPostsScreen(userId: userId);
        },
      ),
      // 设置中心与账户管理路由组（保留 `/account/*` 与 `/settings/*` 对等别名以对齐 Web 端链接）。
      GoRoute(path: '/settings', builder: (_, __) => const SettingsScreen()),
      GoRoute(
        path: '/settings/ai-provider',
        builder: (_, __) => const AiProviderSettingsScreen(),
      ),
      GoRoute(
        path: '/settings/relationships',
        builder: (_, __) => const VisibilityScreen(),
      ),
      GoRoute(
        path: '/settings/appearance',
        builder: (_, __) => const AppearanceScreen(),
      ),
      GoRoute(
        path: '/settings/billing',
        builder: (_, __) => const BillingScreen(),
      ),
      GoRoute(path: '/settings/pro', builder: (_, __) => const ProScreen()),
      GoRoute(
        path: '/settings/security',
        builder: (_, __) => const SecurityScreen(),
      ),
      GoRoute(
        path: '/settings/sessions',
        builder: (_, __) => const SessionsScreen(),
      ),
      GoRoute(
        path: '/settings/statements',
        builder: (_, __) => const StatementsScreen(),
      ),
      GoRoute(
        path: '/settings/endpoint',
        builder: (_, __) => const EndpointScreen(),
      ),
      GoRoute(path: '/account', builder: (_, __) => const AccountScreen()),
      GoRoute(
        path: '/account/overview',
        builder: (_, __) => const AccountAnalyticsScreen(),
      ),
      GoRoute(
        path: '/account/analytics',
        builder: (_, __) => const AccountAnalyticsScreen(),
      ),
      GoRoute(
        path: '/account/data',
        builder: (_, __) => const AccountDataAnalyticsScreen(),
      ),
      GoRoute(
        path: '/account/profile',
        builder: (_, __) => const ProfileEditScreen(),
      ),
      GoRoute(
        path: '/account/settings',
        builder: (_, __) => const SettingsScreen(),
      ),
      GoRoute(
        path: '/account/appearance',
        builder: (_, __) => const AppearanceScreen(),
      ),
      GoRoute(
        path: '/account/billing',
        builder: (_, __) => const BillingScreen(),
      ),
      GoRoute(path: '/account/pro', builder: (_, __) => const ProScreen()),
      GoRoute(
        path: '/account/security',
        builder: (_, __) => const SecurityScreen(),
      ),
      GoRoute(
        path: '/account/active',
        builder: (_, __) => const SessionsScreen(),
      ),
      GoRoute(
        path: '/account/statements',
        builder: (_, __) => const StatementsScreen(),
      ),
      GoRoute(
        path: '/account/posts',
        builder: (_, __) =>
            const AccountPostsScreen(kind: AccountPostsKind.posts),
      ),
      GoRoute(
        path: '/account/likes',
        builder: (_, __) =>
            const AccountPostsScreen(kind: AccountPostsKind.likes),
      ),
      GoRoute(
        path: '/account/bookmarks',
        builder: (_, __) =>
            const AccountPostsScreen(kind: AccountPostsKind.bookmarks),
      ),
      // 群组邀请与群动态聚合/深链路由（必须置于 `/groups/:slug` 之前避免被动态短链匹配）。
      GoRoute(
        path: '/groups/invite',
        builder: (_, __) => const GroupInviteScreen(),
      ),
      GoRoute(
        path: '/groups/invite/:code',
        builder: (_, state) => GroupInviteScreen(
          key: ValueKey(state.pathParameters['code']),
          code: state.pathParameters['code'],
        ),
      ),
      GoRoute(
        path: '/groups/posts',
        builder: (_, state) {
          // 若查询串包含合法群帖分享参数则直达对应详情页，否则展示跨群动态列表。
          final link = readGroupPostLink(state.uri);
          if (link == null) return const GroupPostsScreen();
          return GroupPostDetailScreen(
            key: ValueKey(link),
            groupId: link.groupId,
            postId: link.postId,
            commentId: link.commentId,
          );
        },
      ),
      detailRoute('/groups/:slug', (_, state) {
          final slug = state.pathParameters['slug'] ?? '';
          return GroupDetailScreen(slug: slug);
        },
      ),
      GoRoute(
        path: '/groups/:slug/manage',
        builder: (_, state) {
          final slug = state.pathParameters['slug'] ?? '';
          return GroupManageScreen(slug: slug);
        },
      ),
      GoRoute(
        path: '/groups/:slug/posts/:postId',
        builder: (_, state) {
          final slug = state.pathParameters['slug'] ?? '';
          final postId =
              int.tryParse(state.pathParameters['postId'] ?? '') ?? 0;
          // 与普通帖子详情一致：仅接受单一安全正整数 `comment` 参数用于定位评论。
          final candidates = state.uri.queryParametersAll['comment'];
          final raw = candidates?.length == 1 ? candidates!.single : '';
          final parsed =
              RegExp(r'^[1-9][0-9]{0,15}$').hasMatch(raw) && raw.trim() == raw
              ? int.tryParse(raw)
              : null;
          final commentId = parsed != null && parsed <= 9007199254740991
              ? parsed
              : null;
          return GroupPostDetailScreen(
            key: ValueKey((slug, postId, commentId)),
            slug: slug,
            postId: postId,
            commentId: commentId,
          );
        },
      ),
      // 聊天私信与群聊频道详情页：支持经 `state.extra` 透传初始标题以减少进入时的标题闪烁。
      detailRoute('/chat/conversation/:id', (_, state) {
          final id = int.tryParse(state.pathParameters['id'] ?? '') ?? 0;
          final title = _routeExtraString(state.extra, const ['title', 'name']);
          return ConversationScreen(conversationId: id, title: title);
        },
      ),
      detailRoute('/chat/groups/:groupId/channels/:channelId', (_, state) {
          final groupId =
              int.tryParse(state.pathParameters['groupId'] ?? '') ?? 0;
          final channelId =
              int.tryParse(state.pathParameters['channelId'] ?? '') ?? 0;
          final name = _routeExtraString(state.extra, const [
            'name',
            'title',
            'channelName',
          ]);
          return ChannelScreen(
            groupId: groupId,
            channelId: channelId,
            channelName: name,
          );
        },
      ),
      // 审核中心子模块直达路由，按 `initialTab` 1–5 定位对应工作台页签。
      GoRoute(
        path: '/moderation/content',
        builder: (_, __) => const ModerationScreen(initialTab: 1),
      ),
      GoRoute(
        path: '/moderation/reports',
        builder: (_, __) => const ModerationScreen(initialTab: 2),
      ),
      GoRoute(
        path: '/moderation/users',
        builder: (_, __) => const ModerationScreen(initialTab: 3),
      ),
      GoRoute(
        path: '/moderation/appeals',
        builder: (_, __) => const ModerationScreen(initialTab: 4),
      ),
      GoRoute(
        path: '/moderation/settings',
        builder: (_, __) => const ModerationScreen(initialTab: 5),
      ),
    ],
  ),
    ],
    // 未匹配路径的 404 兜底视图，显示访问地址并提供一键返回首页操作。
    errorBuilder: (context, state) => Scaffold(
      appBar: AppBar(title: const Text('NekoTribe')),
      body: Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Icon(Icons.explore_off_outlined, size: 48),
              const SizedBox(height: 12),
              const Text(
                'Page not found',
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
              ),
              const SizedBox(height: 8),
              Text(
                state.uri.toString(),
                textAlign: TextAlign.center,
                style: const TextStyle(fontSize: 13, color: Colors.grey),
              ),
              const SizedBox(height: 16),
              FilledButton(
                onPressed: () => context.go('/feed'),
                child: const Text('Home'),
              ),
            ],
          ),
        ),
      ),
    ),
  );
  // 将路由器生命周期与标签方向追踪器绑定，Provider 销毁时同步解绑 delegate 监听。
  ref.onDispose(tabTracker.observe(router));
  return router;
});

/// 将 Riverpod 的 `authSessionProvider` 状态变更桥接为 `GoRouter.refreshListenable`。
/// 仅在认证结果（`isAuthenticated`）或加载态（`loading`）发生切换时通知路由重新执行 `redirect`。
class AuthRefreshNotifier extends ChangeNotifier {
  AuthRefreshNotifier(Ref ref) {
    ref.listen(authSessionProvider, (prev, next) {
      if (prev?.isAuthenticated != next.isAuthenticated ||
          prev?.loading != next.loading) {
        notifyListeners();
      }
    });
  }
}

// 从路由 `extra` 参数中安全提取非空展示文本，兼容直接传入 `String` 或按候选键顺序检索 `Map`。
String? _routeExtraString(Object? extra, List<String> keys) {
  if (extra is String) {
    final value = extra.trim();
    return value.isEmpty ? null : value;
  }
  if (extra is Map) {
    for (final key in keys) {
      final raw = extra[key];
      if (raw is String) {
        final value = raw.trim();
        if (value.isNotEmpty) return value;
      }
    }
  }
  return null;
}
