part of 'channel_screen.dart';

mixin _ChannelMessageActions on _ChannelController {
  Future<void> _react(V2ChatMessage message, [String emoji = '👍']) async {
    final current = _binding.capture();
    if (!current()) return;
    final messageId = message.messageId;
    final visible = _messages
        .where((item) => item.messageId == messageId)
        .firstOrNull;
    if (visible == null || !_pendingReactions.add(messageId)) return;
    try {
      final reacted = visible.reactions.any(
        (reaction) => reaction.emoji == emoji && reaction.reactedByMe,
      );
      final api = ref.read(chatApiProvider);
      final updated = reacted
          ? await api.unreactMessage(messageId: messageId, emoji: emoji)
          : await api.reactMessage(messageId: messageId, emoji: emoji);
      if (!current()) return;
      if (updated.channelId != widget.channelId ||
          updated.groupId != widget.groupId ||
          updated.messageId != messageId) {
        throw const FormatException('Unexpected chat reaction scope');
      }
      final latest = _messages
          .where((item) => item.messageId == messageId)
          .firstOrNull;
      if (latest != null) {
        setState(
          () => _upsertMessage(
            _copyMessage(latest, reactions: updated.reactions),
          ),
        );
      }
    } catch (e) {
      if (!current()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (current()) _pendingReactions.remove(messageId);
    }
  }

  void _startReply(V2ChatMessage message) {
    setState(() => _replyTo = message);
  }

  Future<void> _editMessage(V2ChatMessage message) async {
    final current = _binding.capture();
    if (!current()) return;
    final l10n = AppLocalizations.of(context);
    try {
      final content = await showDialog<String>(
        context: context,
        builder: (context) =>
            _EditMessageDialog(initialContent: message.content),
      );
      final trimmed = content?.trim();
      if (!current() ||
          trimmed == null ||
          trimmed.isEmpty ||
          trimmed == message.content) {
        return;
      }
      final updated = await ref
          .read(chatApiProvider)
          .editMessage(messageId: message.messageId, content: trimmed);
      if (!current()) return;
      if (updated.channelId != widget.channelId ||
          updated.groupId != widget.groupId) {
        throw const FormatException('Unexpected chat message scope');
      }
      if (!_messages.any((item) => item.messageId == message.messageId)) return;
      setState(() => _upsertMessage(updated));
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t('chat.message_updated'))));
    } catch (e) {
      if (!current()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  Future<void> _deleteMessage(V2ChatMessage message) async {
    final current = _binding.capture();
    if (!current()) return;
    final l10n = AppLocalizations.of(context);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(l10n.t('chat.delete_message')),
        content: Text(l10n.t('chat.delete_message_body')),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(false),
            child: Text(l10n.t('common.cancel')),
          ),
          FilledButton(
            key: const Key('chat-channel-delete-confirm-button'),
            onPressed: () => Navigator.of(context).pop(true),
            child: Text(l10n.t('common.delete')),
          ),
        ],
      ),
    );
    if (confirmed != true || !current()) return;
    try {
      await ref.read(chatApiProvider).deleteMessage(message.messageId);
      if (!current()) return;
      _removeDeletedMessage({
        'channel_id': widget.channelId,
        'message_id': message.messageId,
      });
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t('chat.message_deleted'))));
    } catch (e) {
      if (!current()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  Future<void> _pin(V2ChatMessage message) async {
    final current = _binding.capture();
    if (!current()) return;
    try {
      final api = ref.read(chatApiProvider);
      final updated = message.isPinned
          ? await api.unpinMessage(message.messageId)
          : await api.pinMessage(message.messageId);
      if (!current()) return;
      if (updated.channelId != widget.channelId ||
          updated.groupId != widget.groupId) {
        throw const FormatException('Unexpected chat message scope');
      }
      final index = _messages.indexWhere(
        (item) => item.messageId == message.messageId,
      );
      if (index < 0) return;
      setState(
        () => _upsertMessage(
          _copyMessage(_messages[index], isPinned: updated.isPinned),
        ),
      );
    } catch (e) {
      if (!current()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }
}

class _EditMessageDialog extends StatefulWidget {
  const _EditMessageDialog({required this.initialContent});

  final String initialContent;

  @override
  State<_EditMessageDialog> createState() => _EditMessageDialogState();
}

class _EditMessageDialogState extends State<_EditMessageDialog> {
  late final TextEditingController _controller;

  @override
  void initState() {
    super.initState();
    _controller = TextEditingController(text: widget.initialContent);
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return AlertDialog(
      title: Text(l10n.t('chat.edit_message')),
      content: TextField(
        key: const Key('chat-channel-edit-content-field'),
        controller: _controller,
        autofocus: true,
        minLines: 1,
        maxLines: 5,
        decoration: InputDecoration(hintText: l10n.t('chat.message_hint')),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: Text(l10n.t('common.cancel')),
        ),
        FilledButton(
          key: const Key('chat-channel-edit-save-button'),
          onPressed: () => Navigator.of(context).pop(_controller.text),
          child: Text(l10n.t('common.save')),
        ),
      ],
    );
  }
}
