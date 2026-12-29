part of 'channel_screen.dart';

mixin _ChannelComposer on _ChannelController {
  static const _maxAttachments = 32;

  Future<void> _send() async {
    final text = _composer.text.trim();
    if ((text.isEmpty && _attachments.isEmpty) ||
        _sending ||
        _pickingAttachment) {
      return;
    }
    final current = _binding.capture();
    if (!current()) return;
    _typing.stop();
    final cancel = CancelToken();
    _attachmentUpload = cancel;
    setState(() => _sending = true);
    try {
      final mediaIds = await _uploadAttachments(current, cancel);
      if (!current() || mediaIds == null) return;
      final message = await ref
          .read(chatApiProvider)
          .sendChannelMessage(
            channelId: widget.channelId,
            content: text,
            replyToMessageId: _replyTo?.messageId,
            mediaIds: mediaIds,
          );
      if (!current()) return;
      setState(() {
        _upsertMessage(message);
        _composer.clear();
        _attachments.clear();
        _uploadedAttachments.clear();
        _replyTo = null;
      });
      WidgetsBinding.instance.addPostFrameCallback((_) => _scrollToBottom());
    } catch (e) {
      if (!current()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (current()) {
        _attachmentUpload = null;
        setState(() => _sending = false);
      }
    }
  }

  Future<void> _pickAttachment({
    FileType type = FileType.any,
    List<String>? allowedExtensions,
  }) async {
    if (_pickingAttachment || _sending) return;
    final current = _binding.capture();
    if (!current()) return;
    setState(() => _pickingAttachment = true);
    try {
      final result = await FilePicker.platform.pickFiles(
        type: type,
        allowedExtensions: allowedExtensions,
        allowMultiple: true,
        withData: false,
        withReadStream: kIsWeb,
      );
      if (!current() || result == null) return;
      final l10n = AppLocalizations.of(context);
      final String? selectionError;
      if (_attachments.length + result.files.length > _maxAttachments) {
        selectionError = l10n.t('chat.attachment_count');
      } else if (result.files.any(
        (file) => file.size > chatAttachmentMaxBytes,
      )) {
        selectionError = l10n.t('compose.media_size');
      } else if (result.files.any((file) => file.size <= 0)) {
        selectionError = l10n.t('chat.attachment_empty');
      } else {
        selectionError = null;
      }
      if (selectionError != null) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(selectionError)));
        return;
      }
      setState(() => _attachments.addAll(result.files));
    } catch (e) {
      if (!current()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (current()) setState(() => _pickingAttachment = false);
    }
  }

  void _insertComposerText(String text) {
    final selection = _composer.selection;
    final current = _composer.text;
    final start = selection.isValid ? selection.start : current.length;
    final end = selection.isValid ? selection.end : current.length;
    final updated = current.replaceRange(start, end, text);
    final offset = start + text.length;
    _composer.value = TextEditingValue(
      text: updated,
      selection: TextSelection.collapsed(offset: offset),
    );
    _typing.input(updated.trim().isNotEmpty);
  }

  Future<List<int>?> _uploadAttachments(
    bool Function() current,
    CancelToken cancel,
  ) async {
    if (_attachments.isEmpty) return const [];
    final api = ref.read(mediaApiProvider);
    final mediaIds = <int>[];
    for (final attachment in List.of(_attachments)) {
      if (!current()) return null;
      final uploadedId = _uploadedAttachments[attachment];
      if (uploadedId != null) {
        mediaIds.add(uploadedId);
        continue;
      }
      final V2MediaAsset asset;
      try {
        asset = await uploadChatAttachment(api, attachment, cancel);
      } catch (_) {
        if (!current()) return null;
        if (attachment.bytes != null || attachment.readStream == null) rethrow;
        // A browser picker stream can only be consumed once.
        setState(() => _attachments.remove(attachment));
        final hint = AppLocalizations.of(context).t('chat.attachment_reselect');
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('${attachment.name}: $hint')));
        return null;
      }
      if (!current()) return null;
      _uploadedAttachments[attachment] = asset.mediaId;
      mediaIds.add(asset.mediaId);
    }
    return mediaIds;
  }

  Widget _buildComposer(AppLocalizations l10n, bool compactTools) {
    return ChatComposerBar(
      direct: false,
      controller: _composer,
      sending: _sending,
      pickingAttachment: _pickingAttachment,
      hasAttachments: _attachments.isNotEmpty,
      onInput: (active) => setState(() => _typing.input(active)),
      onSend: _send,
      onHeight: (height) {
        if (_composerHeight != height) {
          setState(() => _composerHeight = height);
        }
      },
      typingLabel: _typing.hasRemoteTyping
          ? l10n.t('chat.channel.typing')
          : null,
      header: [
        if (_replyTo != null) ...[
          _ReplyPreview(
            key: const Key('chat-channel-reply-preview'),
            message: _replyTo!,
            onCancel: _sending ? null : () => setState(() => _replyTo = null),
          ),
          const SizedBox(height: 8),
        ],
        if (_attachments.isNotEmpty) ...[
          SizedBox(
            height: 52,
            child: ListView.separated(
              scrollDirection: Axis.horizontal,
              itemCount: _attachments.length,
              separatorBuilder: (_, _) => const SizedBox(width: 8),
              itemBuilder: (_, i) => _AttachmentChip(
                file: _attachments[i],
                onRemove: _sending
                    ? null
                    : () => setState(() {
                        final attachment = _attachments.removeAt(i);
                        _uploadedAttachments.remove(attachment);
                      }),
              ),
            ),
          ),
          const SizedBox(height: 8),
        ],
      ],
      tools: [
        IconButton(
          key: const Key('chat-channel-attach-button'),
          tooltip: l10n.t('chat.upload_attachment'),
          onPressed: _pickingAttachment || _sending
              ? null
              : () => _pickAttachment(),
          icon: _pickingAttachment
              ? const SizedBox(
                  width: 18,
                  height: 18,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              : const Icon(Icons.attach_file),
        ),
        IconButton(
          key: const Key('chat-channel-image-button'),
          tooltip: l10n.t('compose.media'),
          onPressed: _pickingAttachment || _sending
              ? null
              : () => _pickAttachment(type: FileType.image),
          icon: const Icon(Icons.image_outlined),
        ),
        if (!compactTools) ...[
          PopupMenuButton<String>(
            key: const Key('chat-channel-emoji-button'),
            tooltip: 'Emoji',
            onSelected: _insertComposerText,
            itemBuilder: (_) => const [
              PopupMenuItem(value: '😀', child: Text('😀')),
              PopupMenuItem(value: '😂', child: Text('😂')),
              PopupMenuItem(value: '❤️', child: Text('❤️')),
              PopupMenuItem(value: '👍', child: Text('👍')),
              PopupMenuItem(value: '✨', child: Text('✨')),
            ],
            icon: const Icon(Icons.emoji_emotions_outlined),
          ),
          IconButton(
            key: const Key('chat-channel-mention-button'),
            tooltip: '@',
            onPressed: _sending ? null : () => _insertComposerText('@'),
            icon: const Icon(Icons.alternate_email),
          ),
          IconButton(
            key: const Key('chat-channel-channel-button'),
            tooltip: '#',
            onPressed: _sending ? null : () => _insertComposerText('#'),
            icon: const Icon(Icons.tag),
          ),
          IconButton(
            key: const Key('chat-channel-sticker-button'),
            tooltip: 'Sticker',
            onPressed: _sending ? null : () => _insertComposerText('🎁 '),
            icon: const Icon(Icons.card_giftcard_outlined),
          ),
        ] else
          PopupMenuButton<String>(
            key: const Key('chat-channel-more-tools'),
            tooltip: l10n.t('common.more'),
            enabled: !_sending,
            onSelected: _insertComposerText,
            itemBuilder: (_) => [
              PopupMenuItem(
                key: const Key('chat-channel-emoji-button'),
                value: '😀',
                child: const Text('😀'),
              ),
              const PopupMenuItem(value: '😂', child: Text('😂')),
              const PopupMenuItem(value: '❤️', child: Text('❤️')),
              const PopupMenuItem(value: '👍', child: Text('👍')),
              const PopupMenuItem(value: '✨', child: Text('✨')),
              PopupMenuItem(
                key: const Key('chat-channel-mention-button'),
                value: '@',
                child: const Text('@'),
              ),
              PopupMenuItem(
                key: const Key('chat-channel-channel-button'),
                value: '#',
                child: const Text('#'),
              ),
              PopupMenuItem(
                key: const Key('chat-channel-sticker-button'),
                value: '🎁 ',
                child: const Text('🎁'),
              ),
            ],
            icon: const Icon(Icons.more_horiz),
          ),
      ],
    );
  }
}

class _ReplyPreview extends StatelessWidget {
  const _ReplyPreview({super.key, required this.message, this.onCancel});

  final V2ChatMessage message;
  final VoidCallback? onCancel;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final author = message.author.displayName.isEmpty
        ? message.author.username
        : message.author.displayName;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      decoration: BoxDecoration(
        color: theme.colorScheme.surfaceContainerHighest.withValues(
          alpha: 0.55,
        ),
        border: Border(
          left: BorderSide(color: theme.colorScheme.primary, width: 3),
        ),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Row(
        children: [
          const Icon(Icons.reply_rounded, size: 18),
          const SizedBox(width: 8),
          Expanded(
            child: Text.rich(
              TextSpan(
                children: [
                  TextSpan(text: '${l10n.t('chat.replying_to')} '),
                  TextSpan(
                    text: author,
                    style: const TextStyle(fontWeight: FontWeight.w700),
                  ),
                  const TextSpan(text: ': '),
                  TextSpan(text: message.content),
                ],
              ),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: theme.textTheme.bodySmall,
            ),
          ),
          IconButton(
            key: const Key('chat-channel-cancel-reply-button'),
            visualDensity: VisualDensity.compact,
            tooltip: l10n.t('chat.cancel_reply'),
            onPressed: onCancel,
            icon: const Icon(Icons.close, size: 18),
          ),
        ],
      ),
    );
  }
}

class _AttachmentChip extends StatelessWidget {
  const _AttachmentChip({required this.file, this.onRemove});

  final PlatformFile file;
  final VoidCallback? onRemove;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Container(
      constraints: const BoxConstraints(maxWidth: 220),
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      decoration: BoxDecoration(
        border: Border.all(color: theme.dividerColor),
        borderRadius: BorderRadius.circular(12),
        color: theme.colorScheme.surfaceContainerHighest.withValues(
          alpha: 0.55,
        ),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          const Icon(Icons.insert_drive_file_outlined, size: 18),
          const SizedBox(width: 8),
          Flexible(
            child: Text(
              file.name,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: theme.textTheme.bodySmall,
            ),
          ),
          const SizedBox(width: 4),
          InkWell(
            onTap: onRemove,
            customBorder: const CircleBorder(),
            child: const Padding(
              padding: EdgeInsets.all(2),
              child: Icon(Icons.close, size: 16),
            ),
          ),
        ],
      ),
    );
  }
}
