part of 'notifications_screen.dart';

class _NotificationCard extends StatelessWidget {
  const _NotificationCard({
    required this.item,
    required this.isExpanded,
    required this.onExpand,
    required this.onOpen,
    required this.onRead,
    required this.onDelete,
    required this.onRestore,
  });

  final V2Notification item;
  final bool isExpanded;
  final VoidCallback onExpand;
  final VoidCallback onOpen;
  final Future<void> Function(bool) onRead;
  final Future<void> Function() onDelete;
  final Future<void> Function() onRestore;

  ({IconData icon, Color color}) _typeBadgeStyle(
    BuildContext context,
    V2Notification n,
  ) {
    final theme = Theme.of(context);
    final social = SocialColors.of(context);
    switch (n.type) {
      case 'like':
        return (icon: Icons.favorite, color: social.like);
      case 'comment':
      case 'reply':
      case 'group_comment':
        return (
          icon: Icons.chat_bubble_rounded,
          color: theme.colorScheme.primary,
        );
      case 'retweet':
      case 'repost':
        return (icon: Icons.repeat_rounded, color: social.repost);
      case 'follow':
        return (icon: Icons.person_add_rounded, color: const Color(0xFF7856FF));
      case 'mention':
        return (
          icon: Icons.alternate_email_rounded,
          color: theme.colorScheme.primary,
        );
      case 'login_alert':
      case 'security':
        return (icon: Icons.shield_outlined, color: theme.colorScheme.primary);
      default:
        if (n.type.startsWith('group')) {
          return (icon: Icons.groups_rounded, color: theme.colorScheme.primary);
        }
        return (
          icon: Icons.notifications_outlined,
          color: theme.colorScheme.onSurfaceVariant,
        );
    }
  }

  String _formatDate(String iso) {
    final dt = DateTime.tryParse(iso);
    if (dt == null) return iso;
    return DateFormat.yMd().add_Hm().format(dt.toLocal());
  }

  @override
  Widget build(BuildContext context) {
    final n = item;
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final social = SocialColors.of(context);
    final locale = Localizations.localeOf(context);
    final badge = _typeBadgeStyle(context, n);
    final formatted = formatSecurityMessage(n.message);
    final rowContent = AnimatedContainer(
      duration: AppMotion.resolve(context, AppMotion.base),
      decoration: BoxDecoration(
        color: n.readFlag
            ? social.surfaceCard
            : Color.alphaBlend(
                theme.colorScheme.primary.withValues(alpha: 0.045),
                social.surfaceCard,
              ),
        borderRadius: BorderRadius.circular(AppRadius.card),
        border: Border.all(
          color: theme.brightness == Brightness.dark
              ? Colors.white.withValues(alpha: 0.085)
              : const Color(0x140F172A),
          width: 1,
        ),
      ),
      child: InkWell(
        borderRadius: BorderRadius.circular(AppRadius.card),
        onTap: n.isDeleted ? null : onOpen,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(14, 14, 8, 14),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Container(
                width: 32,
                height: 32,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: badge.color.withValues(alpha: 0.12),
                  shape: BoxShape.circle,
                ),
                child: Icon(badge.icon, size: 16, color: badge.color),
              ),
              if (n.actor != null) ...[
                const SizedBox(width: 10),
                AppAvatar(
                  url: n.actor!.avatarUrl,
                  name: n.actor!.displayName,
                  seed: n.actor!.userId,
                  size: 36,
                ),
              ],
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        if (!n.readFlag) ...[
                          Container(
                            width: 6,
                            height: 6,
                            decoration: BoxDecoration(
                              color: theme.colorScheme.primary,
                              shape: BoxShape.circle,
                            ),
                          ),
                          const SizedBox(width: 6),
                        ],
                        Expanded(
                          child: Text(
                            n.title.isEmpty ? n.type : n.title,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: theme.textTheme.titleSmall?.copyWith(
                              fontWeight: n.readFlag
                                  ? FontWeight.w500
                                  : FontWeight.w600,
                            ),
                          ),
                        ),
                        const SizedBox(width: 8),
                        Flexible(
                          child: Tooltip(
                            message: _formatDate(n.createdAt),
                            child: Text(
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              n.isDeleted
                                  ? l10n.t('notification.deleted')
                                  : formatRelativeTime(
                                      n.createdAt,
                                      locale: locale,
                                    ),
                              style: theme.textTheme.labelSmall?.copyWith(
                                color: theme.colorScheme.onSurfaceVariant,
                              ),
                            ),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 4),
                    Text(
                      formatted.text,
                      maxLines: 3,
                      overflow: TextOverflow.ellipsis,
                      style: theme.textTheme.bodyMedium?.copyWith(
                        color: theme.colorScheme.onSurfaceVariant,
                        height: 1.4,
                      ),
                    ),
                    if (formatted.rawUserAgent != null) ...[
                      const SizedBox(height: 6),
                      InkWell(
                        borderRadius: BorderRadius.circular(8),
                        onTap: onExpand,
                        child: Padding(
                          padding: const EdgeInsets.symmetric(vertical: 2),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Icon(
                                isExpanded
                                    ? Icons.expand_less_rounded
                                    : Icons.devices_outlined,
                                size: 14,
                                color: theme.colorScheme.primary,
                              ),
                              const SizedBox(width: 4),
                              Flexible(
                                child: Text(
                                  l10n.t('notification.device_details'),
                                  style: theme.textTheme.labelSmall?.copyWith(
                                    color: theme.colorScheme.primary,
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                      if (isExpanded) ...[
                        const SizedBox(height: 6),
                        Container(
                          width: double.infinity,
                          padding: const EdgeInsets.all(10),
                          decoration: BoxDecoration(
                            color: social.surfaceSubtle,
                            borderRadius: BorderRadius.circular(12),
                          ),
                          child: SelectableText(
                            formatted.rawUserAgent!,
                            style: theme.textTheme.bodySmall?.copyWith(
                              fontFamily: 'monospace',
                              fontSize: 11,
                              color: theme.colorScheme.onSurfaceVariant,
                            ),
                          ),
                        ),
                      ],
                    ],
                  ],
                ),
              ),
              PopupMenuButton<String>(
                tooltip:
                    '${l10n.t('common.more')} · ${n.title.isEmpty ? n.type : n.title}',
                key: ValueKey('notification-actions-${n.notificationId}'),
                onSelected: (value) {
                  if (value == 'read') {
                    onRead(true);
                  }
                  if (value == 'unread') {
                    onRead(false);
                  }
                  if (value == 'delete') {
                    onDelete();
                  }
                  if (value == 'restore') {
                    onRestore();
                  }
                },
                itemBuilder: (_) => [
                  if (!n.readFlag && !n.isDeleted)
                    PopupMenuItem(
                      value: 'read',
                      child: Text(l10n.t('common.mark_read')),
                    ),
                  if (n.readFlag && !n.isDeleted)
                    PopupMenuItem(
                      value: 'unread',
                      child: Text(l10n.t('common.mark_unread')),
                    ),
                  if (!n.isDeleted)
                    PopupMenuItem(
                      value: 'delete',
                      child: Text(l10n.t('common.delete')),
                    ),
                  if (n.isDeleted)
                    PopupMenuItem(
                      value: 'restore',
                      child: Text(l10n.t('common.restore')),
                    ),
                ],
              ),
            ],
          ),
        ),
      ),
    );

    return Dismissible(
      key: ValueKey('notification-swipe-${n.notificationId}'),
      direction: n.isDeleted
          ? DismissDirection.startToEnd
          : DismissDirection.horizontal,
      dismissThresholds: const {
        DismissDirection.startToEnd: 0.35,
        DismissDirection.endToStart: 0.35,
      },
      background: Container(
        alignment: Alignment.centerLeft,
        padding: const EdgeInsets.only(left: 20),
        color: theme.colorScheme.primary.withValues(alpha: 0.14),
        child: Icon(
          n.isDeleted
              ? Icons.restore_from_trash
              : (n.readFlag ? Icons.mark_email_unread : Icons.mark_email_read),
          color: theme.colorScheme.primary,
        ),
      ),
      secondaryBackground: n.isDeleted
          ? null
          : Container(
              alignment: Alignment.centerRight,
              padding: const EdgeInsets.only(right: 20),
              color: theme.colorScheme.error.withValues(alpha: 0.14),
              child: Icon(Icons.delete_outline, color: theme.colorScheme.error),
            ),
      confirmDismiss: (direction) async {
        if (n.isDeleted) {
          unawaited(onRestore());
        } else if (direction == DismissDirection.startToEnd) {
          unawaited(onRead(!n.readFlag));
        } else {
          unawaited(onDelete());
        }
        return false;
      },
      child: rowContent,
    );
  }
}
