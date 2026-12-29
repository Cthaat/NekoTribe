part of 'channel_screen.dart';

class _ChannelMessageTile extends StatelessWidget {
  const _ChannelMessageTile({
    super.key,
    required this.motionKey,
    required this.enter,
    required this.message,
    required this.revealQuote,
    required this.timeLabel,
    required this.onReply,
    required this.onReact,
    required this.onReactionSelected,
    this.isSelf = false,
    this.samePrev = false,
    this.sameNext = false,
    this.maxWidth = 460,
    this.onPin,
    this.onEdit,
    this.onDelete,
    this.onOpenThread,
    this.readOnly = false,
  });

  final GlobalKey motionKey;
  final bool enter;
  final V2ChatMessage message;
  final ValueChanged<int> revealQuote;
  final String timeLabel;
  final VoidCallback onReply;
  final VoidCallback onReact;
  final ValueChanged<String> onReactionSelected;
  final bool isSelf;
  final bool samePrev;
  final bool sameNext;
  final double maxWidth;
  final VoidCallback? onPin;
  final VoidCallback? onEdit;
  final VoidCallback? onDelete;
  final VoidCallback? onOpenThread;
  final bool readOnly;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final displayName = message.author.displayName.isEmpty
        ? message.author.username
        : message.author.displayName;
    final menuButton = !readOnly
        ? PopupMenuButton<_ChannelMessageAction>(
            key: Key('chat-channel-more-${message.messageId}'),
            tooltip: l10n.t('common.more'),
            icon: Icon(
              Icons.more_horiz,
              size: 18,
              color: scheme.onSurfaceVariant,
            ),
            onSelected: (action) {
              switch (action) {
                case _ChannelMessageAction.reply:
                  onReply();
                  break;
                case _ChannelMessageAction.thread:
                  onOpenThread?.call();
                  break;
                case _ChannelMessageAction.react:
                  onReact();
                  break;
                case _ChannelMessageAction.pin:
                  onPin?.call();
                  break;
                case _ChannelMessageAction.edit:
                  onEdit?.call();
                  break;
                case _ChannelMessageAction.delete:
                  onDelete?.call();
                  break;
              }
            },
            itemBuilder: (context) => [
              PopupMenuItem(
                key: Key('chat-channel-reply-${message.messageId}'),
                value: _ChannelMessageAction.reply,
                child: ListTile(
                  dense: true,
                  leading: const Icon(Icons.reply_rounded),
                  title: Text(l10n.t('chat.reply')),
                ),
              ),
              if (onOpenThread != null)
                PopupMenuItem(
                  key: Key('chat-channel-thread-${message.messageId}'),
                  value: _ChannelMessageAction.thread,
                  child: ListTile(
                    dense: true,
                    leading: const Icon(Icons.forum_outlined),
                    title: Text(l10n.t('b22.thread.open_action')),
                  ),
                ),
              const PopupMenuItem(
                value: _ChannelMessageAction.react,
                child: ListTile(
                  dense: true,
                  leading: Icon(Icons.thumb_up_alt_outlined),
                  title: Text('👍'),
                ),
              ),
              if (onPin != null)
                PopupMenuItem(
                  value: _ChannelMessageAction.pin,
                  child: ListTile(
                    dense: true,
                    leading: Icon(
                      message.isPinned
                          ? Icons.push_pin
                          : Icons.push_pin_outlined,
                    ),
                    title: Text(
                      message.isPinned
                          ? l10n.t('chat.unpin')
                          : l10n.t('chat.pin'),
                    ),
                  ),
                ),
              if (onEdit != null)
                PopupMenuItem(
                  key: Key('chat-channel-edit-${message.messageId}'),
                  value: _ChannelMessageAction.edit,
                  child: ListTile(
                    dense: true,
                    leading: const Icon(Icons.edit_outlined),
                    title: Text(l10n.t('common.edit')),
                  ),
                ),
              if (onDelete != null)
                PopupMenuItem(
                  key: Key('chat-channel-delete-${message.messageId}'),
                  value: _ChannelMessageAction.delete,
                  child: ListTile(
                    dense: true,
                    leading: const Icon(Icons.delete_outline),
                    title: Text(l10n.t('common.delete')),
                  ),
                ),
            ],
          )
        : null;

    return ChatMessageMotion(
      key: motionKey,
      enter: enter,
      actions: readOnly || message.isDeleted
          ? []
          : [
              (
                icon: Icons.reply_rounded,
                label: l10n.t('chat.reply'),
                run: onReply,
              ),
              (
                icon: Icons.forum_outlined,
                label: l10n.t('b22.thread.open_action'),
                run: onOpenThread,
              ),
              (icon: Icons.thumb_up_outlined, label: '👍', run: onReact),
              (
                icon: Icons.push_pin,
                label: l10n.t(message.isPinned ? 'chat.unpin' : 'chat.pin'),
                run: onPin,
              ),
              (
                icon: Icons.edit_outlined,
                label: l10n.t('common.edit'),
                run: onEdit,
              ),
              (
                icon: Icons.delete_outline,
                label: l10n.t('common.delete'),
                run: onDelete,
              ),
            ],
      child: ChatMessageBubble(
        author: message.author,
        isSelf: isSelf,
        samePrev: samePrev,
        sameNext: sameNext,
        maxWidth: maxWidth,
        menu: menuButton,
        content: (textColor, mutedColor) => [
          if (!isSelf && !samePrev)
            Padding(
              padding: const EdgeInsets.only(bottom: 3),
              child: Text(
                displayName,
                style: theme.textTheme.bodySmall?.copyWith(
                  color: scheme.primary,
                  fontWeight: FontWeight.w700,
                ),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ),
          if (message.replyTo != null) ...[
            ChatReplyQuote(
              replyTo: message.replyTo!,
              onTap: () => revealQuote(message.replyTo!.messageId),
            ),
            const SizedBox(height: 6),
          ],
          if (message.isDeleted)
            Text(
              l10n.t('chat.deleted_message'),
              style: theme.textTheme.bodyMedium?.copyWith(
                fontStyle: FontStyle.italic,
                color: mutedColor,
              ),
            )
          else if (message.content.isNotEmpty)
            Text.rich(
              TextSpan(
                children: [
                  TextSpan(text: message.content),
                  if (message.editedAt != null)
                    TextSpan(
                      text: ' (${l10n.t('chat.edited')})',
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: mutedColor,
                      ),
                    ),
                ],
              ),
              style: theme.textTheme.bodyMedium?.copyWith(color: textColor),
            )
          else if (message.media.isEmpty)
            Text(
              l10n.t('chat.message_hint'),
              style: theme.textTheme.bodyMedium?.copyWith(
                color: mutedColor,
                fontStyle: FontStyle.italic,
              ),
            ),
          if (!message.isDeleted) ContentLinkPreview(content: message.content),
          if (message.media.isNotEmpty) ...[
            const SizedBox(height: 6),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                for (var i = 0; i < message.media.length; i++)
                  ChatAttachmentPreview.channel(
                    heroOwner: context,
                    media: message.media[i],
                    allMedia: message.media,
                    index: i,
                  ),
              ],
            ),
          ],
          if (message.reactions.isNotEmpty) ...[
            const SizedBox(height: 6),
            Wrap(
              spacing: 6,
              runSpacing: 6,
              children: [
                for (final reaction in message.reactions)
                  ChatReactionChip(
                    key: Key(
                      'chat-channel-reaction-${message.messageId}-${reaction.emoji}',
                    ),
                    reaction: reaction,
                    onPressed: readOnly
                        ? null
                        : () => onReactionSelected(reaction.emoji),
                  ),
              ],
            ),
          ],
          const SizedBox(height: 3),
          Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                timeLabel,
                style: theme.textTheme.labelSmall?.copyWith(
                  color: mutedColor,
                  fontSize: 10.5,
                ),
              ),
              if (message.isPinned) ...[
                const SizedBox(width: 5),
                Icon(
                  Icons.push_pin,
                  size: 12,
                  color: isSelf ? scheme.onPrimary : scheme.primary,
                ),
              ],
            ],
          ),
        ],
      ),
    );
  }
}

enum _ChannelMessageAction { reply, thread, react, pin, edit, delete }
