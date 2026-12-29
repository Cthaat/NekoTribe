part of 'ai_group_draft_screen.dart';

mixin _AiGroupDraftActions on _AiGroupDraftController {
  Future<void> _generate() async {
    if (!_allowed ||
        _needsRefresh ||
        _invalidSearch ||
        _review != null ||
        _deleteConfirm ||
        _availability != 'enabled') {
      return;
    }
    final kind = _kind;
    final explicitSkill = _explicitSkill;
    final searchTerm = _searchTerm;
    await _work(_Phase.generate, (api, token, valid) async {
      var id = _selected;
      if (id == null) {
        final item = await api.create(widget.groupId, token);
        if (!valid()) return;
        id = item.id;
        setState(() {
          _selected = item.id;
          _history = [item, ..._history.where((row) => row.id != item.id)];
        });
      }
      final sequence = _messages.isEmpty ? 0 : _messages.last.sequence;
      final generated = await api.generate(
        id,
        kind,
        sequence,
        token,
        explicitlySelectGroupBrief: explicitSkill,
        searchTerm: searchTerm.isEmpty ? null : searchTerm,
        onDelta: (text) {
          if (valid()) setState(() => _preview += text);
        },
      );
      if (!valid()) return;
      setState(() {
        _phase = _Phase.load;
        _preview = '';
      });
      try {
        final result = await _readMessages(api, token, id);
        if (!valid()) return;
        setState(() {
          _messages = result.messages;
          _oldestPageComplete = result.messages.length < 50;
          _forwardOnly = result.forwardOnly;
          if (!generated) _notice = 'insufficient';
        });
      } catch (error) {
        if (!valid()) return;
        final status = error is ApiException ? error.statusCode : null;
        if (!generated || status == 401 || status == 403 || status == 404) {
          rethrow;
        }
        setState(() {
          _messages = [];
          _needsRefresh = true;
          _clearReview();
          _notice = 'generationSaved';
        });
      }
    });
  }

  Future<void> _removeConversation() async {
    final id = _selected;
    if (id == null || !_allowed || !_deleteConfirm || _needsRefresh) return;
    await _work(_Phase.delete, (api, token, valid) async {
      await api.remove(id, token);
      if (!valid()) return;
      setState(() {
        _history = _history.where((row) => row.id != id).toList();
        _selected = null;
        _messages = [];
        _clearReview();
        _notice = 'deleted';
      });
    });
  }

  void _cancel() {
    if (_phase != _Phase.generate) return;
    _current?.cancel();
    setState(() {
      _current = null;
      _phase = null;
      _preview = '';
      _needsRefresh = true;
      _messages = [];
      _notice = 'cancelled';
    });
  }

  Future<bool> _matchesCurrent(
    AiGroupDraftApi api,
    CancelToken token,
    String id,
    GroupDraftMessage message,
  ) async {
    final page = await api.messages(id, message.sequence - 1, 1, token);
    if (page.isEmpty) return false;
    return _sameDraft(message, page.first);
  }

  void _markStale() => setState(() {
    _messages = [];
    _needsRefresh = true;
    _clearReview();
    _notice = 'conflict';
  });

  Future<void> _startReview(GroupDraftMessage message) async {
    final id = _selected;
    if (id == null ||
        !_allowed ||
        _needsRefresh ||
        _deleteConfirm ||
        message.sources.isEmpty) {
      return;
    }
    await _work(_Phase.review, (api, token, valid) async {
      final matches = await _matchesCurrent(api, token, id, message);
      if (!valid()) return;
      if (!matches) {
        _markStale();
        return;
      }
      setState(() {
        _review = message;
        _savedDraftInput = null;
        _edited.text = message.content;
        _announcement = false;
        _published = null;
      });
    });
  }

  Future<void> _publish() async {
    final id = _selected, draft = _review, content = _edited.text.trim();
    if (id == null ||
        draft == null ||
        !_allowed ||
        _needsRefresh ||
        _publicationNeedsConfirmation ||
        content.isEmpty ||
        utf8.encode(content).length > 4000) {
      return;
    }
    final announcement = _announcement;
    final groupId = widget.groupId;
    final groups = ref.read(groupsApiProvider);
    await _work(_Phase.publish, (api, token, valid) async {
      final matches = await _matchesCurrent(api, token, id, draft);
      if (!valid()) return;
      if (!matches) {
        _markStale();
        return;
      }
      _publicationUnconfirmed = true;
      _publicationRetryConfirmed = false;
      final post = await groups.createPost(
        groupId: groupId,
        content: content,
        isAnnouncement: announcement,
        cancelToken: token,
      );
      if (valid()) {
        setState(() {
          _clearReview();
          _published = post.postId;
          _notice = 'published';
        });
      }
    });
  }

  Future<void> _saveToCloudDraft() async {
    final id = _selected;
    final draft = _review;
    final content = _edited.text;
    if (id == null ||
        draft == null ||
        !_allowed ||
        _needsRefresh ||
        utf8.encode(content).length > 4000) {
      return;
    }
    final scope = PostDraftScope(ref);
    if (!scope.isCurrent(ref)) return;
    final input = V2PostDraftInput(
      groupId: widget.groupId,
      content: content,
      announcement: _announcement,
    );
    await _work(_Phase.saveDraft, (api, token, valid) async {
      final matches = await _matchesCurrent(api, token, id, draft);
      if (!valid() || !scope.isCurrent(ref)) return;
      if (!matches) {
        _markStale();
        return;
      }
      if (_savedDraftInput?.matches(input) == true) return;
      await scope.api.save(input, cancel: token);
      if (valid() && scope.isCurrent(ref)) {
        setState(() {
          _savedDraftInput = input;
          _notice = 'savedToCloud';
        });
      }
    });
  }
}
