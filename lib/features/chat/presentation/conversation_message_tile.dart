part of 'conversation_screen.dart';

class _MessageBubble extends StatelessWidget {
  const _MessageBubble({
    super.key,
    required this.message,
    required this.revealQuote,
    required this.formatTime,
    required this.isSelf,
    required this.samePrev,
    required this.sameNext,
    required this.maxWidth,
    required this.motionKey,
    required this.animateEntrance,
    required this.showReadReceipt,
    this.onDelete,
    this.onReply,
    this.onReact,
  });

  final V2DirectMessage message;
  final ValueChanged<int> revealQuote;
  final String Function(String) formatTime;
  final bool isSelf;
  final bool samePrev;
  final bool sameNext;
  final double maxWidth;
  final GlobalKey motionKey;
  final bool animateEntrance;
  final bool showReadReceipt;
  final VoidCallback? onDelete;
  final VoidCallback? onReply;
  final ValueChanged<String>? onReact;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final l10n = AppLocalizations.of(context);
    final child = ChatMessageBubble(
      author: message.author,
      isSelf: isSelf,
      samePrev: samePrev,
      sameNext: sameNext,
      maxWidth: maxWidth,
      trailing: [
        if (onDelete != null)
          IconButton(
            key: ValueKey('dm-delete-${message.messageId}'),
            tooltip: AppLocalizations.of(context).t('chat.delete_message'),
            onPressed: onDelete,
            icon: const Icon(Icons.delete_outline, size: 18),
          ),
        if (isSelf) const SizedBox(width: 4),
      ],
      content: (textColor, secondaryColor) => [
        if (!isSelf && !samePrev && message.author.displayName.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(bottom: 3),
            child: Text(
              message.author.displayName,
              style: theme.textTheme.bodySmall?.copyWith(
                color: theme.colorScheme.primary,
                fontWeight: FontWeight.w700,
              ),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ),
        if (!message.isDeleted && message.replyTo != null) ...[
          ChatReplyQuote(
            replyTo: message.replyTo!,
            onTap: () => revealQuote(message.replyTo!.messageId),
          ),
          const SizedBox(height: 6),
        ],
        if (message.isDeleted ||
            message.content.isNotEmpty ||
            message.media.isEmpty)
          Text(
            message.isDeleted
                ? AppLocalizations.of(context).t('chat.deleted_message')
                : message.content.isEmpty
                ? '…'
                : message.content,
            style: theme.textTheme.bodyMedium?.copyWith(
              color: textColor,
              fontStyle: message.isDeleted || message.content.isEmpty
                  ? FontStyle.italic
                  : null,
            ),
          ),
        if (!message.isDeleted) ContentLinkPreview(content: message.content),
        if (!message.isDeleted && message.media.isNotEmpty)
          Wrap(
            spacing: 6,
            runSpacing: 4,
            children: [
              for (final asset in message.media)
                ChatAttachmentPreview.direct(media: asset),
            ],
          ),
        if (!message.isDeleted && message.reactions.isNotEmpty)
          Wrap(
            spacing: 6,
            children: [
              for (final reaction in message.reactions)
                ChatReactionChip(
                  key: ValueKey(
                    'dm-reaction-${message.messageId}-${reaction.emoji}',
                  ),
                  reaction: reaction,
                  onPressed: onReact == null
                      ? null
                      : () => onReact!(reaction.emoji),
                ),
            ],
          ),
        Wrap(
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            Text(
              formatTime(message.createdAt),
              style: theme.textTheme.bodySmall?.copyWith(
                color: secondaryColor,
                fontSize: 11,
              ),
            ),
            if (showReadReceipt)
              Padding(
                padding: const EdgeInsetsDirectional.only(start: 6),
                child: Text(
                  l10n.t('chat.dm.read'),
                  key: ValueKey('dm-read-${message.messageId}'),
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: secondaryColor,
                  ),
                ),
              ),
            if (!message.isDeleted) ...[
              IconButton(
                key: ValueKey('dm-reply-${message.messageId}'),
                tooltip: l10n.t('chat.reply'),
                visualDensity: VisualDensity.compact,
                onPressed: onReply,
                icon: Icon(
                  Icons.reply_rounded,
                  size: 18,
                  color: secondaryColor,
                ),
              ),
              PopupMenuButton<String>(
                key: ValueKey('dm-reaction-menu-${message.messageId}'),
                tooltip: l10n.t('chat.dm.react'),
                enabled: onReact != null,
                onSelected: onReact,
                icon: Icon(
                  Icons.add_reaction_outlined,
                  size: 18,
                  color: secondaryColor,
                ),
                itemBuilder: (_) => [
                  for (final emoji in const [
                    '👍',
                    '❤️',
                    '😂',
                    '🎉',
                    '😮',
                    '😢',
                  ])
                    PopupMenuItem(value: emoji, child: Text(emoji)),
                ],
              ),
            ],
          ],
        ),
      ],
    );
    return ChatMessageMotion(
      key: motionKey,
      enter: animateEntrance,
      actions: [
        (icon: Icons.reply_rounded, label: l10n.t('chat.reply'), run: onReply),
        (
          icon: Icons.thumb_up_outlined,
          label: '👍',
          run: onReact == null ? null : () => onReact!('👍'),
        ),
        (
          icon: Icons.delete_outline,
          label: l10n.t('chat.delete_message'),
          run: onDelete,
        ),
      ],
      child: child,
    );
  }
}
