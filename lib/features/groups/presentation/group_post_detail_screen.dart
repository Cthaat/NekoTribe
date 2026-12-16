// 小组帖子详情页：支持按群组 slug 或 groupId 加载帖子及分页评论，并支持单条引用评论深链模式。
// 核心流程：先校验群组与帖子归属关系，再分页加载评论；提供帖子置顶/点赞/分享、AI 讨论摘要跳转及成员评论交互。
// 状态不变式：监听会话与 API Provider 变更，切号后立即置为过期并清空草稿；所有异步回调均以修订版本号防并发覆盖。
import 'dart:convert';

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart';

import '../../../core/network/api_exception.dart';
import '../../../core/utils/group_post_link.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/routing/auth_navigation.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/app_avatar.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/status_views.dart';
import '../../ai/presentation/ai_writing_screen.dart';
import '../../links/presentation/content_link_preview.dart';
import '../../posts/domain/post_draft_metadata.dart';
import '../../posts/presentation/post_poll_card.dart';
import '../../posts/presentation/post_markdown_body.dart';
import '../domain/group_models.dart';

/// 小组帖子详情页入口组件。
///
/// 调用方必须且仅能传入 `slug` 或 `groupId` 其中之一定位所属群组；
/// 当传入 `commentId` 时进入单条被引用评论的聚焦视图，隐藏排序与翻页。
class GroupPostDetailScreen extends ConsumerStatefulWidget {
  const GroupPostDetailScreen({
    super.key,
    this.slug,
    this.groupId,
    required this.postId,
    this.commentId,
  }) : assert((slug == null) != (groupId == null));

  /// 群组路由短标识，与 `groupId` 二选一。
  final String? slug;

  /// 群组数字 ID，与 `slug` 二选一。
  final int? groupId;

  /// 目标小组帖子 ID。
  final int postId;

  /// 可选的聚焦评论 ID；非空时仅加载并展示该条引用评论。
  final int? commentId;

  @override
  ConsumerState<GroupPostDetailScreen> createState() =>
      _GroupPostDetailScreenState();
}

/// `GroupPostDetailScreen` 的状态管理类，负责详情与评论的加载、权限判断及并发安全变更。
class _GroupPostDetailScreenState extends ConsumerState<GroupPostDetailScreen> {
  // 当前群组、帖子实体及已加载评论列表
  V2Group? _group;
  V2GroupPost? _post;
  List<V2GroupComment> _comments = [];

  // 主体加载与评论分页/排序状态
  bool _loading = true;
  bool _loadingMoreComments = false;
  bool _loadingComments = false;
  Object? _commentsError;
  String _commentSort = 'newest';
  int _commentRequest = 0;
  bool _commentsHasNext = false;
  int _commentsPage = 1;
  Object? _error;

  // 会话失效标记、各类变更互斥锁及全量加载版本号
  bool _expired = false;
  bool _postMutationPending = false;
  bool _summaryPending = false;
  final _pendingCommentLikes = <int>{};
  int _loadRevision = 0;
  VoidCallback? _stopSession;

  /// 页面是否仍处于挂载且未因会话切换而失效的活跃状态。
  bool get _active => mounted && !_expired;

  // 评论输入框、焦点控制及当前回复目标
  final _commentController = TextEditingController();
  final _commentFocus = FocusNode();
  V2GroupComment? _replyTarget;
  bool _submittingComment = false;

  /// 仅当当前用户处于群组正式成员（`active`）状态时允许发表或回复评论。
  bool get _canComment => _group?.membership.status == 'active';

  /// 是否满足触发 AI 讨论摘要的前置条件：页面有效、非单评论聚焦模式、公开且启用的群组，且帖子正文非空。
  bool get _canSummarizeDiscussion =>
      _active &&
      !_loading &&
      _error == null &&
      widget.commentId == null &&
      _group?.privacy == 'public' &&
      _group?.isActive == 1 &&
      _post?.content.trim().isNotEmpty == true;

  @override
  void initState() {
    super.initState();
    // 绑定会话令牌与 API 实例变更监听，切号或登出时立即令当前详情页失效，防止敏感内容残留
    final store = ref.read(tokenStoreProvider);
    _expired = store.isSessionChanging;
    _stopSession = store.listenSessionChanges(_expire);
    ref.listenManual(groupsApiProvider, (previous, next) {
      if (!identical(previous, next)) _expire();
    });
    _load();
  }

  @override
  void dispose() {
    _stopSession?.call();
    _commentController.dispose();
    _commentFocus.dispose();
    super.dispose();
  }

  /// 会话失效处理：清空敏感数据与未发送评论草稿，并递增评论请求代次以丢弃在途回调。
  void _expire() {
    if (!_active) return;
    _commentController.clear();
    setState(() {
      _expired = true;
      _group = null;
      _post = null;
      _comments = [];
      _replyTarget = null;
      _commentRequest++;
    });
  }

  /// 发起 AI 讨论摘要跳转：跳往写作页前向服务端二次确认帖子正文、群组公开状态及已阅评论，避免私密或过期内容外泄。
  Future<void> _summarizeDiscussion() async {
    final group = _group;
    final post = _post;
    if (group == null ||
        post == null ||
        !_canSummarizeDiscussion ||
        _summaryPending ||
        !requireAuthenticatedAction(context, ref)) {
      return;
    }
    // 捕获请求发起时的会话修订号、加载版本、评论排序及用户已见评论集合，用于全链路防漂移校验
    final store = ref.read(tokenStoreProvider);
    final revision = store.revision;
    final loadRevision = _loadRevision;
    final viewed = _commentRequest;
    final sort = _commentSort;
    final seen = _comments
        .where((comment) => comment.postId == post.postId)
        .map((comment) => comment.commentId)
        .toSet();
    final api = ref.read(groupsApiProvider);
    bool sameSource() =>
        _canSummarizeDiscussion &&
        !store.isSessionChanging &&
        store.revision == revision &&
        _loadRevision == loadRevision &&
        _commentRequest == viewed &&
        _group?.groupId == group.groupId &&
        _post?.postId == post.postId &&
        identical(api, ref.read(groupsApiProvider));
    bool current() => sameSource() && ModalRoute.of(context)?.isCurrent == true;
    if (!current()) return;
    setState(() => _summaryPending = true);
    try {
      // 仅在界面已有已阅评论时拉取首页评论做交集核对，防止将用户尚未看到的新评论混入摘要草稿
      final confirmed = seen.isEmpty
          ? const <V2GroupComment>[]
          : (await api.comments(
              groupId: group.groupId,
              postId: post.postId,
              page: 1,
              size: 20,
              sort: sort,
            )).items;
      if (!current()) return;
      final updated = await api.getPost(
        groupId: group.groupId,
        postId: post.postId,
      );
      if (!current()) return;
      // 实时复核群组最新可见性与启用状态，防止群组已改为私密或被停用
      final visibility = await api.getGroupById(group.groupId);
      if (!current()) return;
      if (updated.postId != post.postId ||
          updated.groupId != group.groupId ||
          visibility.groupId != group.groupId ||
          visibility.privacy != 'public' ||
          visibility.isActive != 1) {
        throw const FormatException('Group discussion is unavailable');
      }
      // 通过 seen.remove 去重并仅汇总用户已在当前页面浏览过的确认评论
      final draft = discussionTextDraft(
        postId: updated.postId,
        visibility: visibility.privacy,
        content: updated.content,
        comments: confirmed
            .where(
              (comment) =>
                  comment.postId == post.postId &&
                  seen.remove(comment.commentId),
            )
            .map(
              (comment) => (postId: comment.postId, content: comment.content),
            ),
      );
      if (draft.isEmpty) {
        throw const FormatException('Group discussion is unavailable');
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
      ).t('group.summary_unavailable');
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(message)));
    } finally {
      if (mounted) setState(() => _summaryPending = false);
    }
  }

  /// 全量加载群组元数据、帖子详情及首页评论；每次触发递增 `_loadRevision` 淘汰旧请求。
  Future<void> _load() async {
    if (!_active) return;
    final revision = ++_loadRevision;
    bool valid() => _active && revision == _loadRevision;
    setState(() {
      _loading = true;
      _error = null;
      _commentsPage = 1;
      _commentsHasNext = false;
      _commentRequest++;
      _comments = [];
      _loadingComments = false;
      _loadingMoreComments = false;
    });
    try {
      final api = ref.read(groupsApiProvider);
      final targetGroup = widget.groupId;
      final group = targetGroup == null
          ? await api.getGroup(widget.slug!)
          : await api.getGroupById(targetGroup);
      if (!valid()) return;
      // 强校验返回群组与路由参数一致，防止异常路由或错配回包污染详情上下文
      if (group.groupId <= 0 ||
          (targetGroup != null && group.groupId != targetGroup) ||
          (widget.slug != null && group.slug != widget.slug)) {
        throw const FormatException('Unexpected group');
      }
      final post = await api.getPost(
        groupId: group.groupId,
        postId: widget.postId,
      );
      if (!valid()) return;
      // 确认帖子归属目标群组且 ID 与路由一致
      if (post.groupId != group.groupId || post.postId != widget.postId) {
        throw const FormatException('Unexpected group post');
      }
      setState(() {
        _group = group;
        _post = post;
        _loading = false;
      });
      await _readComments();
    } catch (e) {
      if (!valid()) return;
      setState(() {
        _error = e;
        _loading = false;
        _loadingMoreComments = false;
      });
    }
  }

  /// 拉取帖子评论列表；`append` 为 `false` 时重置拉取首页，为 `true` 时追加下一页。
  Future<void> _readComments({bool append = false}) async {
    final post = _post;
    final target = widget.commentId;
    // 单评论聚焦模式禁止翻页，同时拦截并发重复翻页或无下一页请求
    if (!_active ||
        post == null ||
        _loading ||
        (append &&
            (target != null ||
                _loadingComments ||
                _loadingMoreComments ||
                !_commentsHasNext))) {
      return;
    }
    final revision = _loadRevision;
    final request = ++_commentRequest;
    // 双版本号校验，确保排序切换或下拉全量刷新后丢弃过时评论页响应
    bool current() =>
        _active &&
        revision == _loadRevision &&
        request == _commentRequest &&
        _post?.postId == post.postId;
    final next = append ? _commentsPage + 1 : 1;
    setState(() {
      _commentsError = null;
      _loadingComments = !append;
      _loadingMoreComments = append;
      if (!append) {
        _comments = [];
        _commentsHasNext = false;
      }
    });
    try {
      final page = await ref
          .read(groupsApiProvider)
          .comments(
            groupId: post.groupId,
            postId: post.postId,
            page: next,
            size: target == null ? 20 : 1,
            commentId: target,
            sort: _commentSort,
          );
      if (!current()) return;
      setState(() {
        // 按 commentId 去重合并并过滤掉非当前帖子或非目标引用评论的异常记录
        _comments = {
          for (final comment in [..._comments, ...page.items])
            if (comment.postId == post.postId &&
                comment.commentId > 0 &&
                (target == null || comment.commentId == target))
              comment.commentId: comment,
        }.values.toList();
        _commentsPage = next;
        _commentsHasNext = target == null && page.hasNext;
        _loadingComments = false;
        _loadingMoreComments = false;
      });
    } catch (e) {
      if (!current()) return;
      setState(() {
        // 首页加载失败展示内联错误区，翻页失败则保留已有评论并通过 SnackBar 提示
        if (!append) _commentsError = e;
        _loadingComments = false;
        _loadingMoreComments = false;
      });
      if (append) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
      }
    }
  }

  /// 将 ISO-8601 时间戳格式化为本地日期时间；解析失败时原样回退。
  String _formatDate(String iso) {
    final dt = DateTime.tryParse(iso);
    if (dt == null) return iso;
    return DateFormat.yMMMd().add_Hm().format(dt.toLocal());
  }

  /// 切换当前帖子的置顶状态。
  Future<void> _togglePin() => _mutatePost((post) async {
    final pinned = await ref
        .read(groupsApiProvider)
        .setGroupPostPinStatus(
          groupId: post.groupId,
          postId: post.postId,
          isPinned: !post.isPinned,
        );
    return (V2GroupPost current) => current.copyWith(isPinned: pinned);
  });

  /// 切换当前帖子的点赞状态并同步服务端返回的最新点赞数。
  Future<void> _toggleLike() => _mutatePost((post) async {
    final state = await ref
        .read(groupsApiProvider)
        .setGroupPostLikeStatus(
          groupId: post.groupId,
          postId: post.postId,
          liked: !post.isLikedByMe,
        );
    return (V2GroupPost current) =>
        current.copyWith(isLikedByMe: state.liked, likesCount: state.count);
  });

  /// 帖子级写操作通用包装器：负责登录态检查、单飞行互斥锁、版本校验与 404 已删态同步。
  Future<void> _mutatePost(
    Future<V2GroupPost Function(V2GroupPost)> Function(V2GroupPost) mutate,
  ) async {
    final post = _post;
    if (!_active ||
        post == null ||
        _postMutationPending ||
        !requireAuthenticatedAction(context, ref)) {
      return;
    }
    final revision = _loadRevision;
    bool valid() => _active && revision == _loadRevision && _post != null;
    setState(() => _postMutationPending = true);
    try {
      final update = await mutate(post);
      if (valid()) setState(() => _post = update(_post!));
    } catch (error) {
      if (!valid()) return;
      // 若服务端返回 404 说明帖子已被删除，立即清空正文与评论并切入错误视图
      if (error is ApiException && error.isNotFound) {
        setState(() {
          _post = null;
          _comments = [];
          _error = error;
        });
      }
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(ErrorView.describe(context, error))),
      );
    } finally {
      if (_active) setState(() => _postMutationPending = false);
    }
  }

  /// 发表新评论或回复选中的父评论，校验字节长度上限与服务端回执一致性。
  Future<void> _submitComment() async {
    final post = _post;
    final target = _replyTarget;
    if (!_active ||
        !_canComment ||
        post == null ||
        _loading ||
        _submittingComment) {
      return;
    }
    if (target != null && target.postId != post.postId) return;
    if (!requireAuthenticatedAction(context, ref)) return;
    // 与后端约束一致：按 UTF-8 编码后的字节数限制为 1000 字节以内
    final text = _commentController.text.trim();
    if (text.isEmpty || utf8.encode(text).length > 1000) return;
    final revision = _loadRevision;
    bool current() =>
        _active && revision == _loadRevision && _post?.postId == post.postId;
    setState(() => _submittingComment = true);
    try {
      final created = await ref
          .read(groupsApiProvider)
          .createComment(
            groupId: post.groupId,
            postId: post.postId,
            content: text,
            parentCommentId: target?.commentId,
          );
      if (!current()) return;
      // 校验回执中的 postId、JS 安全整数范围内的 commentId 以及父评论指向，避免异常回执误报成功
      if (created.postId != post.postId ||
          created.commentId < 1 ||
          created.commentId > 9007199254740991 ||
          created.parentCommentId != target?.commentId) {
        throw const FormatException('Unexpected group comment receipt');
      }
      setState(() {
        _commentController.clear();
        _replyTarget = null;
        final updated = _post!;
        _post = updated.copyWith(commentsCount: updated.commentsCount + 1);
      });
      if (target != null) {
        final l10n = AppLocalizations.of(context);
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(l10n.t('post.comment.reply_sent'))),
        );
      }
      // 常规视图下重拉评论首页使新评论按当前排序规则展示；单评论聚焦模式不刷新列表
      if (widget.commentId == null) await _readComments();
    } catch (e) {
      if (!current()) return;
      final l10n = AppLocalizations.of(context);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            e is FormatException
                ? l10n.t('group.comment_unconfirmed')
                : ErrorView.describe(context, e),
          ),
        ),
      );
    } finally {
      if (_active) setState(() => _submittingComment = false);
    }
  }

  /// 将指定评论设为回复目标并聚焦底部评论输入框。
  void _replyTo(V2GroupComment comment) {
    if (!_active ||
        !_canComment ||
        _submittingComment ||
        comment.postId != _post?.postId) {
      return;
    }
    setState(() => _replyTarget = comment);
    _commentFocus.requestFocus();
  }

  /// 删除指定评论：服务端成功后先乐观移除本地项并扣减计数，再刷新列表同步最新分页。
  Future<void> _deleteComment(V2GroupComment comment) async {
    if (_group == null || _post == null) return;
    if (!requireAuthenticatedAction(context, ref)) return;
    final revision = _loadRevision;
    try {
      await ref
          .read(groupsApiProvider)
          .deleteComment(
            groupId: _group!.groupId,
            postId: _post!.postId,
            commentId: comment.commentId,
          );
      if (!_active || revision != _loadRevision) return;
      setState(() {
        _comments = _comments
            .where((item) => item.commentId != comment.commentId)
            .toList();
        final post = _post;
        if (post != null) {
          _post = post.copyWith(
            commentsCount: (post.commentsCount - 1).clamp(0, 1 << 30),
          );
        }
      });
      await _readComments();
    } catch (e) {
      if (!_active) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  /// 切换单条评论点赞状态；按评论 ID 粒度防连点，热度排序模式下重拉以保持顺序准确。
  Future<void> _toggleCommentLike(V2GroupComment comment) async {
    final post = _post;
    final id = comment.commentId;
    if (!_active ||
        post == null ||
        _pendingCommentLikes.contains(id) ||
        !requireAuthenticatedAction(context, ref)) {
      return;
    }
    final revision = _loadRevision;
    bool valid() => _active && revision == _loadRevision && _post != null;
    _pendingCommentLikes.add(id);
    try {
      final state = await ref
          .read(groupsApiProvider)
          .setCommentLikeStatus(
            groupId: post.groupId,
            postId: post.postId,
            commentId: id,
            liked: !comment.isLikedByMe,
          );
      if (!valid()) return;
      // 按热度排序时点赞会改变评论名次，直接重拉列表；其他排序原地局部更新即可
      if (_commentSort == 'popular' && widget.commentId == null) {
        await _readComments();
        return;
      }
      setState(() {
        _comments = [
          for (final current in _comments)
            if (current.commentId == id)
              current.copyWith(
                isLikedByMe: state.liked,
                likesCount: state.count,
              )
            else
              current,
        ];
      });
    } catch (error) {
      if (!valid()) return;
      // 评论已被删除时（404）直接从当前列表剔除
      if (error is ApiException && error.isNotFound) {
        setState(
          () => _comments = _comments
              .where((current) => current.commentId != id)
              .toList(),
        );
      }
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(ErrorView.describe(context, error))),
      );
    } finally {
      _pendingCommentLikes.remove(id);
    }
  }

  /// 生成帖子（或指定引用评论）分享链接并复制至剪贴板；剪贴板不可用时降级为手动复制弹窗。
  Future<void> _sharePost() async {
    final post = _post;
    if (!_active || _loading || _error != null || post == null) return;
    final revision = _loadRevision;
    bool current() => _active && revision == _loadRevision;
    final l10n = AppLocalizations.of(context);
    final url = groupPostShareUrl(
      (groupId: post.groupId, postId: post.postId, commentId: widget.commentId),
      configuredBase: ref.read(appConfigBundleProvider).groupPostShareBaseUrl,
      browserEntry: kIsWeb ? Uri.base : null,
    );
    if (url == null) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.t('group.share_unavailable'))),
      );
      return;
    }
    try {
      await Clipboard.setData(ClipboardData(text: url.toString()));
      if (current()) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(l10n.t('group.share_copied'))));
      }
    } catch (_) {
      // 浏览器权限或平台剪贴板异常时，回退弹窗展示可选中文本供用户手动复制
      if (!current()) return;
      await showDialog<void>(
        context: context,
        builder: (dialogContext) => AlertDialog(
          title: Text(l10n.t('group.share_post')),
          content: SelectableText(url.toString()),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(dialogContext).pop(),
              child: Text(l10n.t('common.cancel')),
            ),
          ],
        ),
      );
    }
  }

  /// 构建底部固定评论输入栏，包含回复目标提示条、UTF-8 字节长度实时校验与发送按钮。
  Widget _buildCommentComposer(AppLocalizations l10n, ThemeData theme) {
    final target = _replyTarget;
    return Container(
      decoration: BoxDecoration(
        color: theme.scaffoldBackgroundColor,
        border: Border(top: BorderSide(color: theme.dividerColor)),
      ),
      child: SafeArea(
        top: false,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              // 若存在回复目标，展示可取消的“正在回复 @xxx”提示栏
              if (target != null)
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        '${l10n.t('chat.replying_to')} @${target.author.username}',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    IconButton(
                      onPressed: _submittingComment
                          ? null
                          : () => setState(() => _replyTarget = null),
                      tooltip: l10n.t('chat.cancel_reply'),
                      icon: const Icon(Icons.close),
                    ),
                  ],
                ),
              Row(
                children: [
                  Expanded(
                    child: TextField(
                      controller: _commentController,
                      focusNode: _commentFocus,
                      enabled: !_submittingComment,
                      onChanged: (_) => setState(() {}),
                      decoration: InputDecoration(
                        hintText: l10n.t('common.comment'),
                        isDense: true,
                        errorText:
                            utf8.encode(_commentController.text.trim()).length >
                                1000
                            ? l10n.t('group.comment_too_long')
                            : null,
                      ),
                      onSubmitted: (_) => _submitComment(),
                    ),
                  ),
                  const SizedBox(width: 8),
                  IconButton(
                    onPressed:
                        _submittingComment ||
                            _commentController.text.trim().isEmpty
                        ? null
                        : _submitComment,
                    icon: const Icon(Icons.send_rounded),
                    tooltip: l10n.t('common.post'),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final signedIn = ref.watch(
      authSessionProvider.select((session) => session.isAuthenticated),
    );
    return Scaffold(
      appBar: AppBar(
        title: Text(
          _group?.name ?? l10n.t('group.group'),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
        actions: [
          // 仅已登录且满足公开活跃讨论条件时显示 AI 摘要入口
          if (signedIn && _canSummarizeDiscussion)
            IconButton(
              tooltip: l10n.t('ai.writing.summarize_post'),
              icon: _summaryPending
                  ? const SizedBox.square(
                      dimension: 18,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : const Icon(Icons.auto_awesome_outlined),
              onPressed: _summaryPending ? null : _summarizeDiscussion,
            ),
          if (!_expired && !_loading && _error == null && _post != null)
            IconButton(
              tooltip: l10n.t('group.share_post'),
              icon: const Icon(Icons.share_outlined),
              onPressed: _sharePost,
            ),
        ],
      ),
      // 页面主状态机：会话失效 -> 加载中 -> 错误重试 -> 空态 -> 帖子详情与评论列表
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
                child: Column(
                  children: [
                    Expanded(
                      child: RefreshIndicator(
                        onRefresh: _load,
                        child: ListView(
                          padding: const EdgeInsets.fromLTRB(16, 16, 16, 16),
                          children: [
                            // 帖子头部：作者头像、昵称、发布时间与置顶切换按钮
                            Row(
                              children: [
                                AppAvatar(
                                  url: _post!.author.avatarUrl,
                                  size: 44,
                                ),
                                const SizedBox(width: 10),
                                Expanded(
                                  child: Column(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.start,
                                    children: [
                                      Text(
                                        _post!.author.displayName.isEmpty
                                            ? _post!.author.username
                                            : _post!.author.displayName,
                                        style: theme.textTheme.titleSmall
                                            ?.copyWith(
                                              fontWeight: FontWeight.w700,
                                            ),
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                      ),
                                      Text(
                                        _formatDate(_post!.createdAt),
                                        style: theme.textTheme.bodySmall
                                            ?.copyWith(
                                              color: theme
                                                  .colorScheme
                                                  .onSurfaceVariant,
                                            ),
                                      ),
                                    ],
                                  ),
                                ),
                                IconButton(
                                  tooltip: _post!.isPinned
                                      ? l10n.t('chat.unpin')
                                      : l10n.t('chat.pin'),
                                  icon: Icon(
                                    _post!.isPinned
                                        ? Icons.push_pin
                                        : Icons.push_pin_outlined,
                                    color: _post!.isPinned
                                        ? theme.colorScheme.primary
                                        : null,
                                  ),
                                  onPressed: _postMutationPending
                                      ? null
                                      : _togglePin,
                                ),
                              ],
                            ),
                            const SizedBox(height: 14),
                            // 正文区：优先渲染 Markdown 源码，其次回退纯文本，下方附加链接预览与投票卡
                            if (_post!.markdown case final source?)
                              PostMarkdownBody(source: source)
                            else
                              Text(
                                _post!.content,
                                style: theme.textTheme.bodyLarge,
                              ),
                            ContentLinkPreview(
                              content: _post!.content,
                              markdown: _post!.markdown,
                            ),
                            if (_post!.poll case final poll?)
                              PostPollCard(
                                key: ValueKey((
                                  _post!.groupId,
                                  _post!.postId,
                                  poll.pollId,
                                )),
                                groupId: _post!.groupId,
                                postId: _post!.postId,
                                poll: poll,
                                canWrite: _group?.canWritePosts ?? false,
                              ),
                            const SizedBox(height: 14),
                            // 互动统计栏：可点击点赞指标及只读评论数、浏览数
                            Row(
                              children: [
                                _PostMetric(
                                  icon: _post!.isLikedByMe
                                      ? Icons.favorite
                                      : Icons.favorite_border,
                                  label: '${_post!.likesCount}',
                                  semanticLabel: l10n.t(
                                    _post!.isLikedByMe
                                        ? 'common.unlike'
                                        : 'common.like',
                                  ),
                                  active: _post!.isLikedByMe,
                                  activeColor: const Color(0xFFE0245E),
                                  onTap: _postMutationPending
                                      ? null
                                      : _toggleLike,
                                ),
                                const SizedBox(width: 20),
                                _PostMetric(
                                  icon: Icons.mode_comment_outlined,
                                  label: '${_post!.commentsCount}',
                                  semanticLabel: l10n.t('post.stats.comments'),
                                ),
                                const SizedBox(width: 20),
                                _PostMetric(
                                  icon: Icons.visibility_outlined,
                                  label: '${_post!.viewsCount}',
                                  semanticLabel: l10n.t('post.stats.views'),
                                ),
                              ],
                            ),
                            Padding(
                              padding: const EdgeInsets.symmetric(vertical: 16),
                              child: Divider(
                                height: 1,
                                color: theme.dividerColor,
                              ),
                            ),
                            // 评论区头部：单评论深链模式提供跳转查看全部评论入口，常规模式提供排序选择器
                            if (widget.commentId != null)
                              TextButton(
                                onPressed: () => context.replace(
                                  groupPostLocation((
                                    groupId: _group!.groupId,
                                    postId: widget.postId,
                                    commentId: null,
                                  )),
                                ),
                                child: Text(
                                  l10n.t('ai.knowledge.all_comments'),
                                ),
                              )
                            else
                              Wrap(
                                spacing: 12,
                                crossAxisAlignment: WrapCrossAlignment.center,
                                children: [
                                  Text(l10n.t('group.comment_order.label')),
                                  DropdownButton<String>(
                                    key: const Key('group-comment-order'),
                                    value: _commentSort,
                                    onChanged: (sort) {
                                      if (sort == null ||
                                          sort == _commentSort) {
                                        return;
                                      }
                                      setState(() => _commentSort = sort);
                                      _readComments();
                                    },
                                    items: [
                                      for (final sort in [
                                        'newest',
                                        'oldest',
                                        'popular',
                                      ])
                                        DropdownMenuItem(
                                          value: sort,
                                          child: Text(
                                            l10n.t('group.comment_order.$sort'),
                                          ),
                                        ),
                                    ],
                                  ),
                                ],
                              ),
                            // 评论区主体：加载中 / 错误重试 / 空态（区分被引用评论缺失） / 评论条目列表
                            if (_loadingComments)
                              const Center(child: CircularProgressIndicator())
                            else if (_commentsError != null)
                              ErrorView(
                                error: _commentsError!,
                                onRetry: _readComments,
                              )
                            else if (_comments.isEmpty)
                              Padding(
                                padding: const EdgeInsets.all(24),
                                child: EmptyView(
                                  message: l10n.t(
                                    widget.commentId == null
                                        ? 'feed.empty'
                                        : 'ai.knowledge.cited_comment_missing',
                                  ),
                                ),
                              )
                            else
                              for (final comment in _comments)
                                _CommentTile(
                                  comment: comment,
                                  onLike: () => _toggleCommentLike(comment),
                                  onReply: _canComment && !_submittingComment
                                      ? () => _replyTo(comment)
                                      : null,
                                  onDelete: comment.canDeleteByMe
                                      ? () => _deleteComment(comment)
                                      : null,
                                ),
                            // 评论分页“加载更多”尾项
                            if (_commentsHasNext)
                              Padding(
                                padding: const EdgeInsets.only(top: 8),
                                child: Center(
                                  child: TextButton(
                                    key: const Key(
                                      'group-post-comments-load-more',
                                    ),
                                    onPressed: _loadingMoreComments
                                        ? null
                                        : () => _readComments(append: true),
                                    child: _loadingMoreComments
                                        ? const SizedBox.square(
                                            dimension: 18,
                                            child: CircularProgressIndicator(
                                              strokeWidth: 2,
                                            ),
                                          )
                                        : Text(l10n.t('common.more')),
                                  ),
                                ),
                              ),
                          ],
                        ),
                      ),
                    ),
                    // 仅群组活跃成员可见并可交互的底部评论输入栏
                    if (_canComment) _buildCommentComposer(l10n, theme),
                  ],
                ),
              ),
            ),
    );
  }
}

/// 帖子互动指标单元（点赞、评论数、浏览数），封装高亮态及无障碍语义标签。
class _PostMetric extends StatelessWidget {
  const _PostMetric({
    required this.icon,
    required this.label,
    required this.semanticLabel,
    this.onTap,
    this.active = false,
    this.activeColor,
  });
  final IconData icon;
  final String label;
  final String semanticLabel;
  final VoidCallback? onTap;
  final bool active;
  final Color? activeColor;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final color = active
        ? (activeColor ?? theme.colorScheme.primary)
        : theme.colorScheme.onSurfaceVariant;
    final content = Padding(
      padding: const EdgeInsets.all(AppGap.xs),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 18, color: color),
          const SizedBox(width: 6),
          Text(
            label,
            style: theme.textTheme.bodySmall?.copyWith(color: color),
          ),
        ],
      ),
    );
    return Semantics(
      label: semanticLabel,
      button: onTap != null,
      child: onTap == null
          ? content
          : InkWell(
              onTap: onTap,
              borderRadius: BorderRadius.circular(AppRadius.sm),
              child: content,
            ),
    );
  }
}

/// 单条评论渲染组件，展示作者头像昵称、被回复对象标注、正文、点赞数及按权限开放的回复/删除操作。
class _CommentTile extends StatelessWidget {
  const _CommentTile({
    required this.comment,
    required this.onLike,
    this.onReply,
    this.onDelete,
  });
  final V2GroupComment comment;
  final VoidCallback onLike;
  final VoidCallback? onReply;
  final VoidCallback? onDelete;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final l10n = AppLocalizations.of(context);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 8),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          AppAvatar(url: comment.author.avatarUrl, size: 36),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  comment.author.displayName.isEmpty
                      ? comment.author.username
                      : comment.author.displayName,
                  style: theme.textTheme.titleSmall?.copyWith(
                    fontWeight: FontWeight.w700,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                const SizedBox(height: 2),
                if (comment.replyToUser case final user?)
                  Text(
                    '${l10n.t('chat.replying_to')} @${user.username}',
                    style: theme.textTheme.labelMedium,
                  ),
                Text(comment.content, style: theme.textTheme.bodyMedium),
                const SizedBox(height: 4),
                Row(
                  children: [
                    InkWell(
                      onTap: onLike,
                      borderRadius: BorderRadius.circular(8),
                      child: Padding(
                        padding: const EdgeInsets.all(4),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Icon(
                              comment.isLikedByMe
                                  ? Icons.favorite
                                  : Icons.favorite_border,
                              size: 14,
                              color: comment.isLikedByMe
                                  ? const Color(0xFFE0245E)
                                  : theme.colorScheme.onSurfaceVariant,
                            ),
                            const SizedBox(width: 4),
                            Text(
                              '${comment.likesCount}',
                              style: theme.textTheme.bodySmall?.copyWith(
                                color: comment.isLikedByMe
                                    ? const Color(0xFFE0245E)
                                    : theme.colorScheme.onSurfaceVariant,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
          if (onReply != null)
            IconButton(
              tooltip: l10n.t('post.comment.reply'),
              icon: const Icon(Icons.reply, size: 18),
              onPressed: onReply,
            ),
          if (onDelete != null)
            IconButton(
              tooltip: l10n.t('common.delete'),
              color: theme.colorScheme.onSurfaceVariant,
              icon: const Icon(Icons.delete_outline, size: 18),
              onPressed: onDelete,
            ),
        ],
      ),
    );
  }
}
