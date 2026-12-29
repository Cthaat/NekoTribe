part of 'compose_post_screen.dart';

extension _ComposerDrafts on _ComposePostScreenState {
  void _openLocalDraft() {
    if (!mounted || !_usesLocalDraft || _localDraft != null || _cloudExpired) {
      return;
    }
    final tokens = ref.read(tokenStoreProvider);
    final auth = ref.read(authSessionProvider);
    if (tokens.isSessionChanging || (!auth.loading && !auth.isAuthenticated)) {
      return;
    }
    final local = LocalPostDraftSession(
      storage: ref.read(localPostDraftStoreProvider),
      tokens: tokens,
      backend: ref.read(appConfigProvider).apiBaseUrl,
    );
    _update(() => _localDraft = local);
    if (_controller.text.isNotEmpty || _usingMarkdown) {
      local.preventRestore();
    } else {
      unawaited(_restoreLocalDraft(local));
    }
  }

  Future<void> _restoreLocalDraft(LocalPostDraftSession local) async {
    final saved = await local.restore();
    if (saved == null ||
        !mounted ||
        !identical(_localDraft, local) ||
        !local.canRestore) {
      return;
    }
    local.acceptRestored(saved);
    _update(() {
      _usingMarkdown = saved.markdown;
      if (saved.markdown) {
        _markdown = saved.text;
      } else {
        _controller.text = saved.text;
      }
    });
  }

  void _dropLocalDraft() {
    if (_localDraft == null) return;
    _localDraft?.invalidate();
    _localDraft = null;
    _controller.clear();
    _unmodifiedAssistantText = false;
  }

  void _cacheLocalText() {
    _unmodifiedAssistantText = false;
    _localDraft?.update((
      text: _usingMarkdown ? _markdown : _controller.text,
      markdown: _usingMarkdown,
    ));
  }

  Future<void> _discardLocalDraft() async {
    final local = _localDraft;
    if (local == null || _editorLocked) return;
    final l10n = AppLocalizations.of(context);
    final confirmed = await confirmDraftAction(
      context,
      'draft.discard_local',
      l10n.t('draft.confirm_discard_local'),
    );
    if (!confirmed || !mounted || !identical(_localDraft, local)) return;
    _update(() {
      _controller.clear();
      _markdown = '';
      _usingMarkdown = false;
      _unmodifiedAssistantText = false;
    });
    final cleared = await local.discard();
    if (!cleared && mounted && identical(_localDraft, local)) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.t('draft.discard_local_error'))),
      );
    }
  }

  void _expireCloudDraft() {
    if (_cloud == null && widget.cloudDraft == null && !_draftWorking) return;
    _controller.clear();
    _locationController.clear();
    _tagController.clear();
    _initialCloudInput = null;
    _cloud = null;
    _cloudExpired = true;
  }

  void _restoreCloudInput(V2PostDraft draft) {
    final input = draft.payload;
    _cloud = draft;
    _initialCloudInput = input;
    _controller.text = input.content;
    _usingMarkdown = input.markdown != null;
    _markdown = input.markdown ?? '';
    _visibility = input.visibility;
    _locationController.text = input.location;
    _tagController.text = input.tags.join(', ');
    _restoredMediaIds.addAll(input.mediaIds);
    _poll = input.poll;
  }

  List<int> _mediaIds() => [
    ..._restoredMediaIds,
    ..._media.map((item) => item.mediaId),
  ];

  V2PostDraftInput _readCloudInput() {
    final previous = _initialCloudInput;
    final oldTags = previous?.tags ?? [];
    return V2PostDraftInput(
      content: _usingMarkdown && isValidPostMarkdown(_markdown)
          ? previous?.markdown == _markdown
                ? previous!.content
                : postMarkdownExcerpt(_markdown)
          : _controller.text,
      markdown: _usingMarkdown ? _markdown : null,
      visibility: _visibility,
      location: _locationController.text,
      tags:
          previous != null &&
              _tagController.text == oldTags.join(', ') &&
              _imageTags.isEmpty
          ? oldTags
          : _tagNames(),
      mentionUserIds: previous?.mentionUserIds ?? [],
      mediaIds: _mediaIds(),
      poll: _poll,
    );
  }

  void _setMarkdownMode(bool value) {
    _update(() {
      if (value && _markdown.isEmpty) _markdown = _controller.text;
      if (!value &&
          _controller.text.isEmpty &&
          isValidPostMarkdown(_markdown)) {
        _controller.text = postMarkdownExcerpt(_markdown);
      }
      _usingMarkdown = value;
      _error = null;
    });
    _cacheLocalText();
  }

  Future<void> _openCloudDrafts() async {
    if (_working || !requireAuthenticatedAction(context, ref)) return;
    final store = ref.read(tokenStoreProvider);
    if (store.isSessionChanging) return;
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => PostDraftsScreen(
          openEditor: (context, draft) async {
            await Navigator.of(context).push<void>(
              MaterialPageRoute(
                builder: (_) => draft.draft.payload.groupId == null
                    ? ComposePostScreen(cloudDraft: draft)
                    : GroupDetailScreen.resumeDraft(resumeDraft: draft),
              ),
            );
          },
        ),
      ),
    );
  }

  bool _isCurrent(int revision) => mounted && revision == _draftRevision;

  void _clearAssistantDraft() {
    if (widget.initialDraft != null || _assistantApplied) _controller.clear();
    _assistantApplied = false;
  }

  Future<void> _publish() async {
    if (_working || _cloud != null || _cloudExpired) return;
    final markdown = _usingMarkdown ? _markdown : null;
    if (markdown != null && !isValidPostMarkdown(markdown)) {
      _update(
        () => _error = AppLocalizations.of(context).t('post.markdown.invalid'),
      );
      return;
    }
    final content = markdown == null
        ? _controller.text.trim()
        : postMarkdownExcerpt(markdown);
    if (content.isEmpty && _media.isEmpty) return;
    final poll = _poll;
    if (poll != null && !poll.isValid) {
      _update(() {
        _error = AppLocalizations.of(context).t(
          poll.hasValidOptions
              ? 'poll.invalid_deadline'
              : 'poll.invalid_options',
        );
      });
      return;
    }
    if (!requireAuthenticatedAction(context, ref)) return;
    if (ref.read(tokenStoreProvider).isSessionChanging) return;
    final revision = _draftRevision;
    final local = _localDraft;
    final publishedLocal = _unmodifiedAssistantText ? null : local?.snapshot;
    local?.preventRestore();
    _update(() {
      _busy = true;
      _error = null;
    });
    try {
      final post = await ref
          .read(postsApiProvider)
          .createPost(
            content: content,
            visibility: _visibility,
            replyToPostId: widget.replyToPostId,
            quotedPostId: widget.quotedPostId,
            mediaIds: _mediaIds(),
            location: _locationController.text.trim().isEmpty
                ? null
                : _locationController.text.trim(),
            tags: _tagNames(),
            poll: poll,
            markdown: markdown,
          );
      unawaited(local?.clearPublished(publishedLocal));
      if (!_isCurrent(revision)) return;
      Navigator.of(context).pop(post);
    } catch (e) {
      if (!_isCurrent(revision)) return;
      _update(() {
        _error = e is UnconfirmedPostError
            ? AppLocalizations.of(context).t('compose.publish_unconfirmed')
            : ErrorView.describe(context, e);
      });
    } finally {
      if (_isCurrent(revision)) _update(() => _busy = false);
    }
  }

  Future<void> _openWritingAssistant() async {
    if (_working || !requireAuthenticatedAction(context, ref)) return;
    final store = ref.read(tokenStoreProvider);
    if (store.isSessionChanging) return;
    final revision = _draftRevision;
    final session = store.revision;
    final source = _controller.text;
    _localDraft?.preventRestore();
    bool current() =>
        _isCurrent(revision) &&
        !store.isSessionChanging &&
        store.revision == session &&
        _controller.text == source;
    final result = await Navigator.of(context).push<String>(
      MaterialPageRoute<String>(
        builder: (_) => AiWritingScreen(composerDraft: current() ? source : ''),
      ),
    );
    if (!current() ||
        result == null ||
        result.trim().isEmpty ||
        result.length > 280) {
      return;
    }
    _assistantApplied = true;
    _unmodifiedAssistantText = true;
    _controller.value = TextEditingValue(
      text: result,
      selection: TextSelection.collapsed(offset: result.length),
    );
  }

  List<String> _tagNames() {
    return draftTagNames(
      content: _usingMarkdown && isValidPostMarkdown(_markdown)
          ? postMarkdownExcerpt(_markdown)
          : _controller.text,
      tags: _tagController.text,
      imageTags: _imageTags,
    );
  }

  List<Widget> _publishActions(AppLocalizations l10n) => [
    if (_isStandalone && widget.cloudDraft == null)
      IconButton(
        tooltip: l10n.t('draft.title'),
        onPressed: _working ? null : _openCloudDrafts,
        icon: Icon(
          Icons.inventory_2_outlined,
          semanticLabel: l10n.t('draft.title'),
        ),
      ),
    if (_localDraft != null)
      IconButton(
        key: const Key('post-local-draft-discard'),
        tooltip: l10n.t('draft.discard_local'),
        onPressed: _editorLocked ? null : _discardLocalDraft,
        icon: Icon(
          Icons.delete_outline,
          semanticLabel: l10n.t('draft.discard_local'),
        ),
      ),
    if (_cloud == null)
      Padding(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        child: ValueListenableBuilder<TextEditingValue>(
          valueListenable: _controller,
          builder: (context, value, child) {
            final empty =
                !_usingMarkdown && value.text.trim().isEmpty && _media.isEmpty;
            final publish = _working || empty ? null : _publish;
            if (MediaQuery.sizeOf(context).width < 440 &&
                MediaQuery.textScalerOf(context).scale(14) > 18) {
              final label = l10n.t('compose.publish');
              return IconButton.filled(
                tooltip: label,
                onPressed: publish,
                icon: _busy ? child! : Icon(Icons.send, semanticLabel: label),
              );
            }
            return FilledButton(onPressed: publish, child: child);
          },
          child: _busy
              ? const SizedBox(
                  height: 16,
                  width: 16,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              : Text(l10n.t('compose.publish')),
        ),
      ),
  ];

  List<Widget> _pollAndDraftControls() => [
    if (_isStandalone)
      PostPollComposer(
        key: ValueKey(_draftRevision),
        initial: _initialCloudInput?.poll,
        enabled: !_editorLocked,
        onChanged: (poll) => _update(() {
          _poll = poll;
          _error = null;
        }),
      ),
    if (_isStandalone)
      PostDraftActions(
        key: ValueKey(('cloud', _draftRevision)),
        initial: widget.cloudDraft,
        readInput: _readCloudInput,
        enabled: !_regularWorking,
        onWorkingChanged: (working) => _update(() => _draftWorking = working),
        onChanged: (draft) {
          _update(() => _cloud = draft);
          final local = _localDraft;
          if (draft.status == PostDraftStatus.published &&
              local != null &&
              !_unmodifiedAssistantText) {
            unawaited(local.clearPublished(local.snapshot));
          }
        },
      ),
  ];
}
