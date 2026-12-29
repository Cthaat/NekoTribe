part of 'ai_writing_screen.dart';

mixin _AiWritingReply on _AiSessionController {
  Future<void> _openGroupCitation(AiKnowledgeCitation source) async {
    final groupId = source.groupId, postId = source.postId;
    if (!_active || _busy || groupId == null || postId == null) return;
    final store = ref.read(tokenStoreProvider);
    if (store.isSessionChanging) return;
    final config = ref.read(appConfigProvider);
    final groups = ref.read(groupsApiProvider);
    final revision = store.revision;
    final request = ++_groupCitationRequest;
    bool current() =>
        _active &&
        !_busy &&
        request == _groupCitationRequest &&
        !store.isSessionChanging &&
        store.revision == revision &&
        identical(ref.read(tokenStoreProvider), store) &&
        identical(ref.read(appConfigProvider), config) &&
        identical(ref.read(groupsApiProvider), groups) &&
        ModalRoute.of(context)?.isCurrent != false &&
        _messages.any((message) => message.citations.contains(source));

    try {
      final group = await groups.getGroupById(groupId);
      if (!current()) return;
      if (_knowledgeGroupId == groupId &&
          (group.groupId != groupId ||
              group.isActive != 1 ||
              !group.membership.isMember ||
              group.membership.status != 'active')) {
        _clearGroupHistory();
        return;
      }
      if (group.groupId == groupId &&
          (group.privacy == 'public' || _knowledgeGroupId == groupId) &&
          group.isActive == 1 &&
          group.slug.isNotEmpty) {
        final path = '/groups/${Uri.encodeComponent(group.slug)}/posts/$postId';
        final comment = source.kind == 'group_comment'
            ? '?comment=${source.id}'
            : '';
        await context.push<void>('$path$comment');
        if (current() && _knowledgeGroupId == groupId) await _reconcile();
        return;
      }
    } on Exception catch (error) {
      if (!current()) return;
      if (_knowledgeGroupId == groupId &&
          error is ApiException &&
          (error.isForbidden || error.isNotFound)) {
        _clearGroupHistory();
        return;
      }
    }
    final l10n = AppLocalizations.of(context);
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(l10n.t('ai.groupDraft.sourceUnavailable'))),
    );
  }

  Future<void> _copyReply(String messageId, String text) async {
    if (!_active || ref.read(tokenStoreProvider).isSessionChanging) return;
    final l10n = AppLocalizations.of(context);
    String feedback;
    var copied = false;
    try {
      await Clipboard.setData(ClipboardData(text: text));
      feedback = 'ai.writing.reply_copied';
      copied = true;
    } catch (_) {
      feedback = 'ai.writing.copy_failed';
    }
    if (_active) {
      if (copied) {
        _copyFeedbackTimer?.cancel();
        setState(() => _copiedMessageId = messageId);
        _copyFeedbackTimer = Timer(const Duration(milliseconds: 1800), () {
          if (mounted) setState(() => _copiedMessageId = null);
        });
      }
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t(feedback))));
    }
  }

  void _shortenWithAI(String original) {
    if (!_active ||
        _busy ||
        widget.knowledge ||
        original.length <= 280 ||
        ref.read(tokenStoreProvider).isSessionChanging) {
      return;
    }
    if (_input.text.isNotEmpty) {
      setState(() => _notice = 'ai.writing.keep_input');
      return;
    }
    final prompt = AppLocalizations.of(context).t('ai.writing.shorten_prompt');
    final draft = '$prompt\n\n${original.trim()}';
    if (utf8.encode(draft).length > _messageMaxBytes) {
      setState(() => _notice = 'ai.writing.too_long');
      return;
    }
    setState(() {
      _notice = null;
      _writingMode = _WritingMode.draft;
      _input.text = draft;
    });
  }

  Future<void> _editLongReply(String original) async {
    if (!_active || _busy || widget.knowledge) return;
    final tokens = ref.read(tokenStoreProvider);
    if (tokens.isSessionChanging) return;
    final revision = tokens.revision;
    final conversation = _conversation;
    final edited = await _showScopedDialog<String>(
      builder: (_) => _ShortenPostDialog(
        original: original,
        embedded: widget.composerDraft != null,
      ),
    );
    if (!_active ||
        edited == null ||
        conversation != _conversation ||
        tokens.revision != revision ||
        !identical(tokens, ref.read(tokenStoreProvider)) ||
        ModalRoute.of(context)?.isCurrent != true) {
      return;
    }
    _useAsPost(edited);
  }

  void _useAsPost(String text) {
    if (!_active ||
        widget.knowledge ||
        text.trim().isEmpty ||
        text.length > 280) {
      return;
    }
    final tokens = ref.read(tokenStoreProvider);
    if (tokens.isSessionChanging) return;
    if (widget.composerDraft != null) {
      Navigator.of(context).pop(text);
      return;
    }
    final revision = tokens.revision;
    final config = ref.read(appConfigProvider);
    Navigator.of(context).push(
      MaterialPageRoute<V2Post>(
        builder: (_) {
          final draft =
              _active &&
                  !tokens.isSessionChanging &&
                  tokens.revision == revision &&
                  identical(ref.read(tokenStoreProvider), tokens) &&
                  identical(ref.read(appConfigProvider), config)
              ? text
              : null;
          return ComposePostScreen(initialDraft: draft);
        },
      ),
    );
  }

  Widget _buildMessage(
    AiWritingMessage message,
    AppLocalizations l10n,
    ThemeData theme,
  ) {
    final isUser = message.role == 'user';
    return Align(
      alignment: isUser ? Alignment.centerRight : Alignment.centerLeft,
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 560),
        child: Container(
          margin: const EdgeInsets.symmetric(vertical: 6),
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
          decoration: BoxDecoration(
            color: isUser
                ? theme.colorScheme.primaryContainer
                : theme.colorScheme.surfaceContainerLow,
            borderRadius: BorderRadius.only(
              topLeft: const Radius.circular(AppRadius.tile),
              topRight: const Radius.circular(AppRadius.tile),
              bottomLeft: Radius.circular(isUser ? AppRadius.tile : 6),
              bottomRight: Radius.circular(isUser ? 6 : AppRadius.tile),
            ),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SelectableText(
                message.content,
                style: theme.textTheme.bodyLarge?.copyWith(height: 1.6),
              ),
              if (message.role == 'assistant' &&
                  message.content.trim().isNotEmpty) ...[
                const SizedBox(height: AppGap.sm),
                Wrap(
                  spacing: 8,
                  runSpacing: 6,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    FilledButton.tonal(
                      style: FilledButton.styleFrom(
                        visualDensity: VisualDensity.compact,
                      ),
                      onPressed: () => _copyReply(message.id, message.content),
                      child: Builder(
                        builder: (context) {
                          final copied = _copiedMessageId == message.id;
                          final dur = AppMotion.resolve(
                            context,
                            AppMotion.fast,
                          );
                          return Stack(
                            alignment: Alignment.center,
                            children: [
                              AnimatedOpacity(
                                opacity: copied ? 0 : 1,
                                duration: dur,
                                child: Text(l10n.t('ai.writing.copy_reply')),
                              ),
                              AnimatedOpacity(
                                opacity: copied ? 1 : 0,
                                duration: dur,
                                child: Row(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    const Icon(
                                      Icons.check_rounded,
                                      size: 16,
                                      color: Color(0xFF10B981),
                                    ),
                                    const SizedBox(width: 4),
                                    Text(l10n.t('ai.writing.reply_copied')),
                                  ],
                                ),
                              ),
                            ],
                          );
                        },
                      ),
                    ),
                    if (!widget.knowledge && message.content.length <= 280)
                      FilledButton.tonal(
                        style: FilledButton.styleFrom(
                          visualDensity: VisualDensity.compact,
                        ),
                        onPressed: () => _useAsPost(message.content),
                        child: Text(
                          l10n.t(
                            widget.composerDraft == null
                                ? 'ai.writing.use_as_post'
                                : 'ai.writing.apply_to_composer',
                          ),
                        ),
                      ),
                    if (!widget.knowledge && message.content.length > 280)
                      FilledButton.tonal(
                        onPressed: _busy
                            ? null
                            : () => _shortenWithAI(message.content),
                        child: Text(l10n.t('ai.writing.shorten')),
                      ),
                    if (!widget.knowledge && message.content.length > 280)
                      FilledButton.tonal(
                        onPressed: _busy
                            ? null
                            : () => _editLongReply(message.content),
                        child: Text(l10n.t('ai.writing.edit_post')),
                      ),
                  ],
                ),
              ],
              if (message.modelVersion case final version?)
                Text(
                  '${l10n.t('ai.modelVersion')} · $version',
                  style: theme.textTheme.bodySmall,
                ),
              if (message.configRevision case final revision?)
                Text(
                  l10n
                      .t('ai.replyConfigRevision')
                      .replaceAll('{revision}', '$revision'),
                  style: theme.textTheme.bodySmall,
                ),
              if (message.citations.isNotEmpty) ...[
                const SizedBox(height: 8),
                Text(
                  l10n.t('ai.knowledge.sources'),
                  style: theme.textTheme.labelSmall,
                ),
                const SizedBox(height: 6),
                _AiCitationCard(
                  citations: message.citations,
                  busy: _busy,
                  openGroup: _openGroupCitation,
                  openTerms: _openTerms,
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}
