// 帖子详情页面，承载主帖聚焦展示、关联回复帖/转发帖切换、评论楼层与嵌套回复、底部悬浮评论输入框，
// 以及 B21 收藏夹归类/编辑历史、B31 帖子串、B23 AI 翻译与摘要和 AI 讨论总结等扩展能力。
// 支持全量帖子详情（`commentId == null`）与 AI 知识库引用单评论聚焦（`commentId != null`）两种模式；
// 通过 `_expired`、`_loadRevision` 与 `_relatedRevision` 隔离会话变更与快速切 Tab 引发的异步竞态。

import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../core/network/api_exception.dart';
import '../../../shared/format/relative_time.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/motion/animated_count.dart';
import '../../../shared/motion/entrance.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/routing/auth_navigation.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/app_avatar.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/glass/liquid_glass_surface.dart';
import '../../../shared/widgets/glass/liquid_glass_tokens.dart';
import '../../../shared/widgets/safe_back_button.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../../ai/presentation/ai_writing_screen.dart';
import '../../b31/presentation/b31_post_thread_sheet.dart';
import '../../ai/presentation/b23_ai_reading_sheets.dart';
import '../data/b21_bookmarks_revisions_api.dart';
import '../domain/post_draft_metadata.dart';
import '../domain/post_models.dart';
import 'b21_bookmark_collections_bar.dart';
import 'b21_post_revisions_sheet.dart';
import 'post_card.dart';
import 'post_likers_screen.dart';
import 'compose_post_screen.dart';
import 'report_dialog.dart';

/// 帖子详情页面组件。
///
/// 传入 `commentId` 时进入单条引用评论聚焦模式，隐藏关联帖列表并展示“查看全部评论”跳转入口。
class PostDetailScreen extends ConsumerStatefulWidget {
  const PostDetailScreen({
    super.key,
    required this.postId,
    this.commentId,
    this.b21EnabledOverride,
  });

  /// 目标帖子 ID。
  final int postId;

  /// 可选的聚焦评论 ID（如从 AI 知识库引用直达某条评论）。
  final int? commentId;

  /// 测试或局部覆盖 B21（收藏夹/修订历史）功能开关的可选参数。
  final bool? b21EnabledOverride;

  @override
  ConsumerState<PostDetailScreen> createState() => _PostDetailScreenState();
}

class _PostDetailScreenState extends ConsumerState<PostDetailScreen> {
  /// 当前加载完成的主帖详情模型。
  V2Post? _post;

  /// 关联帖分段栏当前是否选中“转发”（`false` 表示“回复”）。
  bool _showRetweets = false;

  /// 用户是否已显式点击过回复/转发切换标签（未点击且结果为空时不展示冗长空态提示）。
  bool _relatedSelected = false;

  /// 已加载的评论列表（单评论聚焦模式下最多含 1 条目标评论）。
  List<V2Comment> _comments = [];

  /// 关联回复帖或转发帖列表。
  List<V2Post> _relatedPosts = [];

  /// 关联帖当前已加载的页码。
  int _relatedPage = 0;

  /// 关联帖请求的代次版本号，用于丢弃快速切换回复/转发或重置前的旧响应。
  int _relatedRevision = 0;

  /// 关联帖加载中标志。
  bool _relatedPending = false;

  /// 关联帖是否还有下一页。
  bool _relatedHasNext = false;

  /// 关联帖加载失败时的异常对象。
  Object? _relatedError;

  /// 主帖首屏加载中标志。
  bool _loading = true;

  /// 评论区滚底翻页加载中标志。
  bool _loadingMore = false;

  /// 评论区首屏加载中标志。
  bool _commentsPending = false;

  /// AI 讨论总结草稿准备中标志（防止重复点击触发多次校验请求）。
  bool _summaryPending = false;

  /// 评论区首屏加载失败时的异常对象。
  Object? _commentsError;

  /// 评论区是否还有下一页。
  bool _hasNext = false;

  /// 评论区当前已加载页码。
  int _page = 1;

  /// 主帖与评论加载代次版本号，用于拦截重载或会话失效前的过期回调。
  int _loadRevision = 0;

  /// 会话切换或 API 客户端重建后置为 `true`，锁定页面并展示会话变更提示。
  bool _expired = false;

  /// 主帖加载失败时的异常对象。
  Object? _error;

  /// 解除 `tokenStoreProvider` 会话变更监听的清理回调。
  VoidCallback? _stopSession;

  /// 正在提交点赞请求的评论 ID 集合，用于单条评论级别的防连点锁定。
  final _pendingCommentLikes = <int>{};

  /// 是否正在执行评论删除确认/提交，防止并发删评冲突。
  bool _deletingComment = false;

  /// 当前底部输入框正在回复的父评论；为空表示直接评论主帖。
  V2Comment? _replyTarget;

  /// 是否正在提交新评论。
  bool _sendingComment = false;

  /// 实测底部悬浮评论输入栏高度，用于动态调整列表底部留白避免遮挡最后一条评论。
  double _composerHeight = 108;

  /// 底部评论文本输入控制器。
  final _replyController = TextEditingController();

  /// 顶部 2px 细条阅读进度值（`0.0 ~ 1.0`），通过 `ValueNotifier` 避免滚动时整页重建。
  final _readProgress = ValueNotifier<double>(0);

  /// 页面是否处于存活且会话未失效的有效状态。
  bool get _active => mounted && !_expired;

  /// B21 收藏夹与修订历史功能是否启用。
  bool get _b21Enabled =>
      widget.b21EnabledOverride ?? b21BookmarksRevisionsEnabled;

  @override
  void initState() {
    super.initState();
    final store = ref.read(tokenStoreProvider);
    _expired = store.isSessionChanging;
    // 会话或 API 实例变动时立即作废当前详情页状态，避免跨账号浏览私密帖子与评论。
    _stopSession = store.listenSessionChanges(_expire);
    ref.listenManual(postsApiProvider, (previous, next) {
      if (!identical(previous, next)) _expire();
    });
    // 登录态改变时同步加载或清空仅登录可见的关联帖列表。
    ref.listenManual(
      authSessionProvider.select((session) => session.isAuthenticated),
      (_, signedIn) {
        if (!_active) return;
        if (signedIn) {
          _loadRelatedPosts(reset: true);
        } else {
          _relatedRevision++;
          setState(() {
            _relatedPosts = [];
            _relatedPage = 0;
            _relatedError = null;
            _relatedPending = false;
            _relatedHasNext = false;
          });
        }
      },
    );
    _load();
  }

  @override
  void dispose() {
    _stopSession?.call();
    _replyController.dispose();
    _readProgress.dispose();
    super.dispose();
  }

  /// 标记当前详情页已失效并清空主帖、评论、关联帖及输入草稿。
  void _expire() {
    if (!_active) return;
    _replyController.clear();
    setState(() {
      _expired = true;
      _post = null;
      _comments = [];
      _relatedPosts = [];
      _replyTarget = null;
      _error = null;
    });
  }

  /// 主帖被删除后退出详情页：可出栈时回传已删 `postId` 供上游列表即时移除，否则跳回首页。
  void _leaveDeletedPost() {
    if (!_active) return;
    if (context.canPop()) {
      context.pop(widget.postId);
    } else {
      context.go('/feed');
    }
  }

  /// 发起 AI 讨论总结：仅限公开帖子且非单评论模式，先回源校验最新主帖与可见评论再跳转 AI 写作页。
  Future<void> _openDiscussionSummary() async {
    final post = _post;
    if (!_active ||
        post == null ||
        post.postId != widget.postId ||
        post.visibility != 'public' ||
        _summaryPending ||
        widget.commentId != null ||
        !requireAuthenticatedAction(context, ref)) {
      return;
    }
    final store = ref.read(tokenStoreProvider);
    final revision = store.revision;
    final load = _loadRevision;
    final api = ref.read(postsApiProvider);
    // 校验帖子来源、加载代次、登录会话与 API 实例未发生变化。
    bool sameSource() =>
        _active &&
        _loadRevision == load &&
        widget.postId == post.postId &&
        widget.commentId == null &&
        !store.isSessionChanging &&
        store.revision == revision &&
        identical(api, ref.read(postsApiProvider));
    bool current() => sameSource() && ModalRoute.of(context)?.isCurrent == true;
    if (!current()) return;
    final seen = _comments
        .where((comment) => comment.postId == post.postId)
        .map((comment) => comment.commentId)
        .toSet();
    setState(() => _summaryPending = true);
    try {
      // 仅纳入当前页已见且回源校验仍存在的首屏评论，避免把已删除评论带入 AI 摘要上下文。
      final confirmed = seen.isEmpty
          ? const <V2Comment>[]
          : (await api.getComments(post.postId, page: 1, size: 20)).items
                .where(
                  (comment) =>
                      comment.postId == post.postId &&
                      seen.remove(comment.commentId),
                )
                .toList();
      if (!current()) return;
      final updated = await api.getPost(post.postId);
      if (!current()) return;
      final draft = updated.postId == post.postId
          ? discussionSummaryDraft(updated, confirmed)
          : '';
      if (draft.isEmpty) {
        throw const FormatException('Post discussion is unavailable');
      }
      Navigator.of(context).push<void>(
        MaterialPageRoute<void>(
          builder: (_) =>
              AiWritingScreen(initialDiscussion: sameSource() ? draft : null),
        ),
      );
    } catch (_) {
      if (!current()) return;
      final message = AppLocalizations.of(
        context,
      ).t('ai.writing.summary_unavailable');
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(message)));
    } finally {
      if (mounted) setState(() => _summaryPending = false);
    }
  }

  /// 加载主帖详情并在成功后拉取关联帖与评论区。
  Future<void> _load() async {
    if (!_active) return;
    final revision = ++_loadRevision;
    bool valid() => _active && revision == _loadRevision;
    setState(() {
      _loading = true;
      _error = null;
      _comments = [];
      _commentsPending = false;
      _commentsError = null;
      _page = 1;
      _hasNext = false;
      _loadingMore = false;
    });
    try {
      final post = await ref.read(postsApiProvider).getPost(widget.postId);
      if (!valid()) return;
      setState(() {
        _post = post;
        _loading = false;
      });
      _loadRelatedPosts(reset: true);
      await _loadComments();
    } catch (e) {
      if (!valid()) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  /// 加载评论区首屏：单评论模式仅拉取 `widget.commentId` 指定评论，常规模式分页拉取前 20 条。
  Future<void> _loadComments() async {
    if (!_active || _commentsPending || _post == null) return;
    final revision = _loadRevision;
    bool valid() => _active && revision == _loadRevision;
    setState(() {
      _commentsPending = true;
      _commentsError = null;
    });
    try {
      final api = ref.read(postsApiProvider);
      final commentId = widget.commentId;
      final page = commentId == null
          ? await api.getComments(widget.postId, page: 1, size: 20)
          : null;
      final comment = commentId == null
          ? null
          : await api.getComment(widget.postId, commentId);
      if (!valid()) return;
      setState(() {
        _comments = page?.items ?? [if (comment != null) comment];
        _page = 1;
        _hasNext = page?.hasNext ?? false;
        _commentsPending = false;
      });
    } catch (e) {
      if (!valid()) return;
      setState(() {
        _commentsError = e;
        _commentsPending = false;
      });
    }
  }

  /// 滚底触发加载下一页评论，失败时保留已展示评论并弹出错误提示。
  Future<void> _loadMore() async {
    if (!_active || _loadingMore || !_hasNext || _loading) return;
    final revision = _loadRevision;
    bool valid() => _active && revision == _loadRevision;
    setState(() => _loadingMore = true);
    try {
      final next = _page + 1;
      final page = await ref
          .read(postsApiProvider)
          .getComments(widget.postId, page: next, size: 20);
      if (!valid()) return;
      setState(() {
        _comments = [..._comments, ...page.items];
        _page = next;
        _hasNext = page.hasNext;
        _loadingMore = false;
      });
    } catch (e) {
      if (!valid()) return;
      setState(() => _loadingMore = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  /// 按当前分段加载关联回复帖或转发帖；通过 `_relatedRevision` 隔离切 Tab 并发并按归属 ID 与 `postId` 过滤去重。
  Future<void> _loadRelatedPosts({bool reset = false}) async {
    if (!_active ||
        widget.commentId != null ||
        _post == null ||
        !ref.read(authSessionProvider).isAuthenticated ||
        (!reset && (_relatedPending || !_relatedHasNext))) {
      return;
    }
    final revision = ++_relatedRevision;
    final retweets = _showRetweets;
    bool valid() => _active && revision == _relatedRevision;
    final page = reset ? 1 : _relatedPage + 1;
    setState(() {
      _relatedPending = true;
      _relatedError = null;
      if (reset) {
        _relatedPosts = [];
        _relatedPage = 0;
        _relatedHasNext = false;
      }
    });
    try {
      final api = ref.read(postsApiProvider);
      final result = await (retweets
          ? api.getRetweets(widget.postId, page: page, size: 10)
          : api.getReplies(
              widget.postId,
              page: page,
              size: 10,
              sort: 'oldest',
            ));
      if (!valid()) return;
      final seen = <int>{
        if (!reset) ..._relatedPosts.map((post) => post.postId),
      };
      setState(() {
        _relatedPosts = [
          if (!reset) ..._relatedPosts,
          // 防御性校验每条结果确属当前主帖的转发或回复，并去重防止翻页漂移重复。
          for (final post in result.items)
            if ((retweets ? post.repostOfPostId : post.replyToPostId) ==
                    widget.postId &&
                seen.add(post.postId))
              post,
        ];
        _relatedPage = page;
        _relatedHasNext = result.hasNext;
      });
    } catch (error) {
      if (valid()) setState(() => _relatedError = error);
    } finally {
      if (valid()) setState(() => _relatedPending = false);
    }
  }

  /// 切换关联帖分段（回复 / 转发）并重置加载第 1 页。
  void _selectRelatedPosts({required bool retweets}) {
    if (!_active || (_relatedSelected && _showRetweets == retweets)) return;
    setState(() {
      _relatedSelected = true;
      _showRetweets = retweets;
    });
    _loadRelatedPosts(reset: true);
  }

  /// 提交评论或二级回复；常规模式下前置插入列表，单评论聚焦模式下仅弹出成功提示不破坏单条聚焦视图。
  Future<void> _submitReply() async {
    if (!_active ||
        _sendingComment ||
        !requireAuthenticatedAction(context, ref)) {
      return;
    }
    final text = _replyController.text.trim();
    if (text.isEmpty) return;
    final parent = _replyTarget;
    final revision = _loadRevision;
    bool valid() => _active && revision == _loadRevision;
    setState(() => _sendingComment = true);
    try {
      final comment = await ref
          .read(postsApiProvider)
          .createComment(
            postId: widget.postId,
            content: text,
            parentCommentId: parent?.commentId,
          );
      if (!valid()) return;
      setState(() {
        if (widget.commentId == null) _comments.insert(0, comment);
        _replyTarget = null;
        _replyController.clear();
      });
      if (widget.commentId != null) {
        final l10n = AppLocalizations.of(context);
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(l10n.t('post.comment.reply_sent'))),
        );
      }
    } catch (e) {
      if (!valid()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (_active) setState(() => _sendingComment = false);
    }
  }

  /// 设置底部输入框当前回复的目标评论。
  void _replyToComment(V2Comment comment) {
    if (!_active ||
        _sendingComment ||
        !requireAuthenticatedAction(context, ref)) {
      return;
    }
    setState(() => _replyTarget = comment);
  }

  /// 二次确认后删除评论；若服务端返回 404 说明此前已被删除，同样将其从本地列表剔除。
  Future<void> _deleteComment(V2Comment comment) async {
    if (!_active ||
        _deletingComment ||
        !comment.canDelete ||
        !requireAuthenticatedAction(context, ref)) {
      return;
    }
    final revision = _loadRevision;
    bool valid() => _active && revision == _loadRevision;
    final l10n = AppLocalizations.of(context);
    setState(() => _deletingComment = true);
    try {
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (dialogContext) => AlertDialog(
          title: Text(l10n.t('post.comment.delete_title')),
          content: Text(l10n.t('post.comment.delete_body')),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(dialogContext, false),
              child: Text(l10n.t('common.cancel')),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(dialogContext, true),
              child: Text(l10n.t('common.delete')),
            ),
          ],
        ),
      );
      if (confirmed != true || !valid()) return;
      await ref.read(postsApiProvider).deleteComment(comment.commentId);
      if (valid()) _removeComment(comment.commentId);
    } catch (error) {
      if (!valid()) return;
      if (error is ApiException && error.isNotFound) {
        _removeComment(comment.commentId);
      }
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(ErrorView.describe(context, error))),
      );
    } finally {
      if (_active) setState(() => _deletingComment = false);
    }
  }

  /// 从本地评论列表中移除指定 `id` 的评论。
  void _removeComment(int id) {
    setState(() {
      _comments = _comments
          .where((comment) => comment.commentId != id)
          .toList();
    });
  }

  /// 切换单条评论的点赞状态；以评论 ID 粒度加锁防连点，遇 404 同步移除已删评论。
  Future<void> _toggleCommentLike(V2Comment comment) async {
    final id = comment.commentId;
    if (!_active ||
        _pendingCommentLikes.contains(id) ||
        !requireAuthenticatedAction(context, ref)) {
      return;
    }
    final revision = _loadRevision;
    bool valid() => _active && revision == _loadRevision;
    setState(() => _pendingCommentLikes.add(id));
    try {
      final api = ref.read(postsApiProvider);
      final state = await (comment.isLiked
          ? api.unlikeComment(id)
          : api.likeComment(id));
      if (!valid()) return;
      setState(() {
        _comments = [
          for (final item in _comments)
            if (item.commentId == id) item.withLikeState(state) else item,
        ];
      });
    } catch (e) {
      if (!valid()) return;
      if (e is ApiException && e.isNotFound) {
        _removeComment(id);
      }
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (_active) setState(() => _pendingCommentLikes.remove(id));
    }
  }

  /// 打开发帖编辑器撰写对当前主帖的回复帖，发布成功后重置刷新关联回复列表。
  Future<void> _openCompose() async {
    if (!_active || !requireAuthenticatedAction(context, ref)) return;
    final created = await Navigator.of(context).push<V2Post>(
      MaterialPageRoute(
        builder: (_) => ComposePostScreen(replyToPostId: widget.postId),
      ),
    );
    if (created != null && _active) _loadRelatedPosts(reset: true);
  }

  @override
  Widget build(BuildContext context) {
    final signedIn = ref.watch(
      authSessionProvider.select((session) => session.isAuthenticated),
    );
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final topInset = kToolbarHeight + MediaQuery.paddingOf(context).top;
    final bottomInset = MediaQuery.paddingOf(context).bottom;
    // 评论加载完成且无错时展示底部悬浮输入框；单评论聚焦模式仅在点击回复目标后才显示输入框。
    final showComposer =
        !_commentsPending &&
        _commentsError == null &&
        (widget.commentId == null || _replyTarget != null);
    final showRelatedPosts = signedIn && widget.commentId == null;
    return Scaffold(
      backgroundColor: social.surfaceBase,
      extendBodyBehindAppBar: true,
      resizeToAvoidBottomInset: false,
      appBar: LiquidGlassAppBar(
        leading: const SafeBackButton(),
        title: Text(l10n.t('post.title')),
        // B21 启用且已登录时，在顶栏挂载“收藏夹归类”与“编辑修订历史”快捷入口。
        actions: _b21Enabled &&
                signedIn &&
                _post != null &&
                _post!.postId == widget.postId
            ? [
                IconButton(
                  key: const Key('b21-open-collections-button'),
                  tooltip: l10n.t('b21.collections.picker_button'),
                  icon: const Icon(Icons.create_new_folder_outlined),
                  onPressed: () {
                    final post = _post;
                    if (!_active || post == null) return;
                    showB21CollectionPickerSheet(
                      context: context,
                      postId: post.postId,
                      onBookmarkStateChanged: (bookmarked) {
                        if (!_active || bookmarked == null || _post == null) {
                          return;
                        }
                        setState(() {
                          _post = _post!.copyWith(
                            viewerState: _post!.viewerState.copyWith(
                              isBookmarked: bookmarked,
                            ),
                          );
                        });
                      },
                    );
                  },
                ),
                IconButton(
                  key: const Key('b21-open-revisions-button'),
                  tooltip: l10n.t('b21.revisions.button'),
                  icon: const Icon(Icons.history_rounded),
                  onPressed: () {
                    final post = _post;
                    if (!_active || post == null) return;
                    showB21PostRevisionsSheet(
                      context: context,
                      postId: post.postId,
                    );
                  },
                ),
              ]
            : null,
      ),
      body: _expired
          ? Center(child: Text(l10n.t('visibility.sessionChanged')))
          : _loading
          ? const LoadingView()
          : _error != null
          ? ErrorView(error: _error!, onRetry: _load)
          : _post == null
          ? EmptyView(message: l10n.t('feed.empty'))
          : Align(
              alignment: Alignment.topCenter,
              child: ConstrainedBox(
                constraints: const BoxConstraints(
                  maxWidth: AppBreakpoints.contentMaxWidth,
                ),
                child: AnimatedPadding(
                  duration: AppMotion.resolve(context, AppMotion.glide),
                  curve: AppMotion.glideCurve,
                  padding: EdgeInsets.only(
                    bottom: MediaQuery.viewInsetsOf(context).bottom,
                  ),
                  child: Stack(
                    fit: StackFit.expand,
                    children: [
                      NotificationListener<ScrollNotification>(
                        onNotification: (n) {
                          if (n.depth == 0 && n.metrics.axis == Axis.vertical) {
                            // 内容可滚动高度超过 160px 时按比例更新顶部阅读进度，采用 0.004 阈值降低无意义重绘。
                            final maxExtent = n.metrics.maxScrollExtent;
                            final next = maxExtent > 160
                                ? (n.metrics.pixels / maxExtent).clamp(0.0, 1.0)
                                : 0.0;
                            if ((next - _readProgress.value).abs() > 0.004) {
                              _readProgress.value = next;
                            }
                          }
                          if (n.metrics.pixels >=
                              n.metrics.maxScrollExtent - 200) {
                            _loadMore();
                          }
                          return false;
                        },
                        child: CustomScrollView(
                          slivers: [
                            PinnedHeaderSliver(
                              child: SizedBox(height: topInset),
                            ),
                            // 单评论聚焦模式下提供返回全量帖子详情的快捷按钮。
                            if (widget.commentId != null)
                              SliverToBoxAdapter(
                                child: TextButton(
                                  onPressed: () => context.replace(
                                    '/posts/${widget.postId}',
                                  ),
                                  child: Text(
                                    l10n.t('ai.knowledge.all_comments'),
                                  ),
                                ),
                              ),
                            // 主帖聚焦卡片及登录态扩展操作芯片（写回复帖、AI 总结、B31 串、B23 翻译/摘要）。
                            SliverPadding(
                              padding: const EdgeInsets.fromLTRB(16, 12, 16, 0),
                              sliver: SliverToBoxAdapter(
                                child: Builder(
                                  builder: (context) {
                                    final card = PostCard(
                                      post: _post!,
                                      focused: true,
                                      avatarHeroTag:
                                          'avatar-${_post!.postId}-${_post!.author.userId}',
                                      onOpenLikers:
                                          signedIn &&
                                              _post!.postId == widget.postId
                                          ? () => Navigator.of(context)
                                                .push<void>(
                                                  MaterialPageRoute<void>(
                                                    builder: (_) =>
                                                        PostLikersScreen(
                                                          postId: widget.postId,
                                                        ),
                                                  ),
                                                )
                                          : null,
                                      onRetweeted: () {
                                        if (_showRetweets) {
                                          _loadRelatedPosts(reset: true);
                                        }
                                      },
                                      onChanged: (p) {
                                        if (_active) setState(() => _post = p);
                                      },
                                      onDeleted: _leaveDeletedPost,
                                      onReport: () {
                                        final post = _post;
                                        if (!_active || post == null) return;
                                        showReportDialog(
                                          context,
                                          ref,
                                          targetType: 'post',
                                          targetId: post.postId,
                                        );
                                      },
                                    );
                                    if (!signedIn ||
                                        _post!.postId != widget.postId) {
                                      return card;
                                    }
                                    return Column(
                                      crossAxisAlignment:
                                          CrossAxisAlignment.start,
                                      children: [
                                        card,
                                        if (showRelatedPosts)
                                          Padding(
                                            padding: const EdgeInsets.only(
                                              top: 10,
                                            ),
                                            child: Wrap(
                                              spacing: 8,
                                              runSpacing: 8,
                                              children: [
                                                ActionChip(
                                                  backgroundColor:
                                                      scheme.surfaceContainer,
                                                  side: BorderSide.none,
                                                  shape: RoundedRectangleBorder(
                                                    borderRadius:
                                                        BorderRadius.circular(
                                                          AppRadius.inner,
                                                        ),
                                                  ),
                                                  avatar: Icon(
                                                    Icons.reply_rounded,
                                                    size: 16,
                                                    color: scheme.primary,
                                                  ),
                                                  label: Text(
                                                    l10n.t(
                                                      'post.replies.write',
                                                    ),
                                                    style: theme
                                                        .textTheme
                                                        .labelMedium
                                                        ?.copyWith(
                                                          fontWeight:
                                                              FontWeight.w600,
                                                        ),
                                                  ),
                                                  onPressed: _openCompose,
                                                ),
                                                if (_post!.visibility ==
                                                        'public' &&
                                                    _post!.content
                                                        .trim()
                                                        .isNotEmpty)
                                                  ActionChip(
                                                    backgroundColor:
                                                        scheme.surfaceContainer,
                                                    side: BorderSide.none,
                                                    shape: RoundedRectangleBorder(
                                                      borderRadius:
                                                          BorderRadius.circular(
                                                            AppRadius.inner,
                                                          ),
                                                    ),
                                                    avatar: Icon(
                                                      Icons.auto_awesome,
                                                      size: 16,
                                                      color: scheme.primary,
                                                    ),
                                                    label: Text(
                                                      l10n.t(
                                                        _summaryPending
                                                            ? 'common.loading'
                                                            : 'ai.writing.summarize_post',
                                                      ),
                                                      style: theme
                                                          .textTheme
                                                          .labelMedium
                                                          ?.copyWith(
                                                            fontWeight:
                                                                FontWeight.w600,
                                                          ),
                                                    ),
                                                    onPressed: _summaryPending
                                                        ? null
                                                        : _openDiscussionSummary,
                                                  ),
                                                if (ref.watch(
                                                  b31ClientEnabledProvider,
                                                ))
                                                  ActionChip(
                                                    key: const Key(
                                                      'b31-post-thread',
                                                    ),
                                                    backgroundColor:
                                                        scheme.surfaceContainer,
                                                    side: BorderSide.none,
                                                    shape: RoundedRectangleBorder(
                                                      borderRadius:
                                                          BorderRadius.circular(
                                                            AppRadius.inner,
                                                          ),
                                                    ),
                                                    avatar: Icon(
                                                      Icons.view_agenda_outlined,
                                                      size: 16,
                                                      color: scheme.primary,
                                                    ),
                                                    label: Text(
                                                      l10n.t(
                                                        'b31.thread.view_action',
                                                      ),
                                                      style: theme
                                                          .textTheme
                                                          .labelMedium
                                                          ?.copyWith(
                                                            fontWeight:
                                                                FontWeight.w600,
                                                          ),
                                                    ),
                                                    onPressed: () =>
                                                        showB31PostThreadViewerSheet(
                                                          context: context,
                                                          postId: _post!.postId,
                                                        ),
                                                  ),
                                                if (ref.watch(
                                                      b23AiReadingEnabledProvider,
                                                    ) &&
                                                    _post!.content
                                                        .trim()
                                                        .isNotEmpty)
                                                  ActionChip(
                                                    key: const Key(
                                                      'b23-post-translate',
                                                    ),
                                                    backgroundColor:
                                                        scheme.surfaceContainer,
                                                    side: BorderSide.none,
                                                    shape: RoundedRectangleBorder(
                                                      borderRadius:
                                                          BorderRadius.circular(
                                                            AppRadius.inner,
                                                          ),
                                                    ),
                                                    avatar: Icon(
                                                      Icons.translate_rounded,
                                                      size: 16,
                                                      color: scheme.primary,
                                                    ),
                                                    label: Text(
                                                      l10n.t(
                                                        'b23.translate.button',
                                                      ),
                                                      style: theme
                                                          .textTheme
                                                          .labelMedium
                                                          ?.copyWith(
                                                            fontWeight:
                                                                FontWeight.w600,
                                                          ),
                                                    ),
                                                    onPressed: () =>
                                                        showB23TranslateSheet(
                                                          context: context,
                                                          text: _post!.content,
                                                        ),
                                                  ),
                                                if (ref.watch(
                                                  b23AiReadingEnabledProvider,
                                                ))
                                                  ActionChip(
                                                    key: const Key(
                                                      'b23-post-summary',
                                                    ),
                                                    backgroundColor:
                                                        scheme.surfaceContainer,
                                                    side: BorderSide.none,
                                                    shape: RoundedRectangleBorder(
                                                      borderRadius:
                                                          BorderRadius.circular(
                                                            AppRadius.inner,
                                                          ),
                                                    ),
                                                    avatar: Icon(
                                                      Icons.summarize_outlined,
                                                      size: 16,
                                                      color: scheme.primary,
                                                    ),
                                                    label: Text(
                                                      l10n.t(
                                                        'b23.post_summary.button',
                                                      ),
                                                      style: theme
                                                          .textTheme
                                                          .labelMedium
                                                          ?.copyWith(
                                                            fontWeight:
                                                                FontWeight.w600,
                                                          ),
                                                    ),
                                                    onPressed: () =>
                                                        showB23PostSummarySheet(
                                                          context: context,
                                                          postId: _post!.postId,
                                                        ),
                                                  ),
                                              ],
                                            ),
                                          ),
                                      ],
                                    );
                                  },
                                ),
                              ),
                            ),
                            // 吸顶的“回复 / 转发”关联帖分段栏与结果列表（仅已登录且全量模式显示）。
                            if (showRelatedPosts)
                              SliverPersistentHeader(
                                pinned: true,
                                delegate: _RelatedTabsDelegate(
                                  showRetweets: _showRetweets,
                                  repliesLabel: l10n.t('post.replies.title'),
                                  repostsLabel: l10n.t('post.reposts.title'),
                                  onSelect: _selectRelatedPosts,
                                ),
                              ),
                            if (showRelatedPosts)
                              SliverPadding(
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 16,
                                ),
                                sliver: SliverList.builder(
                                  itemCount: _relatedPosts.length + 1,
                                  itemBuilder: (context, index) {
                                    if (index == _relatedPosts.length) {
                                      return _relatedFooter(l10n);
                                    }
                                    final reply = _relatedPosts[index];
                                    return Padding(
                                      key: ValueKey(reply.postId),
                                      padding: const EdgeInsets.only(
                                        bottom: 10,
                                      ),
                                      child: PostCard(
                                        post: reply,
                                        onChanged: (updated) {
                                          if (!_active) return;
                                          setState(() {
                                            _relatedPosts = [
                                              for (final post in _relatedPosts)
                                                if (post.postId ==
                                                    updated.postId)
                                                  updated
                                                else
                                                  post,
                                            ];
                                          });
                                        },
                                        onDeleted: () {
                                          if (_active) {
                                            _loadRelatedPosts(reset: true);
                                          }
                                        },
                                        onReport: () {
                                          if (!_active) return;
                                          showReportDialog(
                                            context,
                                            ref,
                                            targetType: 'post',
                                            targetId: reply.postId,
                                          );
                                        },
                                      ),
                                    );
                                  },
                                ),
                              ),
                            // 评论区主列表：首项为评论标题与计数，其后依次处理加载/错误/空态与楼层卡片。
                            SliverPadding(
                              padding: const EdgeInsets.fromLTRB(16, 0, 16, 20),
                              sliver: SliverList.builder(
                                itemCount:
                                    1 +
                                    (_comments.isEmpty
                                        ? (_hasNext ? 0 : 1)
                                        : _comments.length) +
                                    (_hasNext ? 1 : 0),
                                itemBuilder: (context, index) {
                                  if (index == 0) {
                                    return Padding(
                                      padding: const EdgeInsets.fromLTRB(
                                        4,
                                        14,
                                        4,
                                        8,
                                      ),
                                      child: Row(
                                        children: [
                                          Text(
                                            l10n.t('post.stats.comments'),
                                            style: theme.textTheme.labelLarge
                                                ?.copyWith(
                                                  fontSize: 13,
                                                  fontWeight: FontWeight.w600,
                                                  color:
                                                      scheme.onSurfaceVariant,
                                                ),
                                          ),
                                          if (_comments.isNotEmpty) ...[
                                            const SizedBox(width: 6),
                                            Text(
                                              '· ${_comments.length}',
                                              style: theme.textTheme.labelMedium
                                                  ?.copyWith(
                                                    color: social.inkTertiary,
                                                  ),
                                            ),
                                          ],
                                        ],
                                      ),
                                    );
                                  }

                                  if (_commentsPending) {
                                    return const Padding(
                                      padding: EdgeInsets.all(24),
                                      child: Center(
                                        child: CircularProgressIndicator(),
                                      ),
                                    );
                                  }
                                  if (_commentsError case final error?) {
                                    return ErrorView(
                                      error: error,
                                      onRetry: _loadComments,
                                    );
                                  }
                                  if (_comments.isEmpty) {
                                    if (!_hasNext) {
                                      return Padding(
                                        padding: const EdgeInsets.all(24),
                                        child: EmptyView(
                                          message: l10n.t(
                                            widget.commentId == null
                                                ? 'post.comments.empty'
                                                : 'ai.knowledge.cited_comment_missing',
                                          ),
                                        ),
                                      );
                                    }
                                    return const Padding(
                                      padding: EdgeInsets.all(24),
                                      child: Center(
                                        child: CircularProgressIndicator(),
                                      ),
                                    );
                                  }

                                  final contentIndex = index - 1;
                                  if (contentIndex < _comments.length) {
                                    final c = _comments[contentIndex];
                                    final tile = _CommentTile(
                                      comment: c,
                                      isNestedReply: c.parentCommentId != null,
                                      onReply: _sendingComment
                                          ? null
                                          : () => _replyToComment(c),
                                      onLike:
                                          _pendingCommentLikes.contains(
                                            c.commentId,
                                          )
                                          ? null
                                          : () => _toggleCommentLike(c),
                                      canDelete: c.canDelete,
                                      onDelete: c.canDelete && !_deletingComment
                                          ? () => _deleteComment(c)
                                          : null,
                                    );
                                    if (contentIndex < 8) {
                                      return StaggeredEntrance(
                                        index: contentIndex,
                                        child: tile,
                                      );
                                    }
                                    return tile;
                                  }

                                  return const Padding(
                                    padding: EdgeInsets.all(24),
                                    child: Center(
                                      child: CircularProgressIndicator(),
                                    ),
                                  );
                                },
                              ),
                            ),
                            // 底部安全留白：根据实测的悬浮输入栏高度预留空间，防止末条评论被遮挡。
                            SliverPadding(
                              padding: EdgeInsets.only(
                                bottom: showComposer
                                    ? math.max(
                                        108 + bottomInset,
                                        _composerHeight,
                                      )
                                    : bottomInset,
                              ),
                            ),
                          ],
                        ),
                      ),
                      // 顶栏下沿 2px 细条阅读进度指示器。
                      Positioned(
                        top: topInset,
                        left: 0,
                        right: 0,
                        child: IgnorePointer(
                          child: ValueListenableBuilder<double>(
                            valueListenable: _readProgress,
                            builder: (context, value, _) {
                              if (value <= 0.01) {
                                return const SizedBox.shrink();
                              }
                              return SizedBox(
                                height: 2,
                                child: FractionallySizedBox(
                                  alignment: Alignment.centerLeft,
                                  widthFactor: value,
                                  child: ColoredBox(
                                    color: scheme.primary.withValues(
                                      alpha: 0.85,
                                    ),
                                  ),
                                ),
                              );
                            },
                          ),
                        ),
                      ),
                      // 底部液态玻璃悬浮评论输入框，支持嵌套回复目标栏与高度实测回调。
                      if (showComposer)
                        Align(
                          alignment: Alignment.bottomCenter,
                          child: measureGlassOverlay(
                            SafeArea(
                              top: false,
                              child: LiquidGlassSurface(
                                preset: LiquidGlassPreset.floatingIsland,
                                borderRadius: BorderRadius.circular(
                                  AppRadius.canvas,
                                ),
                                margin: const EdgeInsets.fromLTRB(
                                  12,
                                  6,
                                  12,
                                  12,
                                ),
                                padding: const EdgeInsets.fromLTRB(
                                  14,
                                  10,
                                  10,
                                  10,
                                ),
                                child: Column(
                                  mainAxisSize: MainAxisSize.min,
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    if (_replyTarget != null)
                                      Padding(
                                        padding: const EdgeInsets.only(
                                          bottom: 6,
                                        ),
                                        child: Row(
                                          children: [
                                            Expanded(
                                              child: Text(
                                                '${l10n.t('chat.replying_to')} @${_replyTarget!.author.username}',
                                                style: theme
                                                    .textTheme
                                                    .labelMedium
                                                    ?.copyWith(
                                                      color: scheme.primary,
                                                      fontWeight:
                                                          FontWeight.w600,
                                                    ),
                                                maxLines: 1,
                                                overflow: TextOverflow.ellipsis,
                                              ),
                                            ),
                                            IconButton(
                                              onPressed: _sendingComment
                                                  ? null
                                                  : () => setState(
                                                      () => _replyTarget = null,
                                                    ),
                                              tooltip: l10n.t('common.cancel'),
                                              visualDensity:
                                                  VisualDensity.compact,
                                              icon: const Icon(
                                                Icons.close,
                                                size: 16,
                                              ),
                                            ),
                                          ],
                                        ),
                                      ),
                                    AnimatedSize(
                                      duration: AppMotion.resolve(
                                        context,
                                        AppMotion.glide,
                                      ),
                                      curve: AppMotion.glideCurve,
                                      child: Row(
                                        crossAxisAlignment:
                                            CrossAxisAlignment.end,
                                        children: [
                                          Expanded(
                                            child: TextField(
                                              controller: _replyController,
                                              enabled: !_sendingComment,
                                              minLines: 1,
                                              maxLines: 5,
                                              decoration: InputDecoration(
                                                hintText: l10n.t(
                                                  'post.reply_placeholder',
                                                ),
                                                isDense: true,
                                                filled: false,
                                                contentPadding:
                                                    const EdgeInsets.symmetric(
                                                      horizontal: 4,
                                                      vertical: 8,
                                                    ),
                                                border: InputBorder.none,
                                                enabledBorder: InputBorder.none,
                                                focusedBorder: InputBorder.none,
                                              ),
                                              textInputAction:
                                                  TextInputAction.send,
                                              onSubmitted: (_) =>
                                                  _submitReply(),
                                            ),
                                          ),
                                          const SizedBox(width: 8),
                                          ValueListenableBuilder<
                                            TextEditingValue
                                          >(
                                            valueListenable: _replyController,
                                            builder: (context, value, _) {
                                              final hasText = value.text
                                                  .trim()
                                                  .isNotEmpty;
                                              return AnimatedScale(
                                                scale: hasText ? 1.0 : 0.92,
                                                duration: AppMotion.resolve(
                                                  context,
                                                  AppMotion.micro,
                                                ),
                                                curve: AppMotion.glideCurve,
                                                child: IconButton.filled(
                                                  onPressed:
                                                      _sendingComment ||
                                                          !hasText
                                                      ? null
                                                      : _submitReply,
                                                  tooltip: l10n.t(
                                                    'common.post',
                                                  ),
                                                  style: IconButton.styleFrom(
                                                    fixedSize: const Size(
                                                      38,
                                                      38,
                                                    ),
                                                  ),
                                                  icon: const Icon(
                                                    Icons.send_rounded,
                                                    size: 18,
                                                  ),
                                                ),
                                              );
                                            },
                                          ),
                                        ],
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                            ),
                            (height) {
                              if (_composerHeight != height) {
                                setState(() => _composerHeight = height);
                              }
                            },
                          ),
                        ),
                    ],
                  ),
                ),
              ),
            ),
    );
  }

  /// 构建关联帖列表底部尾项：依次处理加载指示器、错误重试、加载更多及用户显式切栏后的空态文案。
  Widget _relatedFooter(AppLocalizations l10n) {
    if (_relatedPending) {
      return const Padding(
        padding: EdgeInsets.all(16),
        child: Center(child: CircularProgressIndicator()),
      );
    }
    final error = _relatedError;
    if (error != null) {
      return Padding(
        padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 8),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(ErrorView.describe(context, error)),
            TextButton(
              onPressed: () => _loadRelatedPosts(reset: !_relatedHasNext),
              child: Text(l10n.t('common.retry')),
            ),
          ],
        ),
      );
    }
    if (_relatedHasNext) {
      return TextButton(
        onPressed: _loadRelatedPosts,
        child: Text(
          l10n.t(_showRetweets ? 'post.reposts.more' : 'post.replies.more'),
        ),
      );
    }
    if (_relatedPosts.isEmpty && !_relatedSelected) {
      return const SizedBox.shrink();
    }
    return _relatedPosts.isEmpty
        ? Padding(
            padding: const EdgeInsets.fromLTRB(4, 2, 4, 12),
            child: Text(
              l10n.t(
                _showRetweets ? 'post.reposts.empty' : 'post.replies.empty',
              ),
              style: Theme.of(context).textTheme.bodySmall?.copyWith(
                color: SocialColors.of(context).inkTertiary,
              ),
            ),
          )
        : const SizedBox.shrink();
  }
}

/// 帖子详情页单条评论卡片组件。
///
/// 当 `isNestedReply` 为 `true` 时，在左侧追加缩进与竖向线程连接线以表达楼中楼回复层级。
class _CommentTile extends StatelessWidget {
  const _CommentTile({
    required this.comment,
    this.isNestedReply = false,
    this.onLike,
    this.onReply,
    required this.canDelete,
    this.onDelete,
  });

  /// 评论数据实体。
  final V2Comment comment;

  /// 是否作为二级嵌套回复渲染左侧引导竖线。
  final bool isNestedReply;

  /// 点赞/取消点赞回调；为空时表示正在提交中。
  final VoidCallback? onLike;

  /// 点击回复图标选中本评论为回复目标的回调。
  final VoidCallback? onReply;

  /// 点击删除图标触发删除确认的回调。
  final VoidCallback? onDelete;

  /// 当前查看者是否拥有删除该评论的权限。
  final bool canDelete;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final l10n = AppLocalizations.of(context);
    final displayName = comment.author.displayName.isEmpty
        ? comment.author.username
        : comment.author.displayName;
    final locale = Localizations.localeOf(context);

    final card = SurfaceCard(
      radius: AppRadius.card,
      padding: const EdgeInsets.fromLTRB(16, 14, 12, 12),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          AppAvatar(
            url: comment.author.avatarUrl,
            size: 36,
            name: displayName,
            seed: comment.author.userId,
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Flexible(
                      child: Text(
                        displayName,
                        style: theme.textTheme.titleSmall?.copyWith(
                          fontWeight: FontWeight.w600,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    const SizedBox(width: 6),
                    Flexible(
                      child: Text(
                        '@${comment.author.username}',
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: social.inkTertiary,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    Text(
                      ' · ',
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: social.inkTertiary,
                      ),
                    ),
                    Tooltip(
                      message: formatFullTimestamp(
                        comment.createdAt,
                        locale: locale,
                      ),
                      child: Text(
                        formatRelativeTime(comment.createdAt, locale: locale),
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: social.inkTertiary,
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 6),
                Text(
                  comment.content,
                  style: theme.textTheme.bodyMedium?.copyWith(height: 1.60),
                ),
                const SizedBox(height: 6),
                Wrap(
                  spacing: 6,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    Tooltip(
                      message: l10n.t(
                        comment.isLiked ? 'common.unlike' : 'common.like',
                      ),
                      child: InkWell(
                        borderRadius: BorderRadius.circular(999),
                        onTap: onLike,
                        child: Padding(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 6,
                            vertical: 4,
                          ),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Icon(
                                comment.isLiked
                                    ? Icons.favorite
                                    : Icons.favorite_border,
                                size: 17,
                                color: comment.isLiked
                                    ? social.like
                                    : scheme.onSurfaceVariant,
                              ),
                              if (comment.likesCount > 0) ...[
                                const SizedBox(width: 4),
                                AnimatedCount(
                                  count: comment.likesCount,
                                  hideZero: true,
                                  style: theme.textTheme.labelMedium?.copyWith(
                                    color: comment.isLiked
                                        ? social.like
                                        : scheme.onSurfaceVariant,
                                  ),
                                ),
                              ],
                            ],
                          ),
                        ),
                      ),
                    ),
                    IconButton(
                      onPressed: onReply,
                      tooltip: l10n.t('post.comment.reply'),
                      visualDensity: VisualDensity.compact,
                      icon: Icon(
                        Icons.reply,
                        size: 17,
                        color: scheme.onSurfaceVariant,
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
          if (canDelete)
            IconButton(
              tooltip: l10n.t('common.delete'),
              visualDensity: VisualDensity.compact,
              icon: Icon(
                Icons.delete_outline,
                size: 18,
                color: scheme.onSurfaceVariant,
              ),
              onPressed: onDelete,
            ),
        ],
      ),
    );

    if (!isNestedReply) {
      return Padding(padding: const EdgeInsets.only(bottom: 10), child: card);
    }

    return Padding(
      padding: const EdgeInsets.fromLTRB(14, 0, 0, 10),
      child: IntrinsicHeight(
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Container(
              width: 2,
              margin: const EdgeInsets.symmetric(vertical: 6),
              decoration: BoxDecoration(
                color: scheme.surfaceContainerHigh,
                borderRadius: BorderRadius.circular(999),
              ),
            ),
            const SizedBox(width: 10),
            Expanded(child: card),
          ],
        ),
      ),
    );
  }
}

/// 帖子详情页吸顶“回复 / 转发”双选项胶囊分段头委托（固定高度 60px）。
class _RelatedTabsDelegate extends SliverPersistentHeaderDelegate {
  _RelatedTabsDelegate({
    required this.showRetweets,
    required this.repliesLabel,
    required this.repostsLabel,
    required this.onSelect,
  });

  /// 当前是否选中“转发”分栏（`false` 为“回复”）。
  final bool showRetweets;

  /// “回复”标签本地化文案。
  final String repliesLabel;

  /// “转发”标签本地化文案。
  final String repostsLabel;

  /// 切换回复/转发分栏的回调。
  final void Function({required bool retweets}) onSelect;

  @override
  double get minExtent => 60;

  @override
  double get maxExtent => 60;

  /// 构建单个分段标签芯片，选中时叠加主色胶囊底板。
  Widget _buildTabChip(BuildContext context, String label, bool retweets) {
    final selected = retweets == showRetweets;
    final scheme = Theme.of(context).colorScheme;
    return LayoutBuilder(
      builder: (context, constraints) {
        final caption = SizedBox(
          width: constraints.maxWidth,
          height: 34,
          child: Center(
            child: Text(
              label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: 13.5,
                fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
                color: selected ? scheme.onPrimary : scheme.onSurfaceVariant,
              ),
            ),
          ),
        );
        return ChoiceChip(
          showCheckmark: false,
          materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
          visualDensity: VisualDensity.compact,
          elevation: 0,
          pressElevation: 0,
          surfaceTintColor: Colors.transparent,
          backgroundColor: Colors.transparent,
          selectedColor: Colors.transparent,
          side: BorderSide.none,
          shape: const StadiumBorder(),
          padding: EdgeInsets.zero,
          labelPadding: EdgeInsets.zero,
          selected: selected,
          onSelected: (_) => onSelect(retweets: retweets),
          label: selected
              ? DecoratedBox(
                  decoration: BoxDecoration(
                    color: scheme.primary,
                    borderRadius: BorderRadius.circular(AppRadius.pill),
                  ),
                  child: caption,
                )
              : caption,
        );
      },
    );
  }

  @override
  Widget build(
    BuildContext context,
    double shrinkOffset,
    bool overlapsContent,
  ) {
    return LiquidGlassSurface(
      preset: LiquidGlassPreset.stickyHeader,
      borderRadius: BorderRadius.zero,
      padding: const EdgeInsets.fromLTRB(16, 10, 16, 8),
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: Colors.black.withValues(
            alpha: Theme.of(context).brightness == Brightness.dark
                ? 0.22
                : 0.06,
          ),
          borderRadius: BorderRadius.circular(AppRadius.pill),
        ),
        child: Padding(
          padding: const EdgeInsets.all(4),
          child: SizedBox(
            height: 34,
            child: Row(
              children: [
                Expanded(child: _buildTabChip(context, repliesLabel, false)),
                Expanded(child: _buildTabChip(context, repostsLabel, true)),
              ],
            ),
          ),
        ),
      ),
    );
  }

  @override
  bool shouldRebuild(covariant _RelatedTabsDelegate oldDelegate) =>
      oldDelegate.showRetweets != showRetweets ||
      oldDelegate.repliesLabel != repliesLabel ||
      oldDelegate.repostsLabel != repostsLabel;
}
