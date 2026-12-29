part of 'conversation_screen.dart';

mixin _ConversationComposer on _ConversationController {
  Future<void> _pickAttachments() async {
    final current = _binding.capture();
    if (!current() || _sending || _pickingAttachment) return;
    setState(() => _pickingAttachment = true);
    try {
      final picked = await FilePicker.platform.pickFiles(
        allowMultiple: true,
        withData: false,
        withReadStream: kIsWeb,
      );
      if (!current() || picked == null) return;
      final l10n = AppLocalizations.of(context);
      if (_attachments.length + picked.files.length > directMessageMaxMedia) {
        _showMessage(l10n.t('chat.attachment_count'));
      } else if (picked.files.any(
        (file) => file.size > chatAttachmentMaxBytes,
      )) {
        _showMessage(l10n.t('compose.media_size'));
      } else if (picked.files.any((file) => file.size <= 0)) {
        _showMessage(l10n.t('chat.attachment_empty'));
      } else {
        setState(() => _attachments.addAll(picked.files));
      }
    } catch (error) {
      if (current()) _showMessage(ErrorView.describe(context, error));
    } finally {
      if (current()) setState(() => _pickingAttachment = false);
    }
  }

  Future<List<int>?> _uploadAttachments(
    bool Function() current,
    CancelToken cancel,
  ) async {
    if (_attachments.isEmpty) return const [];
    final api = ref.read(mediaApiProvider);
    final ids = <int>[];
    for (final file in List.of(_attachments)) {
      if (!current()) return null;
      if (_uploadedAttachments[file] case final uploaded?) {
        ids.add(uploaded);
        continue;
      }
      try {
        final asset = await uploadChatAttachment(api, file, cancel);
        if (!current()) return null;
        if (asset.privateContentPath == null) {
          throw const FormatException('Invalid private attachment receipt');
        }
        _uploadedAttachments[file] = asset.mediaId;
        ids.add(asset.mediaId);
      } catch (_) {
        if (!current()) return null;
        if (file.bytes != null || file.readStream == null) rethrow;
        setState(() => _attachments.remove(file));
        _showMessage(
          '${file.name}: ${AppLocalizations.of(context).t('chat.attachment_reselect')}',
        );
        return null;
      }
    }
    return ids;
  }

  Future<void> _send() async {
    final draft = _composer.text;
    final text = draft.trim();
    if ((text.isEmpty && _attachments.isEmpty) ||
        _sending ||
        _pickingAttachment) {
      return;
    }
    final current = _binding.capture();
    if (!current()) return;
    if (!validDirectMessageContent(text)) {
      _showMessage(AppLocalizations.of(context).t('chat.dm.content_size'));
      return;
    }
    final replyId = _replyTo?.messageId;
    _typing.stop();
    final cancel = CancelToken();
    _sendRequest = cancel;
    setState(() => _sending = true);
    try {
      final ids = await _uploadAttachments(current, cancel);
      if (!current() || ids == null) return;
      if (_deletedMessages.contains(replyId)) {
        _showMessage(AppLocalizations.of(context).t('chat.deleted_message'));
        return;
      }
      final message = await ref
          .read(chatApiProvider)
          .sendDirectMessage(
            conversationId: widget.conversationId,
            content: text,
            mediaIds: ids,
            replyToMessageId: replyId,
            cancelToken: cancel,
          );
      if (!current()) return;
      setState(() {
        _animateIds.add(message.messageId);
        _upsertMessage(message);
        if (_composer.text == draft) _composer.clear();
        _attachments.clear();
        _uploadedAttachments.clear();
        _replyTo = null;
      });
      WidgetsBinding.instance.addPostFrameCallback((_) => _scrollToBottom());
    } catch (e) {
      if (current()) _showMessage(ErrorView.describe(context, e));
    } finally {
      if (current()) {
        _sendRequest = null;
        setState(() => _sending = false);
      }
    }
  }

  Widget _buildComposer(AppLocalizations l10n, ThemeData theme) {
    final scheme = theme.colorScheme;
    final busy = _sending || _pickingAttachment;
    return ChatComposerBar(
      direct: true,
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
      typingLabel: _typing.hasRemoteTyping ? l10n.t('chat.dm.typing') : null,
      header: [
        if (_replyTo case final reply?)
          Padding(
            padding: const EdgeInsets.only(bottom: 6),
            child: Row(
              children: [
                Expanded(
                  child: ChatReplyQuote(
                    replyTo: V2ChatMessageReply(
                      messageId: reply.messageId,
                      authorName: reply.author.displayName.isEmpty
                          ? reply.author.username
                          : reply.author.displayName,
                      content: reply.content.isEmpty
                          ? reply.media.firstOrNull?.fileName ?? ''
                          : reply.content,
                    ),
                  ),
                ),
                IconButton(
                  tooltip: l10n.t('chat.dm.cancel_reply'),
                  onPressed: busy
                      ? null
                      : () => setState(() => _replyTo = null),
                  icon: const Icon(Icons.close, size: 18),
                ),
              ],
            ),
          ),
        if (_attachments.isNotEmpty)
          SizedBox(
            height: 48,
            child: ListView.separated(
              scrollDirection: Axis.horizontal,
              itemCount: _attachments.length,
              separatorBuilder: (_, _) => const SizedBox(width: 6),
              itemBuilder: (_, index) {
                final file = _attachments[index];
                return Center(
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(maxWidth: 224),
                    child: InputChip(
                      label: Text(
                        file.name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                      onDeleted: busy
                          ? null
                          : () => setState(() {
                              _attachments.remove(file);
                              _uploadedAttachments.remove(file);
                            }),
                    ),
                  ),
                );
              },
            ),
          ),
      ],
      tools: [
        IconButton(
          key: const Key('dm-attach-button'),
          tooltip: l10n.t('chat.upload_attachment'),
          color: scheme.onSurfaceVariant,
          icon: const Icon(Icons.attach_file_rounded),
          onPressed: busy || _attachments.length >= directMessageMaxMedia
              ? null
              : _pickAttachments,
        ),
      ],
    );
  }
}
