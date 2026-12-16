// 帖子卡片核心展示与互动组件，支持信息流列表态（`focused: false`）与详情页主帖聚焦态（`focused: true`）。
// 核心能力：渲染正文/Markdown、长文折叠、位置与话题标签、链接预览、多媒体网格（灯箱/视频/私密附件）及投票卡片，
// 并内聚点赞、收藏、引用转发、编辑、删除、主页置顶、推荐负反馈与举报等交互。
// 关键不变量：所有异步操作均通过 `_captureInteraction` 锁定 `postId`、token 会话 revision 与 API 实例，
// 避免列表复用、切号或 API 重建后将过期回执写回错误状态。

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../core/utils/ai_conversation_link.dart';
import '../../../shared/format/relative_time.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/motion/animated_count.dart';
import '../../../shared/motion/entrance.dart';
import '../../../shared/motion/like_button.dart';
import '../../../shared/motion/pressable.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/routing/auth_navigation.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/app_avatar.dart';
import '../../../shared/widgets/media_lightbox.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../shared/widgets/ui/pill_tag.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../../links/presentation/content_link_preview.dart';
import '../../media/domain/b13_media_multipart.dart';
import '../../media/presentation/private_attachment_button.dart';
import '../../media/presentation/public_video_player_native.dart'
    if (dart.library.js_interop) '../../media/presentation/public_video_player_web.dart';
import '../data/posts_api.dart';
import '../domain/post_models.dart';
import 'post_poll_card.dart';
import 'post_markdown_body.dart';

/// 帖子卡片组件，承载帖子内容展示及点赞、收藏、引用、编辑、删除等完整互动流程。
class PostCard extends ConsumerStatefulWidget {
  const PostCard({
    super.key,
    required this.post,
    this.onChanged,
    this.onBookmarkChanged,
    this.onEdited,
    this.onReport,
    this.onDeleted,
    this.onRetweeted,
    this.onRecommendationFeedback,
    this.profilePinned = false,
    this.onChangeProfilePin,
    this.avatarHeroTag,
    this.focused = false,
    this.onOpenLikers,
  });

  /// 当前要展示的帖子数据模型。
  final V2Post post;

  /// 帖子状态更新（点赞、收藏、引用计数或编辑）后通知父级同步列表的回调。
  final void Function(V2Post updated)? onChanged;

  /// 收藏状态切换完成后的专用回调（例如收藏列表页用于移出已取消收藏项）。
  final ValueChanged<bool>? onBookmarkChanged;

  /// 帖子编辑保存后的回调；未提供时回退调用 `onChanged`。
  final void Function(V2Post updated)? onEdited;

  /// 点击菜单“举报”项时由外层打开举报弹窗的回调。
  final VoidCallback? onReport;

  /// 帖子在本卡片或详情页中被成功删除后的回调。
  final VoidCallback? onDeleted;

  /// 引用转发成功后的回调（详情页用于刷新转发列表）。
  final VoidCallback? onRetweeted;

  /// 推荐流负反馈提交成功后的回调（首页推荐流用于触发刷新）。
  final VoidCallback? onRecommendationFeedback;

  /// 是否在个人主页展示“已置顶”徽标及菜单中的“取消置顶”项。
  final bool profilePinned;

  /// 个人主页置顶/取消置顶切换回调；为空时菜单不展示置顶项。
  final ValueChanged<bool>? onChangeProfilePin;

  /// 可选头像 `Hero` 动画标签，用于列表页与详情页平滑转场。
  final String? avatarHeroTag;

  /// 是否以详情页主帖聚焦样式渲染（放大正文、展示完整时间与统计汇总行）。
  final bool focused;

  /// 聚焦态下点击点赞数打开点赞用户列表的回调。
  final VoidCallback? onOpenLikers;

  @override
  ConsumerState<PostCard> createState() => _PostCardState();
}

class _PostCardState extends ConsumerState<PostCard> {
  /// 卡片本地持有的帖子快照，用于在异步回执返回后及时刷新 UI。
  late V2Post _post;

  /// 点赞/取消点赞请求进行中锁。
  bool _busyLike = false;

  /// 收藏/取消收藏请求进行中锁。
  bool _busyBookmark = false;

  /// 引用转发弹窗或提交进行中锁。
  bool _busyRetweet = false;

  /// 删除确认或删除请求进行中锁。
  bool _busyDelete = false;

  /// 信息流列表态下长纯文本是否已手动展开。
  bool _expandedText = false;

  @override
  void initState() {
    super.initState();
    _post = widget.post;
  }

  @override
  void didUpdateWidget(PostCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.post.postId != widget.post.postId) {
      _post = widget.post;
      return;
    }
    // 仅在未执行引用转发提交时接受父级下发的最新副本，避免阻塞点赞/收藏期间的外部刷新。
    // Keep parent refreshes available while likes and bookmarks await a receipt.
    if (!_busyRetweet) {
      _post = widget.post;
    }
  }

  /// 捕获当前交互的会话、API 实例与目标 `postId`，返回用于异步回执落地前校验的闭包。
  bool Function() _captureInteraction(PostsApi api, int postId) {
    final session = ref.read(tokenStoreProvider);
    final revision = session.revision;
    return () =>
        mounted &&
        _post.postId == postId &&
        session.revision == revision &&
        !session.isSessionChanging &&
        identical(ref.read(postsApiProvider), api);
  }

  /// 切换点赞状态：以服务端返回的权威点赞状态与计数回写本地副本并向上同步。
  Future<void> _toggleLike() async {
    if (_busyLike) return;
    if (!requireAuthenticatedAction(context, ref)) return;
    setState(() => _busyLike = true);
    final api = ref.read(postsApiProvider);
    final postId = _post.postId;
    final current = _captureInteraction(api, postId);
    final wasLiked = _post.viewerState.isLiked;
    try {
      final newState = wasLiked
          ? await api.unlikePost(postId)
          : await api.likePost(postId);
      if (!current()) return;
      setState(() {
        _post = _post.copyWith(
          viewerState: _post.viewerState.copyWith(isLiked: newState.isLiked),
          stats: _post.stats.copyWith(likesCount: newState.likesCount),
        );
      });
      widget.onChanged?.call(_post);
    } catch (error) {
      if (current()) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(ErrorView.describe(context, error))),
        );
      }
    } finally {
      if (mounted) setState(() => _busyLike = false);
    }
  }

  /// 切换收藏状态：更新本地状态后同时触发 `onChanged` 与 `onBookmarkChanged`。
  Future<void> _toggleBookmark() async {
    if (_busyBookmark) return;
    if (!requireAuthenticatedAction(context, ref)) return;
    setState(() => _busyBookmark = true);
    final api = ref.read(postsApiProvider);
    final postId = _post.postId;
    final current = _captureInteraction(api, postId);
    final wasBookmarked = _post.viewerState.isBookmarked;
    try {
      final newState = wasBookmarked
          ? await api.unbookmarkPost(postId)
          : await api.bookmarkPost(postId);
      if (!current()) return;
      setState(
        () => _post = _post.copyWith(
          viewerState: _post.viewerState.copyWith(
            isBookmarked: newState.isBookmarked,
          ),
        ),
      );
      widget.onChanged?.call(_post);
      widget.onBookmarkChanged?.call(newState.isBookmarked);
    } catch (error) {
      if (current()) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(ErrorView.describe(context, error))),
        );
      }
    } finally {
      if (mounted) setState(() => _busyBookmark = false);
    }
  }

  /// 经二次确认后删除当前帖子（要求 `viewerState.canDelete` 且会话在弹窗期间未变更）。
  Future<void> _deletePost() async {
    if (_busyDelete || !_post.viewerState.canDelete) return;
    if (!requireAuthenticatedAction(context, ref)) return;
    final l10n = AppLocalizations.of(context);
    final api = ref.read(postsApiProvider);
    final tokens = ref.read(tokenStoreProvider);
    final revision = tokens.revision;
    final postId = _post.postId;
    bool current() =>
        mounted &&
        tokens.revision == revision &&
        !tokens.isSessionChanging &&
        identical(ref.read(postsApiProvider), api) &&
        _post.postId == postId;
    _busyDelete = true;
    try {
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (dialogContext) => AlertDialog(
          title: Text(l10n.t('post.delete.title')),
          content: Text(l10n.t('post.delete.body')),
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
      if (confirmed != true || !current() || !_post.viewerState.canDelete) {
        return;
      }
      await api.deletePost(postId);
      if (!current()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t('post.deleted'))));
      widget.onDeleted?.call();
    } catch (e) {
      if (!current()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      _busyDelete = false;
    }
  }

  /// 弹出引用附言对话框并创建引用转发；对网络超时导致的 `UnconfirmedRetweetError` 给出专门提示。
  Future<void> _quotePost() async {
    if (_busyRetweet) return;
    if (!requireAuthenticatedAction(context, ref)) return;
    final l10n = AppLocalizations.of(context);
    final api = ref.read(postsApiProvider);
    final session = ref.read(tokenStoreProvider);
    final revision = session.revision;
    final postId = _post.postId;
    bool valid() =>
        mounted &&
        _post.postId == postId &&
        session.revision == revision &&
        !session.isSessionChanging &&
        identical(api, ref.read(postsApiProvider));
    setState(() => _busyRetweet = true);
    try {
      final text = await showDialog<String>(
        context: context,
        builder: (_) => _QuotePostDialog(l10n: l10n),
      );
      if (text == null || !valid()) return;
      await api.createRetweet(postId: postId, content: text);
      if (!valid()) return;
      setState(() {
        _post = _post.copyWith(
          stats: _post.stats.copyWith(
            retweetsCount: _post.stats.retweetsCount + 1,
          ),
        );
      });
      widget.onChanged?.call(_post);
      widget.onRetweeted?.call();
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t('post.quote.posted'))));
    } catch (e) {
      if (!valid()) return;
      final message = e is UnconfirmedRetweetError
          ? l10n.t('post.quote.unconfirmed')
          : ErrorView.describe(context, e);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(message)));
    } finally {
      if (mounted) setState(() => _busyRetweet = false);
    }
  }

  /// 向推荐引擎上报负反馈（`not_interested` / `show_less`）并回调父流刷新。
  Future<void> _sendFeedback(String feedback) async {
    if (!requireAuthenticatedAction(context, ref)) return;
    final l10n = AppLocalizations.of(context);
    final api = ref.read(postsApiProvider);
    final id = _post.postId;
    final current = _captureInteraction(api, id);
    try {
      await api.recordRecommendationFeedback(postId: id, feedback: feedback);
      if (!current()) return;
      widget.onRecommendationFeedback?.call();
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t('post.feedback.saved'))));
    } catch (e) {
      if (!current()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  /// 打开帖子详情页，并在详情页存活期间监听 `savedPostProvider` 以同步详情页内的编辑或删除结果。
  Future<void> _openPost() async {
    final id = _post.postId;
    final current = _captureInteraction(ref.read(postsApiProvider), id);
    V2Post? saved;
    // 在进入详情页前挂载监听，以便捕获详情页触发编辑并保存后写入的最新帖子状态。
    final receipt = ref.listenManual(savedPostProvider(id), (_, updated) {
      if (current() && updated?.postId == id) saved = updated;
    });
    try {
      final deletedId = await context.push<int>('/posts/$id');
      if (!current()) return;
      if (deletedId == id) {
        widget.onDeleted?.call();
      } else if (saved case final updated?) {
        _applyEdit(updated);
      }
    } finally {
      receipt.close();
    }
  }

  /// 跳转帖子编辑页并在返回时校验会话、API 实例与 `postId` 未变化后写回更新。
  Future<void> _editPost() async {
    if (!requireAuthenticatedAction(context, ref)) return;
    final tokens = ref.read(tokenStoreProvider);
    if (tokens.isSessionChanging) return;
    final revision = tokens.revision;
    final api = ref.read(postsApiProvider);
    final id = _post.postId;
    final updated = await context.push<V2Post>('/posts/$id/edit');
    if (!mounted ||
        tokens.revision != revision ||
        tokens.isSessionChanging ||
        !identical(api, ref.read(postsApiProvider)) ||
        _post.postId != id ||
        updated == null ||
        updated.postId != id) {
      return;
    }
    _applyEdit(updated);
  }

  /// 应用编辑后的帖子副本，优先回调 `onEdited`，未传入时回退至 `onChanged`。
  void _applyEdit(V2Post updated) {
    setState(() => _post = updated);
    (widget.onEdited ?? widget.onChanged)?.call(updated);
  }

  /// 分发右上角“更多”弹出菜单中的各项动作。
  void _handleMenu(String value) {
    switch (value) {
      case 'edit':
        _editPost();
        break;
      case 'delete':
        _deletePost();
        break;
      case 'quote':
        _quotePost();
        break;
      case 'profile_pin':
      case 'profile_unpin':
        widget.onChangeProfilePin?.call(value == 'profile_pin');
        break;
      case 'not_interested':
      case 'show_less':
        _sendFeedback(value);
        break;
      case 'knowledge':
        if (requireAuthenticatedAction(context, ref)) {
          openAiConversation(context, knowledge: true);
        }
        break;
      case 'report':
        if (requireAuthenticatedAction(context, ref)) {
          widget.onReport?.call();
        }
        break;
    }
  }

  /// 将 ISO 时间格式化为面向当前语言环境的相对时间（如“5 分钟前”）。
  String _formatDate(BuildContext context, String iso) {
    return formatRelativeTime(iso, locale: Localizations.localeOf(context));
  }

  /// 将 ISO 时间格式化为完整绝对时间戳（用于 Tooltip 或聚焦态展示）。
  String _fullDate(BuildContext context, String iso) {
    return formatFullTimestamp(iso, locale: Localizations.localeOf(context));
  }

  /// 判断纯文本正文是否超过列表态折叠阈值（超过 320 字符或至少 7 个换行符）。
  bool get _isLongPlainText {
    if (_post.content.length > 320) return true;
    return '\n'.allMatches(_post.content).length >= 7;
  }

  /// 构建帖子右上角操作菜单，按作者编辑/删除权限与主页置顶能力动态裁剪菜单项。
  Widget _buildPopupMenu(AppLocalizations l10n, Color muted) {
    return SizedBox(
      height: 28,
      width: 28,
      child: PopupMenuButton<String>(
        key: Key('post-more-button-${_post.postId}'),
        padding: EdgeInsets.zero,
        tooltip: l10n.t('common.more'),
        icon: Icon(Icons.more_horiz, size: 18, color: muted),
        onSelected: _handleMenu,
        itemBuilder: (_) => [
          if (widget.onChangeProfilePin != null)
            PopupMenuItem(
              value: widget.profilePinned ? 'profile_unpin' : 'profile_pin',
              child: Text(
                l10n.t(
                  widget.profilePinned
                      ? 'profile.pin.clear'
                      : 'profile.pin.set',
                ),
              ),
            ),
          if (_post.viewerState.canDelete) ...[
            PopupMenuItem(
              value: 'edit',
              child: Text(l10n.t('common.edit')),
            ),
            PopupMenuItem(
              value: 'delete',
              child: Text(l10n.t('common.delete')),
            ),
          ],
          PopupMenuItem(
            value: 'quote',
            child: Text(l10n.t('post.quote.menu')),
          ),
          PopupMenuItem(
            value: 'not_interested',
            child: Text(l10n.t('post.feedback.not_interested')),
          ),
          PopupMenuItem(
            value: 'show_less',
            child: Text(l10n.t('post.feedback.show_less')),
          ),
          PopupMenuItem(
            value: 'knowledge',
            child: Text(l10n.t('ai.knowledge.title')),
          ),
          PopupMenuItem(
            value: 'report',
            child: Text(l10n.t('common.report')),
          ),
        ],
      ),
    );
  }

  /// 构建帖子主体与扩展区块：Markdown/纯文本正文（含展开收起）、位置与话题胶囊、链接预览、媒体网格与投票卡片。
  List<Widget> _buildBodyAndExtras(
    BuildContext context,
    ThemeData theme,
    ColorScheme scheme,
    AppLocalizations l10n, {
    required bool expandPlainText,
    required double bodyFontSize,
  }) {
    return [
      if (_post.markdown case final source?) ...[
        const SizedBox(height: 8),
        PostMarkdownBody(source: source),
      ] else if (_post.content.isNotEmpty) ...[
        const SizedBox(height: 8),
        AnimatedSize(
          duration: AppMotion.resolve(context, AppMotion.base),
          curve: AppMotion.emphasizedDecelerate,
          alignment: Alignment.topLeft,
          child: (!expandPlainText && _isLongPlainText && !_expandedText)
              ? Text(
                  _post.content,
                  maxLines: 8,
                  overflow: TextOverflow.ellipsis,
                  style: theme.textTheme.bodyLarge?.copyWith(
                    fontSize: bodyFontSize,
                    height: expandPlainText ? 1.65 : 1.62,
                  ),
                )
              : SelectableText(
                  _post.content,
                  style: theme.textTheme.bodyLarge?.copyWith(
                    fontSize: bodyFontSize,
                    height: expandPlainText ? 1.65 : 1.62,
                  ),
                ),
        ),
        if (!expandPlainText && _isLongPlainText)
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: GestureDetector(
              onTap: () => setState(() => _expandedText = !_expandedText),
              child: Text(
                l10n.t(_expandedText ? 'post.show_less' : 'post.show_more'),
                style: theme.textTheme.labelMedium?.copyWith(
                  color: scheme.primary,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
          ),
      ],
      if (_post.tags.isNotEmpty || _post.location.isNotEmpty) ...[
        const SizedBox(height: AppGap.sm),
        Wrap(
          spacing: 6,
          runSpacing: 6,
          children: [
            if (_post.location.isNotEmpty)
              PillTag(icon: Icons.place_outlined, label: _post.location),
            for (final tag in _post.tags) PillTag(label: '#$tag'),
          ],
        ),
      ],
      ContentLinkPreview(content: _post.content, markdown: _post.markdown),
      if (_post.media.isNotEmpty) ...[
        const SizedBox(height: 10),
        _MediaGrid(media: _post.media),
      ],
      if (_post.poll case final poll?)
        PostPollCard(
          key: ValueKey((_post.postId, poll.pollId)),
          postId: _post.postId,
          poll: poll,
        ),
    ];
  }

  /// 构建底部互动条：聚焦态采用等宽铺满布局且隐藏重复计数，信息流列表态展示各指标计数并将收藏按钮置右。
  Widget _buildActionBar(
    AppLocalizations l10n,
    ColorScheme scheme,
    SocialColors social, {
    required bool fullWidth,
    required double iconSize,
  }) {
    final bookmarkLabel = l10n.t(
      _post.viewerState.isBookmarked ? 'common.unbookmark' : 'common.bookmark',
    );
    if (fullWidth) {
      return Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          _ActionButton(
            icon: Icons.chat_bubble_outline,
            label: l10n.t('common.comment'),
            iconSize: iconSize,
            count: null,
            activeColor: scheme.primary,
            onTap: _openPost,
          ),
          _ActionButton(
            key: Key('post-retweet-button-${_post.postId}'),
            icon: Icons.repeat_rounded,
            label: l10n.t('post.quote.menu'),
            iconSize: iconSize,
            count: null,
            activeColor: social.repost,
            onTap: _quotePost,
          ),
          Semantics(
            button: true,
            label: l10n.t(
              _post.viewerState.isLiked ? 'common.unlike' : 'common.like',
            ),
            child: SocialLikeButton(
              liked: _post.viewerState.isLiked,
              count: _post.stats.likesCount,
              iconSize: iconSize,
              showZero: false,
              onTap: _toggleLike,
            ),
          ),
          _ActionButton(
            icon: _post.viewerState.isBookmarked
                ? Icons.bookmark
                : Icons.bookmark_border,
            label: bookmarkLabel,
            iconSize: iconSize,
            count: null,
            active: _post.viewerState.isBookmarked,
            activeColor: social.bookmark,
            onTap: _toggleBookmark,
          ),
        ],
      );
    }

    return Row(
      children: [
        _ActionButton(
          icon: Icons.chat_bubble_outline,
          label: l10n.t('common.comment'),
          iconSize: iconSize,
          count: _post.stats.commentsCount,
          hideZero: true,
          activeColor: scheme.primary,
          onTap: _openPost,
        ),
        const SizedBox(width: 20),
        _ActionButton(
          key: Key('post-retweet-button-${_post.postId}'),
          icon: Icons.repeat_rounded,
          label: l10n.t('post.quote.menu'),
          iconSize: iconSize,
          count: _post.stats.retweetsCount,
          hideZero: true,
          activeColor: social.repost,
          onTap: _quotePost,
        ),
        const SizedBox(width: 20),
        Semantics(
          button: true,
          label: l10n.t(
            _post.viewerState.isLiked ? 'common.unlike' : 'common.like',
          ),
          child: SocialLikeButton(
            liked: _post.viewerState.isLiked,
            count: _post.stats.likesCount,
            iconSize: iconSize,
            showZero: false,
            onTap: _toggleLike,
          ),
        ),
        const Spacer(),
        _ActionButton(
          icon: _post.viewerState.isBookmarked
              ? Icons.bookmark
              : Icons.bookmark_border,
          label: bookmarkLabel,
          iconSize: iconSize,
          count: null,
          active: _post.viewerState.isBookmarked,
          activeColor: social.bookmark,
          onTap: _toggleBookmark,
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final muted = scheme.onSurfaceVariant;
    final displayName = _post.author.displayName.isEmpty
        ? _post.author.username
        : _post.author.displayName;

    Widget avatar = Pressable(
      onTap: () => context.push('/users/${_post.author.userId}'),
      child: AppAvatar(
        url: _post.author.avatarUrl,
        size: widget.focused ? 46 : 40,
        name: displayName,
        seed: _post.author.userId,
      ),
    );
    if (widget.avatarHeroTag != null) {
      avatar = Hero(tag: widget.avatarHeroTag!, child: avatar);
    }

    // 分支一：帖子详情页聚焦布局（放大头像与正文、完整发布时间、独立统计行和铺满操作栏）。
    if (widget.focused) {
      return SurfaceCard(
        radius: AppRadius.card,
        padding: const EdgeInsets.fromLTRB(18, 18, 18, 14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                avatar,
                const SizedBox(width: 12),
                Expanded(
                  child: GestureDetector(
                    onTap: () =>
                        context.push('/users/${_post.author.userId}'),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            Flexible(
                              child: Text(
                                displayName,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: theme.textTheme.titleMedium?.copyWith(
                                  fontSize: 16,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            ),
                            if (_post.author.verified) ...[
                              const SizedBox(width: 4),
                              Icon(
                                Icons.verified,
                                size: 16,
                                color: scheme.primary,
                              ),
                            ],
                          ],
                        ),
                        Text(
                          '@${_post.author.username}',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: theme.textTheme.bodySmall?.copyWith(
                            color: social.inkTertiary,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
                _buildPopupMenu(l10n, muted),
              ],
            ),
            const SizedBox(height: 4),
            ..._buildBodyAndExtras(
              context,
              theme,
              scheme,
              l10n,
              expandPlainText: true,
              bodyFontSize: 17,
            ),
            const SizedBox(height: 12),
            Text(
              _fullDate(context, _post.createdAt),
              style: theme.textTheme.bodySmall?.copyWith(
                color: social.inkTertiary,
              ),
            ),
            const SizedBox(height: 12),
            Divider(height: 1, thickness: 1, color: social.divider),
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 10),
              child: Wrap(
                spacing: 18,
                runSpacing: 6,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  _StatCountItem(
                    count: _post.stats.retweetsCount,
                    label: l10n.t('post.stats.reposts'),
                  ),
                  Tooltip(
                    message: l10n.t('post.likers.title'),
                    child: InkWell(
                      borderRadius: BorderRadius.circular(6),
                      onTap: widget.onOpenLikers,
                      child: Padding(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 2,
                          vertical: 2,
                        ),
                        child: _StatCountItem(
                          count: _post.stats.likesCount,
                          label: l10n.t('post.stats.likes'),
                        ),
                      ),
                    ),
                  ),
                  _StatCountItem(
                    count: _post.stats.commentsCount,
                    label: l10n.t('post.stats.comments'),
                  ),
                ],
              ),
            ),
            Divider(height: 1, thickness: 1, color: social.divider),
            const SizedBox(height: 6),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 4),
              child: _buildActionBar(
                l10n,
                scheme,
                social,
                fullWidth: true,
                iconSize: 21,
              ),
            ),
          ],
        ),
      );
    }

    // 分支二：信息流/搜索页列表卡片布局（整卡点击进入详情，含可选主页置顶标记与单行元信息头）。
    final tertiaryInk = social.inkTertiary;
    return SurfaceCard(
      radius: AppRadius.card,
      padding: const EdgeInsets.fromLTRB(16, 16, 16, 12),
      onTap: _openPost,
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          avatar,
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                if (widget.profilePinned)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 4),
                    child: Row(
                      children: [
                        Icon(Icons.push_pin_rounded, size: 13, color: muted),
                        const SizedBox(width: 4),
                        Text(
                          l10n.t('profile.pin.label'),
                          style: theme.textTheme.labelSmall?.copyWith(
                            color: muted,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ],
                    ),
                  ),
                Row(
                  crossAxisAlignment: CrossAxisAlignment.center,
                  children: [
                    Expanded(
                      child: Row(
                        children: [
                          Flexible(
                            child: Text(
                              displayName,
                              overflow: TextOverflow.ellipsis,
                              maxLines: 1,
                              style: theme.textTheme.bodyMedium?.copyWith(
                                fontSize: 15,
                                fontWeight: FontWeight.w600,
                                height: 1.25,
                              ),
                            ),
                          ),
                          if (_post.author.verified) ...[
                            const SizedBox(width: 3),
                            Icon(
                              Icons.verified,
                              size: 15,
                              color: scheme.primary,
                            ),
                          ],
                          const SizedBox(width: 6),
                          Flexible(
                            child: Text(
                              '@${_post.author.username}',
                              style: theme.textTheme.bodySmall?.copyWith(
                                fontSize: 13,
                                color: tertiaryInk,
                                height: 1.25,
                              ),
                              overflow: TextOverflow.ellipsis,
                              maxLines: 1,
                            ),
                          ),
                          Text(
                            ' · ',
                            style: theme.textTheme.bodySmall?.copyWith(
                              fontSize: 13,
                              color: tertiaryInk,
                            ),
                          ),
                          Tooltip(
                            message: _fullDate(
                              context,
                              _post.createdAt,
                            ),
                            child: Text(
                              _formatDate(context, _post.createdAt),
                              style: theme.textTheme.bodySmall?.copyWith(
                                fontSize: 13,
                                color: tertiaryInk,
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                    _buildPopupMenu(l10n, muted),
                  ],
                ),
                ..._buildBodyAndExtras(
                  context,
                  theme,
                  scheme,
                  l10n,
                  expandPlainText: false,
                  bodyFontSize: 15.5,
                ),
                const SizedBox(height: 8),
                _buildActionBar(
                  l10n,
                  scheme,
                  social,
                  fullWidth: false,
                  iconSize: 18,
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// 详情页聚焦卡片统计行中的单个“数字 + 标签”展示项，数字变更时平滑滚动过渡。
class _StatCountItem extends StatelessWidget {
  const _StatCountItem({required this.count, required this.label});

  final int count;
  final String label;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        AnimatedCount(
          count: count,
          style: theme.textTheme.bodyMedium?.copyWith(
            fontWeight: FontWeight.w600,
          ),
        ),
        const SizedBox(width: 4),
        Text(
          label,
          style: theme.textTheme.bodySmall?.copyWith(
            color: theme.colorScheme.onSurfaceVariant,
          ),
        ),
      ],
    );
  }
}

/// 引用转发附言输入弹窗，确认后向调用方返回去除首尾空白的附言文本。
class _QuotePostDialog extends StatefulWidget {
  const _QuotePostDialog({required this.l10n});

  final AppLocalizations l10n;

  @override
  State<_QuotePostDialog> createState() => _QuotePostDialogState();
}

class _QuotePostDialogState extends State<_QuotePostDialog> {
  late final TextEditingController _controller;

  @override
  void initState() {
    super.initState();
    _controller = TextEditingController();
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final l10n = widget.l10n;
    return AlertDialog(
      title: Text(l10n.t('post.quote.title')),
      content: TextField(
        controller: _controller,
        minLines: 3,
        maxLines: 6,
        decoration: InputDecoration(
          border: const OutlineInputBorder(),
          hintText: l10n.t('post.quote.hint'),
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(context),
          child: Text(l10n.t('common.cancel')),
        ),
        FilledButton(
          onPressed: () => Navigator.pop(context, _controller.text.trim()),
          child: Text(l10n.t('common.post')),
        ),
      ],
    );
  }
}

/// 帖子多媒体分流渲染器。
///
/// 将公开图片汇总交给 `_PublicMediaGrid` 拼图展示，将受鉴权保护的私密附件交由 `PrivateAttachmentButton`，
/// 公开视频则渲染内嵌播放器与复制视频链接按钮。
class _MediaGrid extends ConsumerWidget {
  const _MediaGrid({required this.media});
  final List<V2MediaAsset> media;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final publicImages = media
        .where((asset) => !asset.usesContentRoute && !asset.isVideo)
        .toList();
    final attachments = media.where(
      (asset) => asset.usesContentRoute || asset.isVideo,
    );
    if (attachments.isEmpty) return _PublicMediaGrid(media: publicImages);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (publicImages.isNotEmpty) _PublicMediaGrid(media: publicImages),
        for (final asset in attachments)
          Padding(
            key: ValueKey(asset.mediaId),
            padding: const EdgeInsets.only(top: 4),
            child: asset.usesContentRoute
                ? PrivateAttachmentButton(asset: asset)
                : _publicVideo(context, ref, asset),
          ),
      ],
    );
  }

  /// 构建公开视频区块：校验 URL 合法且仅限无凭证的 http/https 地址，合法时附带视频播放器与复制链接按钮。
  Widget _publicVideo(BuildContext context, WidgetRef ref, V2MediaAsset asset) {
    final l10n = AppLocalizations.of(context);
    final label = l10n.t('media.copy_video_link');
    final url = asset.publicUrl.trim().isEmpty
        ? null
        : Uri.tryParse(
            ref.watch(assetUrlResolverProvider).resolve(asset.publicUrl),
          );
    final canCopy =
        url != null &&
        (url.scheme == 'http' || url.scheme == 'https') &&
        url.host.isNotEmpty &&
        url.userInfo.isEmpty;
    final copyLink = Tooltip(
      message: label,
      child: OutlinedButton.icon(
        onPressed: canCopy
            ? () async {
                try {
                  await Clipboard.setData(ClipboardData(text: url.toString()));
                  if (!context.mounted) return;
                  ScaffoldMessenger.of(context).showSnackBar(
                    SnackBar(content: Text(l10n.t('media.video_link_copied'))),
                  );
                } on PlatformException catch (error) {
                  if (!context.mounted) return;
                  ScaffoldMessenger.of(context).showSnackBar(
                    SnackBar(content: Text(ErrorView.describe(context, error))),
                  );
                }
              }
            : null,
        icon: const Icon(Icons.video_file_outlined),
        label: Text(
          asset.fileName.isEmpty ? label : asset.fileName,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
      ),
    );
    if (!canCopy) return copyLink;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        PublicVideoPlayer(
          key: ValueKey(url),
          url: url,
          label: asset.fileName.isEmpty
              ? l10n.t('media.open_video')
              : asset.fileName,
        ),
        copyLink,
      ],
    );
  }
}

/// 公开图片自适应多图拼图网格。
///
/// 按数量分别渲染 1 图（16:10 中图）、2 图（16:9 双列）、3 图（左大右二 16:10）与 4 图（2x2 网格），
/// 开启 B13 变体时网格优先加载缩略/中等图与 BlurHash 占位，点击灯箱加载原图并通过共享 `heroTag` 转场。
class _PublicMediaGrid extends ConsumerWidget {
  const _PublicMediaGrid({required this.media});
  final List<V2MediaAsset> media;

  /// 打开全屏图片灯箱并传入全部公开图片的原图地址与无障碍描述。
  void _open(BuildContext context, int index, bool b13Enabled) {
    showMediaLightbox(
      context: context,
      items: media
          .indexed.map(
            (entry) => MediaLightboxItem(
              heroTag: (context, entry.$1),
              url: selectB13MediaUrl(
                entry.$2,
                slot: B13MediaVariantSlot.original,
                enabled: b13Enabled,
              ),
              altText: entry.$2.altText,
              description: entry.$2.description,
            ),
          )
          .toList(growable: false),
      initialIndex: index,
    );
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    if (media.isEmpty) return const SizedBox.shrink();
    final l10n = AppLocalizations.of(context);
    final b13Enabled = ref.watch(b13MediaMultipartEnabledProvider);
    final radius = BorderRadius.circular(AppRadius.tile);
    Widget frame(Widget child) =>
        ClipRSuperellipse(borderRadius: radius, child: child);

    if (media.length == 1) {
      final first = media.first;
      return frame(
        Tooltip(
          message: l10n.t('media.open'),
          child: InkWell(
            onTap: () => _open(context, 0, b13Enabled),
            child: AspectRatio(
              aspectRatio: 16 / 10,
              child: AppMediaImage(
                heroTag: (context, 0),
                url: selectB13MediaUrl(
                  first,
                  slot: B13MediaVariantSlot.medium,
                  enabled: b13Enabled,
                ),
                blurhash: b13Enabled ? first.blurhash : null,
                borderRadius: BorderRadius.zero,
              ),
            ),
          ),
        ),
      );
    }

    if (media.length == 2) {
      final cellRadius = BorderRadius.circular(4);
      return frame(
        AspectRatio(
          aspectRatio: 16 / 9,
          child: Row(
            children: [
              for (var i = 0; i < 2; i++) ...[
                if (i > 0) const SizedBox(width: 3),
                Expanded(
                  child: InkWell(
                    onTap: () => _open(context, i, b13Enabled),
                    child: AppMediaImage(
                      heroTag: (context, i),
                      url: selectB13MediaUrl(
                        media[i],
                        slot: B13MediaVariantSlot.thumb,
                        enabled: b13Enabled,
                      ),
                      blurhash: b13Enabled ? media[i].blurhash : null,
                      height: double.infinity,
                      borderRadius: cellRadius,
                    ),
                  ),
                ),
              ],
            ],
          ),
        ),
      );
    }

    if (media.length == 3) {
      final cellRadius = BorderRadius.circular(4);
      return frame(
        AspectRatio(
          aspectRatio: 16 / 10,
          child: Row(
            children: [
              Expanded(
                child: InkWell(
                  onTap: () => _open(context, 0, b13Enabled),
                  child: AppMediaImage(
                    heroTag: (context, 0),
                    url: selectB13MediaUrl(
                      media[0],
                      slot: B13MediaVariantSlot.thumb,
                      enabled: b13Enabled,
                    ),
                    blurhash: b13Enabled ? media[0].blurhash : null,
                    height: double.infinity,
                    borderRadius: cellRadius,
                  ),
                ),
              ),
              const SizedBox(width: 3),
              Expanded(
                child: Column(
                  children: [
                    Expanded(
                      child: InkWell(
                        onTap: () => _open(context, 1, b13Enabled),
                        child: AppMediaImage(
                          heroTag: (context, 1),
                          url: selectB13MediaUrl(
                            media[1],
                            slot: B13MediaVariantSlot.thumb,
                            enabled: b13Enabled,
                          ),
                          blurhash: b13Enabled ? media[1].blurhash : null,
                          width: double.infinity,
                          height: double.infinity,
                          borderRadius: cellRadius,
                        ),
                      ),
                    ),
                    const SizedBox(height: 3),
                    Expanded(
                      child: InkWell(
                        onTap: () => _open(context, 2, b13Enabled),
                        child: AppMediaImage(
                          heroTag: (context, 2),
                          url: selectB13MediaUrl(
                            media[2],
                            slot: B13MediaVariantSlot.thumb,
                            enabled: b13Enabled,
                          ),
                          blurhash: b13Enabled ? media[2].blurhash : null,
                          width: double.infinity,
                          height: double.infinity,
                          borderRadius: cellRadius,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      );
    }

    final count = media.length.clamp(0, 4);
    final cellRadius = BorderRadius.circular(4);
    return frame(
      GridView.count(
        crossAxisCount: 2,
        shrinkWrap: true,
        physics: const NeverScrollableScrollPhysics(),
        mainAxisSpacing: 3,
        crossAxisSpacing: 3,
        childAspectRatio: 1.35,
        children: [
          for (var i = 0; i < count; i++)
            Tooltip(
              message: l10n.t('media.open'),
              child: InkWell(
                onTap: () => _open(context, i, b13Enabled),
                child: AppMediaImage(
                  heroTag: (context, i),
                  url: selectB13MediaUrl(
                    media[i],
                    slot: B13MediaVariantSlot.thumb,
                    enabled: b13Enabled,
                  ),
                  blurhash: b13Enabled ? media[i].blurhash : null,
                  borderRadius: cellRadius,
                ),
              ),
            ),
        ],
      ),
    );
  }
}

/// 帖子操作栏通用图标按钮，集成悬停圆底高亮、按压回弹/触觉反馈、激活态弹簧动效与数字滚动动画。
class _ActionButton extends StatefulWidget {
  const _ActionButton({
    super.key,
    required this.icon,
    required this.label,
    required this.count,
    required this.onTap,
    this.active = false,
    this.activeColor,
    this.iconSize = 18,
    this.hideZero = false,
  });

  final IconData icon;
  final String label;
  final int? count;
  final VoidCallback onTap;
  final bool active;
  final Color? activeColor;
  final double iconSize;
  final bool hideZero;

  @override
  State<_ActionButton> createState() => _ActionButtonState();
}

class _ActionButtonState extends State<_ActionButton> {
  bool _hovered = false;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final accent = widget.activeColor ?? theme.colorScheme.primary;
    final color = widget.active
        ? accent
        : (_hovered ? accent : theme.colorScheme.onSurfaceVariant);
    final count = widget.count;
    final showCount = count != null && !(widget.hideZero && count <= 0);

    return Tooltip(
      message: widget.label,
      child: MouseRegion(
        cursor: SystemMouseCursors.click,
        onEnter: (_) => setState(() => _hovered = true),
        onExit: (_) => setState(() => _hovered = false),
        child: Pressable(
          scale: 0.92,
          haptic: HapticKind.selection,
          onTap: widget.onTap,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 4),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                AnimatedContainer(
                  duration: AppMotion.fast,
                  width: 28,
                  height: 28,
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    color: _hovered
                        ? accent.withValues(alpha: 0.10)
                        : Colors.transparent,
                  ),
                  alignment: Alignment.center,
                  child: SpringPop(
                    value: widget.active,
                    child: Icon(widget.icon, size: widget.iconSize, color: color),
                  ),
                ),
                if (showCount) ...[
                  const SizedBox(width: 2),
                  AnimatedCount(
                    count: count,
                    hideZero: widget.hideZero,
                    style: theme.textTheme.labelMedium?.copyWith(
                      color: color,
                      fontWeight: widget.active
                          ? FontWeight.w600
                          : FontWeight.w500,
                    ),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}
