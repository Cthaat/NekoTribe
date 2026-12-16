// 云端草稿会话作用域快照：将打开草稿箱或草稿编辑器时的认证状态、令牌修订号、
// 后端端点版本及 `PostDraftsApi` 实例绑定为不可变作用域，用于在跨异步/跨页面操作时
// 严格阻断登出或切换账号后的滞后草稿读写。

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/auth/token_store.dart';
import '../../../shared/providers/providers.dart';
import '../data/post_drafts_api.dart';
import '../domain/post_draft.dart';

/// 绑定了所属会话作用域的云端草稿记录，用于在草稿箱与编辑器之间安全传递草稿上下文。
typedef ScopedPostDraft = ({V2PostDraft draft, PostDraftScope scope});

/// 云端草稿操作的会话作用域快照。
class PostDraftScope {
  /// 捕获当前时刻的 `TokenStore`、`PostDraftsApi` 实例及其会话/端点修订号。
  PostDraftScope(WidgetRef ref)
    : store = ref.read(tokenStoreProvider),
      api = ref.read(postDraftsApiProvider),
      _revision = ref.read(tokenStoreProvider).revision,
      _endpoint = ref.read(tokenStoreProvider).endpointRevision;

  final TokenStore store;
  final PostDraftsApi api;
  final int _revision;
  final int _endpoint;

  /// 验证当前应用仍处于创建本作用域时的同一登录会话、同一后端端点与同一 API 客户端实例。
  bool isCurrent(WidgetRef ref) =>
      ref.read(authSessionProvider).isAuthenticated &&
      identical(ref.read(tokenStoreProvider), store) &&
      !store.isSessionChanging &&
      store.revision == _revision &&
      store.endpointRevision == _endpoint &&
      identical(ref.read(postDraftsApiProvider), api);
}
