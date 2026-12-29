part of 'ai_writing_screen.dart';

mixin _AiGenerationController on _AiSessionController, _AiConversationHistory {
  String _outgoingContent(String text, AppLocalizations l10n) {
    final draft = text.trim();
    if (draft.isEmpty ||
        widget.knowledge ||
        _writingMode == _WritingMode.draft) {
      return draft;
    }
    final instruction = l10n.t('ai.writing.instruction.${_writingMode.name}');
    return '$instruction\n\n$draft';
  }

  Future<bool> _verifyDiscussion() async {
    final review = _discussion;
    if (review == null) return true;
    var valid = false;
    try {
      valid = await review.verify();
    } catch (_) {
      // The original public source must still be readable.
    }
    if (!_active ||
        !identical(review, _discussion) ||
        ModalRoute.of(context)?.isCurrent != true) {
      return false;
    }
    if (!valid) setState(() => _notice = 'ai.writing.discussion_changed');
    return valid;
  }

  Future<void> _send() async {
    final draft = _input.text.trim();
    if (!_active ||
        _busy ||
        _needsRefresh ||
        !_scopeReady ||
        draft.isEmpty ||
        !_generationEnabled(ref.read(aiAvailabilityProvider))) {
      return;
    }
    final content = _outgoingContent(draft, AppLocalizations.of(context));
    if (utf8.encode(content).length > _messageMaxBytes) {
      setState(() => _notice = 'ai.writing.too_long');
      return;
    }
    final phrase = widget.knowledge ? _validatedSearch() : null;
    if (widget.knowledge && phrase == null) return;
    setState(() {
      _busy = true;
      _notice = null;
    });
    try {
      final api = ref.read(aiWritingApiProvider);
      if (_discussion != null && (!await _verifyDiscussion() || !_active)) {
        return;
      }
      final title = _titleDraft.isEmpty ? null : _titleDraft;
      final existing = _conversation;
      final id =
          existing ??
          await (widget.knowledge
              ? api.createKnowledgeConversation(
                  title: title,
                  knowledgeScope: _knowledgeScope,
                  groupId: _scopeGroupId,
                )
              : api.createConversation(title: title));
      if (!_active) return;
      _conversation = id;
      _titleDraft = '';
      if (existing == null) {
        _updateLocation(id);
        if (_discussion != null && (!await _verifyDiscussion() || !_active)) {
          return;
        }
      }
      final int sequence;
      try {
        sequence = await api.appendMessage(id, content);
      } catch (error) {
        if (!_forgetMissing(id, error) && _active) {
          setState(() {
            _needsRefresh = true;
            _notice = 'ai.writing.append_unknown';
          });
        }
        return;
      }
      if (!_active) return;
      _input.clear();
      if (!await _refresh() || !_active) return;
      if (!_matchesLatestUser(sequence)) {
        setState(() => _notice = 'ai.writing.sequence_conflict');
        return;
      }
      if (!await _generate(api, id, phrase, sequence)) return;
      if (!_active) return;
      await _refresh();
    } catch (error) {
      if (!_forgetMissing(_conversation, error, submitted: draft) && _active) {
        setState(() {
          _needsRefresh = _conversation != null;
          _notice = _savedReplyPending
              ? 'ai.writing.reply_saved'
              : 'ai.writing.failed';
        });
      }
    } finally {
      _finishOperation();
    }
  }

  @override
  Future<bool> _reconcile({bool generate = false}) async {
    final id = _conversation;
    if (!_active || _busy || id == null) return false;
    if (generate &&
        (_savedReplyPending ||
            !_generationEnabled(ref.read(aiAvailabilityProvider)))) {
      return false;
    }
    final phrase = generate && widget.knowledge ? _validatedSearch() : null;
    if (generate && widget.knowledge && phrase == null) return false;
    final last = _messages.lastOrNull;
    final expected = last?.role == 'user' ? last?.sequence : null;
    setState(() {
      _busy = true;
      _notice = null;
      if (!generate && widget.knowledge) _messages = [];
    });
    try {
      if (!await _refresh() || !_active) return false;
      if (generate && expected != null) {
        if (!_matchesLatestUser(expected)) {
          setState(() => _notice = 'ai.writing.sequence_conflict');
          return false;
        }
        if (!await _generate(
          ref.read(aiWritingApiProvider),
          id,
          phrase,
          expected,
        )) {
          return false;
        }
        if (!_active) return false;
        return await _refresh();
      }
      return true;
    } catch (error) {
      if (!_forgetMissing(id, error) && _active) {
        setState(() {
          _needsRefresh = true;
          _notice = _savedReplyPending
              ? 'ai.writing.reply_saved'
              : !generate && widget.knowledge
              ? 'ai.writing.history_failed'
              : 'ai.writing.failed';
        });
      }
      return false;
    } finally {
      _finishOperation();
    }
  }

  String? _validatedSearch() {
    final raw = _search.text;
    final units = raw.codeUnits;
    for (var i = 0; i < units.length; i++) {
      final n = units[i];
      if (n >= 0xd800 && n <= 0xdbff) {
        if (i + 1 >= units.length ||
            units[i + 1] < 0xdc00 ||
            units[i + 1] > 0xdfff) {
          setState(() => _notice = 'ai.knowledge.search_invalid');
          return null;
        }
        i++;
      } else if (n >= 0xdc00 && n <= 0xdfff) {
        setState(() => _notice = 'ai.knowledge.search_invalid');
        return null;
      }
    }
    const spaces =
        r'[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]';
    final phrase = raw
        .replaceFirst(RegExp('^$spaces+'), '')
        .replaceFirst(RegExp('$spaces+\$'), '');
    if (phrase.isEmpty ||
        utf8.encode(phrase).length > 256 ||
        RegExp(r'[\x00-\x1f\x7f]').hasMatch(phrase)) {
      setState(() => _notice = 'ai.knowledge.search_invalid');
      return null;
    }
    return phrase;
  }

  bool _matchesLatestUser(int sequence) {
    final last = _messages.lastOrNull;
    return last?.role == 'user' && last?.sequence == sequence;
  }

  Future<bool> _generate(
    AiWritingApi api,
    String id,
    String? phrase,
    int sequence,
  ) async {
    if (_discussion != null && (!await _verifyDiscussion() || !_active)) {
      return false;
    }
    final generation = CancelToken();
    setState(() {
      _generation = generation;
      _preview = '';
    });
    void preview(String text) {
      if (_active && !generation.isCancelled) {
        setState(() => _preview += text);
      }
    }

    try {
      var hasEvidence = true;
      final availability = ref.read(aiAvailabilityProvider);
      final skill = availability
          .asData
          ?.value
          .skills[widget.knowledge ? 'knowledge' : 'writing'];
      final selectSkill =
          _explicitSkill &&
          _generationEnabled(availability) &&
          skill?.explicitSelection == true &&
          skill?.enabled == true;
      if (!widget.knowledge) {
        await api.generate(
          id,
          cancelToken: generation,
          selectSkill: selectSkill,
          expectedSequence: sequence,
          onDelta: preview,
        );
      } else {
        hasEvidence = await api.generateKnowledge(
          id,
          knowledgeGroupId: _knowledgeGroupId,
          searchPhrase: phrase,
          cancelToken: generation,
          selectSkill: selectSkill,
          expectedSequence: sequence,
          onDelta: preview,
        );
      }
      if (generation.isCancelled) throw generation.cancelError!;
      if (!_active) return false;
      if (!hasEvidence) {
        setState(() => _notice = 'ai.knowledge.insufficient');
        return false;
      }
      _savedReplyPending = true;
      return true;
    } catch (error) {
      if (generation.isCancelled) {
        if (_active) {
          setState(() {
            _needsRefresh = true;
            _notice = 'ai.writing.stopped';
          });
        }
        return false;
      }
      if (error is ApiException && error.statusCode == 409) {
        if (_active) {
          setState(() {
            _needsRefresh = true;
            _notice = 'ai.writing.sequence_conflict';
          });
        }
        return false;
      }
      final retry = aiQuotaRetry(error);
      if (retry == null) {
        if (_active) setState(() => _needsRefresh = true);
        rethrow;
      }
      if (_active) {
        setState(() {
          _quotaRetry = retry;
          _notice = 'quota';
        });
      }
      return false;
    } finally {
      if (_active) {
        setState(() {
          _generation = null;
          _preview = '';
        });
      }
    }
  }

  Future<void> _delete() async {
    final id = _conversation;
    if (!_active || _busy || id == null) return;
    final l10n = AppLocalizations.of(context);
    final confirmed = await _showScopedDialog<bool>(
      builder: (context) => AlertDialog(
        title: Text(l10n.t('ai.writing.delete_title')),
        content: Text(l10n.t('ai.writing.delete_prompt')),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: Text(l10n.t('ai.writing.cancel')),
          ),
          TextButton(
            key: const Key('ai-writing-confirm-delete'),
            onPressed: () => Navigator.pop(context, true),
            child: Text(l10n.t('ai.writing.delete')),
          ),
        ],
      ),
    );
    if (!_active || confirmed != true) return;
    setState(() {
      _busy = true;
      _notice = null;
    });
    try {
      await ref.read(aiWritingApiProvider).deleteConversation(id);
      if (!_active) return;
      _discussion = null;
      _input.clear();
      _search.clear();
      setState(() {
        _conversation = null;
        _messages = [];
        _needsRefresh = false;
        _savedReplyPending = false;
      });
      _updateLocation(null);
    } catch (error) {
      if (!_forgetMissing(id, error) && _active) {
        setState(() {
          _needsRefresh = true;
          _notice = 'ai.writing.delete_unknown';
        });
      }
    } finally {
      _finishOperation();
    }
  }
}
