part of 'ai_writing_screen.dart';

mixin _AiConversationHistory on _AiSessionController {
  Future<bool> _refresh() async {
    final id = _conversation;
    final groupId = _knowledgeGroupId;
    if (!_active || id == null) return false;
    final api = ref.read(aiWritingApiProvider);
    final recent = await _readRecent(id, groupId);
    if (!_active ||
        id != _conversation ||
        groupId != _knowledgeGroupId ||
        !identical(api, ref.read(aiWritingApiProvider))) {
      return false;
    }
    setState(() {
      _messages = recent.messages;
      _oldestPageComplete = recent.messages.length < 50;
      _forwardOnly = recent.forwardOnly;
      _needsRefresh = false;
      _savedReplyPending = false;
    });
    return true;
  }

  Future<List<AiWritingMessage>> _readMessagePage(
    String id, {
    required int? knowledgeGroupId,
    int after = 0,
    int? before,
  }) async {
    final api = ref.read(aiWritingApiProvider);
    final page = await api.listMessages(
      id,
      knowledgeGroupId: knowledgeGroupId,
      afterSequence: after,
      beforeSequence: before,
    );
    if (!_active) return const [];
    if (page.length > 50) {
      throw const FormatException('Invalid AI history size');
    }
    for (final message in page) {
      if (message.sequence <= after ||
          (before != null && message.sequence >= before)) {
        throw const FormatException('Invalid AI history order');
      }
      after = message.sequence;
    }
    return page;
  }

  Future<List<AiWritingMessage>> _readForwardWindow(
    String id, {
    required int? knowledgeGroupId,
    List<AiWritingMessage> initial = const [],
    int before = 10000000000,
  }) async {
    final entries = [...initial];
    var after = entries.lastOrNull?.sequence ?? 0;
    while (_active) {
      final page = await _readMessagePage(
        id,
        knowledgeGroupId: knowledgeGroupId,
        after: after,
      );
      entries.addAll(page.where((message) => message.sequence < before));
      if (entries.length > 50) entries.removeRange(0, entries.length - 50);
      final last = page.lastOrNull?.sequence ?? after;
      if (page.length < 50 || last >= before) return entries;
      after = last;
    }
    return const [];
  }

  Future<({List<AiWritingMessage> messages, bool forwardOnly})> _readRecent(
    String id,
    int? knowledgeGroupId,
  ) async {
    final recent = await _readMessagePage(
      id,
      knowledgeGroupId: knowledgeGroupId,
      before: 10000000000,
    );
    // Older servers ignore before_sequence and may return their first full page.
    final forwardOnly = recent.length == 50 && recent.first.sequence == 1;
    final messages = forwardOnly
        ? await _readForwardWindow(
            id,
            knowledgeGroupId: knowledgeGroupId,
            initial: recent,
          )
        : recent;
    return (messages: messages, forwardOnly: forwardOnly);
  }

  Future<List<AiWritingMessage>> _readOlder(String id, int before) async {
    final groupId = _knowledgeGroupId;
    if (!_forwardOnly) {
      return _readMessagePage(id, knowledgeGroupId: groupId, before: before);
    }
    final after = before > 51 ? before - 51 : 0;
    final nearby = (await _readMessagePage(
      id,
      knowledgeGroupId: groupId,
      after: after,
    )).where((message) => message.sequence < before).toList();
    // A sequence gap can leave part or all of the page outside this range.
    return after == 0 || nearby.length == 50
        ? nearby
        : _readForwardWindow(id, knowledgeGroupId: groupId, before: before);
  }

  Future<void> _loadOlderMessages() async {
    final id = _conversation;
    if (!_active ||
        _busy ||
        _savedReplyPending ||
        id == null ||
        !_hasOlderMessages) {
      return;
    }
    final before = _messages.first.sequence;
    setState(() {
      _busy = true;
      _notice = null;
    });
    try {
      final page = await _readOlder(id, before);
      if (!_active) return;
      setState(() {
        _messages = [...page, ..._messages];
        _oldestPageComplete = page.length < 50;
      });
    } catch (error) {
      if (!_forgetMissing(id, error) && _active) {
        setState(() => _notice = 'ai.writing.history_failed');
      }
    } finally {
      _finishOperation();
    }
  }

  Future<void> _openHistory() async {
    if (!_active || _busy || !_scopeReady || _dialog != null) return;
    final previous = _conversation;
    final scope = _knowledgeScope;
    final groupId = _knowledgeGroupId;
    final api = ref.read(aiWritingApiProvider);
    bool current() =>
        _active &&
        !_busy &&
        previous == _conversation &&
        scope == _knowledgeScope &&
        groupId == _knowledgeGroupId &&
        identical(api, ref.read(aiWritingApiProvider)) &&
        ModalRoute.of(context)?.isCurrent != false;

    // The server can silently filter revoked conversations out of a 200 list.
    if (groupId != null && previous != null) {
      if (!await _reconcile() || !current()) return;
    }
    final result = await _showScopedDialog<({String? id, bool denied})>(
      builder: (_) => _HistoryDialog(
        api: api,
        knowledge: widget.knowledge,
        knowledgeScope: widget.knowledge ? scope : null,
        groupId: groupId,
      ),
    );
    if (!current() || result == null) return;
    if (result.denied) {
      _clearGroupHistory();
      return;
    }
    final id = result.id;
    if (id == null) return;
    if (id == _conversation) {
      await _reconcile();
      return;
    }
    if (!widget.knowledge && _updateLocation(id)) return;
    await _restoreConversation(id, fromHistory: true);
  }

  Future<void> _chooseKnowledgeGroup() async {
    if (!_active || _busy || _dialog != null) return;
    final l10n = AppLocalizations.of(context);
    final api = ref.read(groupsApiProvider);
    final previousGroup = _knowledgeGroupId;
    var lostMembership = false;
    Future<List<V2Group>> loadGroups() async {
      final groups = <V2Group>[];
      for (var page = 1; _active; page++) {
        final result = await api.myGroups(page: page, size: 50);
        if (!_active) return const [];
        groups.addAll(
          result.items.where(
            (group) =>
                group.isActive == 1 &&
                group.membership.isMember &&
                group.membership.status == 'active',
          ),
        );
        if (!result.hasNext) {
          lostMembership =
              previousGroup != null &&
              !groups.any((group) => group.groupId == previousGroup);
          break;
        }
        if (result.items.isEmpty) break;
      }
      return groups;
    }

    final groups = loadGroups();
    final selected = await _showScopedDialog<V2Group>(
      builder: (dialogContext) => SimpleDialog(
        title: Text(l10n.t('ai.knowledge.scope.choose_group')),
        children: [
          FutureBuilder<List<V2Group>>(
            future: groups,
            builder: (context, result) {
              if (result.connectionState != ConnectionState.done) {
                return const Padding(
                  padding: EdgeInsets.all(16),
                  child: ListTileSkeleton(),
                );
              }
              final active = result.data ?? const [];
              if (active.isEmpty) {
                return Padding(
                  padding: const EdgeInsets.all(16),
                  child: Text(
                    l10n.t(
                      result.hasError
                          ? 'ai.writing.history_failed'
                          : 'ai.knowledge.scope.no_groups',
                    ),
                  ),
                );
              }
              return Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  for (final group in active)
                    SimpleDialogOption(
                      onPressed: () => Navigator.of(dialogContext).pop(group),
                      child: Text(group.name),
                    ),
                ],
              );
            },
          ),
        ],
      ),
    );
    if (!_active) return;
    if (lostMembership && previousGroup == _knowledgeGroupId) {
      _clearGroupHistory();
    }
    if (selected != null) _setKnowledgeScope(AiKnowledgeScope.group, selected);
  }

  @override
  Future<void> _restoreConversation(
    String id, {
    bool fromHistory = false,
  }) async {
    if (!_active || _busy) return;
    final previous = _conversation;
    final previousGroup = _knowledgeGroupId;
    final api = ref.read(aiWritingApiProvider);
    bool current() =>
        _active &&
        previous == _conversation &&
        previousGroup == _knowledgeGroupId &&
        identical(api, ref.read(aiWritingApiProvider));
    if (!fromHistory) _openingLink = id;
    var recheckPrevious = false;
    setState(() {
      _busy = true;
      _notice = null;
    });
    try {
      final record = await api.readConversation(id);
      if (!current()) return;
      if (record.id != id ||
          record.purpose != (widget.knowledge ? 'knowledge' : 'writing') ||
          (fromHistory &&
              widget.knowledge &&
              (record.knowledgeScope != _knowledgeScope ||
                  record.groupId != previousGroup))) {
        setState(() => _notice = 'ai.writing.conversation_missing');
        return;
      }
      final groupId =
          widget.knowledge && record.knowledgeScope == AiKnowledgeScope.group
          ? record.groupId
          : null;
      final recent = await _readRecent(id, groupId);
      if (!current()) return;
      _input.clear();
      _search.clear();
      setState(() {
        if (previous != id) _discussion = null;
        _conversation = id;
        _knowledgeScope = record.knowledgeScope;
        if (_scopeGroupId != record.groupId) _scopeGroupName = null;
        _scopeGroupId = record.groupId;
        _titleDraft = '';
        _messages = recent.messages;
        _oldestPageComplete = recent.messages.length < 50;
        _forwardOnly = recent.forwardOnly;
        _needsRefresh = false;
        _savedReplyPending = false;
      });
      if (fromHistory && widget.knowledge) _updateLocation(id);
    } catch (error) {
      if (!current()) return;
      if (fromHistory &&
          previous != null &&
          previousGroup != null &&
          error is ApiException &&
          (error.isForbidden || error.isNotFound)) {
        // The selected conversation alone may have been deleted. Recheck the
        // original before showing any of its answers again.
        recheckPrevious = true;
      } else if (!_forgetMissing(id, error)) {
        setState(() => _notice = 'ai.writing.history_failed');
      }
    } finally {
      if (_active && !fromHistory) _openingLink = null;
      _finishOperation();
    }
    if (recheckPrevious && current() && await _reconcile() && current()) {
      setState(() => _notice = 'ai.writing.conversation_missing');
    }
  }

  Future<void> _editTitle() async {
    if (!_active || _busy || _conversation != null) return;
    final l10n = AppLocalizations.of(context);
    var draft = _titleDraft;
    final result = await _showScopedDialog<String>(
      builder: (dialogContext) => StatefulBuilder(
        builder: (context, update) => AlertDialog(
          title: Text(l10n.t('ai.writing.conversation_title')),
          content: TextFormField(
            key: const Key('ai-conversation-title-input'),
            initialValue: draft,
            onChanged: (value) => update(() => draft = value),
            decoration: InputDecoration(
              errorText: draft.trim().length > 200
                  ? l10n.t('ai.writing.conversation_title_too_long')
                  : null,
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(dialogContext).pop(),
              child: Text(l10n.t('common.cancel')),
            ),
            FilledButton(
              onPressed: draft.trim().length > 200
                  ? null
                  : () => Navigator.of(dialogContext).pop(draft.trim()),
              child: Text(l10n.t('common.save')),
            ),
          ],
        ),
      ),
    );
    if (_active && result != null && _conversation == null && !_busy) {
      setState(() => _titleDraft = result);
    }
  }
}
