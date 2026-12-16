// 云端帖子草稿箱列表页面：按作用域分页展示用户的云端草稿（普通/定时/失败/已发布），
// 支持下拉刷新、加载更多、跳转对应编辑器（或已发布帖子详情）及二次确认删除，
// 并绑定 `PostDraftScope` 监听登录态/API 切换以在会话变化时立即熔断并清空列表。

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/status_views.dart';
import '../domain/post_draft.dart';
import 'post_draft_actions.dart';
import 'post_draft_scope.dart';

/// 云端草稿管理页面，由调用方注入 `openEditor` 回调以适配公共发帖与圈子发帖两种编辑入口。
class PostDraftsScreen extends ConsumerStatefulWidget {
  const PostDraftsScreen({super.key, this.groupId, required this.openEditor});

  /// 作用域筛选：`null` 拉取全部草稿，`0` 仅拉取普通公共帖子草稿，正整数仅拉取对应圈子草稿。
  /// A null scope lists every draft, and zero lists only regular posts.
  final int? groupId;
  /// 点击未发布草稿时打开编辑器的回调，传入携带作用域的 `ScopedPostDraft`。
  final Future<void> Function(BuildContext context, ScopedPostDraft draft)
  openEditor;

  @override
  ConsumerState<PostDraftsScreen> createState() => _PostDraftsScreenState();
}

class _PostDraftsScreenState extends ConsumerState<PostDraftsScreen> {
  late final PostDraftScope _scope;
  late final VoidCallback _stopSession;
  CancelToken? _request;
  final List<V2PostDraft> _drafts = [];
  int? _cursor;
  Object? _error;
  bool _initial = true;
  bool _expired = false;

  /// 页面仍挂载、未熔断且所属 `PostDraftScope` 依然有效。
  bool get _current => mounted && !_expired && _scope.isCurrent(ref);

  @override
  void initState() {
    super.initState();
    _scope = PostDraftScope(ref);
    // 监听令牌会话变化、API 实例重建及退出登录三类信号，任一触发均使草稿箱进入过期态。
    _stopSession = _scope.store.listenSessionChanges(_expire);
    ref.listenManual(postDraftsApiProvider, (_, _) => _expire());
    ref.listenManual(authSessionProvider, (_, next) {
      if (!next.isAuthenticated) _expire();
    });
    _load();
  }

  @override
  void dispose() {
    _stopSession();
    _request?.cancel();
    super.dispose();
  }

  /// 会话失效熔断：取消在途请求、清空草稿缓存并切换为会话变更空态提示。
  void _expire() {
    if (!mounted || _expired) return;
    _request?.cancel();
    setState(() {
      _expired = true;
      _drafts.clear();
    });
  }

  /// 拉取草稿列表：`more == false` 时从头刷新，`more == true` 时使用 `_cursor` 向更早记录翻页。
  Future<void> _load({bool more = false}) async {
    if (!_current || _request != null || (more && _cursor == null)) return;
    final token = CancelToken();
    setState(() {
      _request = token;
      _error = null;
    });
    try {
      final page = await _scope.api.list(
        groupId: widget.groupId,
        beforeId: more ? _cursor : null,
        cancel: token,
      );
      if (!_current) return;
      setState(() {
        if (!more) _drafts.clear();
        _drafts.addAll(page.items);
        _cursor = page.cursor;
      });
    } catch (error) {
      if (_current) setState(() => _error = error);
    } finally {
      if (_current) {
        setState(() {
          _initial = false;
          _request = null;
        });
      }
    }
  }

  /// 打开单条草稿：已发布状态直接跳转帖子详情，其余状态进入编辑器并在返回后自动刷新列表。
  Future<void> _open(V2PostDraft draft) async {
    if (!_current || _request != null) return;
    if (draft.status == PostDraftStatus.published) {
      openPublishedDraft(context, draft);
      return;
    }
    await widget.openEditor(context, (scope: _scope, draft: draft));
    if (_current) await _load();
  }

  /// 二次确认后删除指定草稿，无论删除是否报错均在会话有效时重新同步列表以反映服务端真态。
  Future<void> _remove(V2PostDraft draft) async {
    final l10n = AppLocalizations.of(context);
    final confirmed = await confirmDraftAction(
      context,
      'draft.delete',
      l10n.t('draft.confirm_delete'),
    );
    if (!confirmed || !_current || _request != null) return;
    final token = CancelToken();
    setState(() => _request = token);
    try {
      await _scope.api.remove(draft.id, cancel: token);
    } catch (error) {
      if (!_current) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(ErrorView.describe(context, error))),
      );
    } finally {
      if (_current) setState(() => _request = null);
    }
    if (_current) await _load();
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return Scaffold(
      appBar: AppBar(
        title: Text(l10n.t('draft.title')),
        actions: [
          IconButton(
            tooltip: l10n.t('draft.refresh'),
            onPressed: _expired || _request != null ? null : _load,
            icon: const Icon(Icons.refresh),
          ),
        ],
      ),
      body: Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(
            maxWidth: AppBreakpoints.contentMaxWidth,
          ),
          child: _expired
              ? EmptyView(message: l10n.t('visibility.sessionChanged'))
              : _initial
              ? const LoadingView()
              : _error != null && _drafts.isEmpty
              ? ErrorView(error: _error!, onRetry: _load)
              : RefreshIndicator(
                  onRefresh: _load,
                  child: ListView(
                    physics: const AlwaysScrollableScrollPhysics(),
                    children: [
                      if (_drafts.isEmpty)
                        Padding(
                          padding: const EdgeInsets.all(24),
                          child: Text(l10n.t('draft.empty')),
                        ),
                      for (final draft in _drafts)
                        ListTile(
                          key: ValueKey('cloud-draft-${draft.id}'),
                          title: Text(
                            draft.payload.content.trim().isEmpty
                                ? l10n.t('draft.blank')
                                : draft.payload.content.trim(),
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                          ),
                          subtitle: Text(draftStatusLabel(context, draft)),
                          leading: Icon(
                            draft.payload.groupId == null
                                ? Icons.notes
                                : Icons.groups_outlined,
                          ),
                          onTap: _request != null ? null : () => _open(draft),
                          trailing: IconButton(
                            tooltip: l10n.t('draft.delete'),
                            onPressed: _request != null
                                ? null
                                : () => _remove(draft),
                            icon: const Icon(Icons.delete_outline),
                          ),
                        ),
                      if (_request != null) const LinearProgressIndicator(),
                      if (_error != null && _drafts.isNotEmpty)
                        ErrorView(error: _error!, onRetry: _load),
                      if (_cursor != null && _request == null)
                        TextButton(
                          onPressed: () => _load(more: true),
                          child: Text(l10n.t('draft.more')),
                        ),
                    ],
                  ),
                ),
        ),
      ),
    );
  }
}
