// 群组帖子卡片组件，供群组详情页与跨群帖子聚合流复用。
// 负责展示作者与来源群信息、置顶/公告标记、Markdown 或纯文本正文、链接预览、内嵌投票、可灯箱放大的图片网格以及互动与管理操作栏。

import 'package:flutter/material.dart';
import 'package:intl/intl.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/app_avatar.dart';
import '../../../shared/widgets/media_lightbox.dart';
import '../../links/presentation/content_link_preview.dart';
import '../../posts/presentation/post_poll_card.dart';
import '../../posts/presentation/post_markdown_body.dart';
import '../domain/group_models.dart';

/// 群内帖子展示卡片，将帖子内容渲染与点赞、置顶、删除、举报等交互回调解耦给上层页面管理。
class GroupPostCard extends StatelessWidget {
  /// 构造群内帖子卡片。
  const GroupPostCard({
    super.key,
    required this.post,
    this.groupName,
    this.canWrite = false,
    this.showModerationActions = true,
    required this.onTap,
    required this.onLike,
    this.onPin,
    this.onDelete,
    required this.onReport,
  });

  /// 待展示的群内帖子实体。
  final V2GroupPost post;

  /// 可选的所属群名称；在跨群聚合流中展示以区分来源群组。
  final String? groupName;

  /// 当前用户在该群组是否拥有写权限，透传给内嵌投票卡片控制投票按钮可用性。
  final bool canWrite;

  /// 是否显示置顶与删除等管理操作入口（只读动态卡片可关闭）。
  final bool showModerationActions;
  final VoidCallback onTap;

  /// 点赞回调；为 `null` 时禁用按钮（常用于操作在途防重复点击）。
  final VoidCallback? onLike;

  /// 置顶切换回调；为 `null` 时禁用置顶按钮。
  final VoidCallback? onPin;

  /// 删除帖子回调；为 `null` 时菜单项置灰禁用。
  final VoidCallback? onDelete;
  final VoidCallback onReport;

  /// 将服务端 ISO 时间字符串格式化为本地短日期与时分，解析失败时原样回退展示。
  String _formatDate(String iso) {
    final dt = DateTime.tryParse(iso);
    if (dt == null) return iso;
    return DateFormat.MMMd().add_Hm().format(dt.toLocal());
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    return InkWell(
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 14, 16, 10),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            // 顶部元信息行：头像、作者名称、来源群名与发布时间，以及右侧置顶/公告状态图标。
            Row(
              children: [
                AppAvatar(url: post.author.avatarUrl, size: 36),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        post.author.displayName.isEmpty
                            ? post.author.username
                            : post.author.displayName,
                        style: theme.textTheme.titleSmall?.copyWith(
                          fontWeight: FontWeight.w600,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                      Text(
                        [
                          if (groupName != null) groupName!,
                          _formatDate(post.createdAt),
                        ].join(' · '),
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: theme.colorScheme.onSurfaceVariant,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ],
                  ),
                ),
                if (post.isPinned)
                  Icon(
                    Icons.push_pin,
                    size: 16,
                    color: theme.colorScheme.primary,
                  ),
                if (post.isAnnouncement)
                  Padding(
                    padding: const EdgeInsets.only(left: 4),
                    child: Icon(
                      Icons.campaign,
                      size: 16,
                      color: theme.colorScheme.primary,
                    ),
                  ),
              ],
            ),
            const SizedBox(height: 8),
            // 优先渲染 Markdown 富文本正文，缺失时回落为纯文本摘要。
            if (post.markdown case final source?)
              PostMarkdownBody(source: source)
            else
              Text(post.content, style: theme.textTheme.bodyMedium),
            ContentLinkPreview(content: post.content, markdown: post.markdown),
            // 投票卡片使用 `(groupId, postId, pollId)` 复合键，避免列表复用或跨群切换时串用投票状态。
            if (post.poll case final poll?)
              PostPollCard(
                key: ValueKey((post.groupId, post.postId, poll.pollId)),
                groupId: post.groupId,
                postId: post.postId,
                poll: poll,
                canWrite: canWrite,
              ),
            if (post.mediaUrls.isNotEmpty) ...[
              const SizedBox(height: 8),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  for (var i = 0; i < post.mediaUrls.length; i++)
                    Tooltip(
                      message: l10n.t('media.open'),
                      child: InkWell(
                        borderRadius: BorderRadius.circular(AppRadius.inner),
                        onTap: () => showMediaLightbox(
                          context: context,
                          // Hero 标签绑定当前卡片 `context` 与图片索引，避免同屏多张帖子引用相同 URL 时 Hero 冲突。
                          items: post.mediaUrls
                              .indexed.map((entry) => MediaLightboxItem(url: entry.$2, heroTag: (context, entry.$1)))
                              .toList(growable: false),
                          initialIndex: i,
                        ),
                        child: AppMediaImage(
                          heroTag: (context, i),
                          url: post.mediaUrls[i],
                          width: 108,
                          height: 108,
                          borderRadius: BorderRadius.circular(AppRadius.inner),
                        ),
                      ),
                    ),
                ],
              ),
            ],
            const SizedBox(height: 6),
            // 底部操作栏：点赞、评论数统计、可选置顶按钮与更多（举报/删除）弹出菜单。
            Row(
              children: [
                Tooltip(
                  message: l10n.t(
                    post.isLikedByMe ? 'common.unlike' : 'common.like',
                  ),
                  child: TextButton.icon(
                    onPressed: onLike,
                    icon: Icon(
                      post.isLikedByMe ? Icons.favorite : Icons.favorite_border,
                      size: 18,
                    ),
                    label: Text('${post.likesCount}'),
                  ),
                ),
                Semantics(
                  label: l10n.t('post.stats.comments'),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: AppGap.md,
                      vertical: AppGap.sm,
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(
                          Icons.mode_comment_outlined,
                          size: 18,
                          color: theme.colorScheme.onSurfaceVariant,
                        ),
                        const SizedBox(width: AppGap.sm),
                        Text(
                          '${post.commentsCount}',
                          style: theme.textTheme.labelLarge?.copyWith(
                            color: theme.colorScheme.onSurfaceVariant,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
                const Spacer(),
                if (showModerationActions)
                  IconButton(
                    tooltip: post.isPinned
                        ? l10n.t('group.unpin')
                        : l10n.t('group.pin'),
                    onPressed: onPin,
                    icon: Icon(
                      post.isPinned ? Icons.push_pin : Icons.push_pin_outlined,
                    ),
                  ),
                PopupMenuButton<String>(
                  icon: const Icon(Icons.more_horiz),
                  onSelected: (value) {
                    if (value == 'delete') onDelete?.call();
                    if (value == 'report') onReport();
                  },
                  itemBuilder: (context) => [
                    PopupMenuItem(
                      value: 'report',
                      child: Text(l10n.t('common.report')),
                    ),
                    if (showModerationActions)
                      PopupMenuItem(
                        value: 'delete',
                        enabled: onDelete != null,
                        child: Text(l10n.t('common.delete')),
                      ),
                  ],
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}
