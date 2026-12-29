import 'dart:convert';

import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../core/network/api_exception.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/widgets/responsive.dart';
import '../../groups/domain/group_models.dart';
import '../../posts/domain/post_draft.dart';
import '../../posts/presentation/post_draft_scope.dart';
import '../data/ai_group_draft_api.dart';
import '../data/ai_writing_api.dart';
import 'ai_quota_notice.dart';
import 'ai_skill_metadata.dart';

part 'ai_group_draft_controller.dart';
part 'ai_group_draft_actions.dart';
part 'ai_group_draft_reply.dart';

bool canUseGroupDrafts(V2Group group) =>
    group.privacy == 'public' &&
    group.isActive == 1 &&
    group.membership.status == 'active' &&
    (group.membership.role == 'owner' || group.membership.role == 'admin');

class AiGroupDraftScreen extends ConsumerStatefulWidget {
  const AiGroupDraftScreen({
    super.key,
    required this.groupId,
    required this.slug,
  });
  final int groupId;
  final String slug;

  @override
  ConsumerState<AiGroupDraftScreen> createState() => _AiGroupDraftScreenState();
}

enum _Phase { load, page, generate, review, publish, saveDraft, delete }

class _AiGroupDraftScreenState extends _AiGroupDraftController
    with _AiGroupDraftActions {
  void _openPost(int postId, {int? commentId}) {
    final path = '/groups/${Uri.encodeComponent(widget.slug)}/posts/$postId';
    context.push(commentId == null ? path : '$path?comment=$commentId');
  }

  @override
  Widget build(BuildContext context) {
    ref.listen(aiGroupDraftApiProvider, (old, next) {
      if (old != null && !identical(old, next)) _expire();
    });
    ref.listen(groupsApiProvider, (old, next) {
      if (old != null && !identical(old, next)) _expire();
    });
    ref.listen(aiWritingApiProvider, (old, next) {
      if (old != null && !identical(old, next)) _expire();
    });
    final l10n = AppLocalizations.of(context);
    String label(String name) => l10n.t('ai.groupDraft.$name');
    final theme = Theme.of(context);
    final busy = _phase != null;
    final availability = _availability;
    final notice = _notice;
    final published = _published;
    final editedBytes = _review == null
        ? 0
        : utf8.encode(_edited.text.trim()).length;
    return Scaffold(
      appBar: AppBar(
        title: Text(label('title')),
        actions: [
          IconButton(
            key: const Key('group-draft-refresh'),
            tooltip: l10n.t('common.refresh'),
            icon: const Icon(Icons.refresh),
            onPressed: busy || _expired ? null : _reload,
          ),
        ],
      ),
      body: Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(
            maxWidth: AppBreakpoints.contentMaxWidth,
          ),
          child: ListView(
            padding: const EdgeInsets.all(16),
            children: [
              if (busy) const LinearProgressIndicator(),
              if (busy)
                Semantics(
                  liveRegion: true,
                  child: Text(
                    label(_phase == _Phase.generate ? 'generating' : 'working'),
                  ),
                ),
              if (notice != null)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 8),
                  child: Semantics(
                    liveRegion: true,
                    child: Text(
                      notice == 'quota'
                          ? aiQuotaNotice(l10n, _quotaRetry)
                          : label(notice),
                    ),
                  ),
                ),
              if (published != null)
                Align(
                  alignment: Alignment.centerLeft,
                  child: TextButton(
                    onPressed: () => _openPost(published),
                    child: Text(label('openPost')),
                  ),
                ),
              if (_publicationUnconfirmed && !busy)
                Align(
                  alignment: Alignment.centerLeft,
                  child: TextButton(
                    onPressed: () => context.push(
                      '/groups/${Uri.encodeComponent(widget.slug)}',
                    ),
                    child: Text(label('checkGroupPosts')),
                  ),
                ),
              if (_allowed) ...[
                Text(_groupName, style: theme.textTheme.titleSmall),
                if (_skill != null || _modelConfigRevision != null)
                  AiSkillMetadata(
                    skill: _skill,
                    modelConfigRevision: _modelConfigRevision,
                  ),
                if (availability != 'enabled')
                  Semantics(
                    liveRegion: true,
                    child: Text(l10n.t('ai.availability.$availability')),
                  ),
                Wrap(
                  spacing: 8,
                  runSpacing: 4,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    Text(label('history'), style: theme.textTheme.titleMedium),
                    TextButton(
                      onPressed: busy ? null : _newConversation,
                      child: Text(label('new')),
                    ),
                    if (_selected != null && _review == null)
                      TextButton(
                        onPressed: busy || _needsRefresh
                            ? null
                            : () => setState(() => _deleteConfirm = true),
                        child: Text(label('delete')),
                      ),
                    if (_next != null)
                      TextButton(
                        onPressed: busy
                            ? null
                            : () => _work(
                                _Phase.page,
                                (api, token, valid) =>
                                    _pageHistory(api, token, valid, _next),
                              ),
                        child: Text(label('more')),
                      ),
                  ],
                ),
                if (_history.isEmpty && !busy) Text(label('noHistory')),
                if (_history.isNotEmpty)
                  SizedBox(
                    height: 128,
                    child: ListView.builder(
                      primary: false,
                      itemCount: _history.length,
                      itemBuilder: (_, index) {
                        final item = _history[index];
                        return ListTile(
                          dense: true,
                          selected: _selected == item.id,
                          title: Text(
                            item.title?.isNotEmpty == true
                                ? item.title!
                                : label('untitled'),
                          ),
                          subtitle: Text(
                            item.updatedAt,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                          onTap: busy ? null : () => _open(item),
                        );
                      },
                    ),
                  ),
                const SizedBox(height: 12),
                if (_deleteConfirm)
                  Card(
                    child: Padding(
                      padding: const EdgeInsets.all(12),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(label('deleteQuestion')),
                          Wrap(
                            spacing: 8,
                            children: [
                              TextButton(
                                onPressed: busy ? null : _removeConversation,
                                child: Text(label('confirmDelete')),
                              ),
                              TextButton(
                                onPressed: busy
                                    ? null
                                    : () => setState(
                                        () => _deleteConfirm = false,
                                      ),
                                child: Text(l10n.t('common.cancel')),
                              ),
                            ],
                          ),
                        ],
                      ),
                    ),
                  ),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    DropdownButton<GroupDraftKind>(
                      value: _kind,
                      hint: Text(label('kind')),
                      items: GroupDraftKind.values
                          .map(
                            (kind) => DropdownMenuItem(
                              value: kind,
                              child: Text(label(kind.key)),
                            ),
                          )
                          .toList(),
                      onChanged: busy || _review != null
                          ? null
                          : (value) {
                              if (value != null) setState(() => _kind = value);
                            },
                    ),
                    Semantics(
                      label: label('skill'),
                      child: DropdownButton<bool>(
                        value: _explicitSkill,
                        items: [
                          DropdownMenuItem(
                            value: false,
                            child: Text(label('automaticSkill')),
                          ),
                          DropdownMenuItem(
                            value: true,
                            child: Text(label('groupBriefSkill')),
                          ),
                        ],
                        onChanged: busy || _review != null
                            ? null
                            : (value) {
                                if (value != null) {
                                  setState(() => _explicitSkill = value);
                                }
                              },
                      ),
                    ),
                    if (_review == null)
                      SizedBox(
                        width: 220,
                        child: TextField(
                          key: const Key('group-draft-search'),
                          controller: _search,
                          enabled: !busy,
                          onChanged: (_) => setState(() {}),
                          decoration: InputDecoration(
                            labelText: label('searchTerm'),
                          ),
                        ),
                      ),
                    FilledButton(
                      onPressed:
                          busy ||
                              _needsRefresh ||
                              _invalidSearch ||
                              availability != 'enabled' ||
                              _review != null ||
                              _deleteConfirm
                          ? null
                          : _generate,
                      child: Text(label('generate')),
                    ),
                    if (_phase == _Phase.generate)
                      OutlinedButton(
                        onPressed: _cancel,
                        child: Text(l10n.t('common.cancel')),
                      ),
                  ],
                ),
                if (_preview.isNotEmpty && _phase == _Phase.generate)
                  ConstrainedBox(
                    constraints: const BoxConstraints(maxHeight: 160),
                    child: SingleChildScrollView(child: Text(_preview)),
                  ),
                if (_invalidSearch && _review == null)
                  Text(
                    label('searchInvalid'),
                    style: TextStyle(
                      color: Theme.of(context).colorScheme.error,
                    ),
                  ),
                if (_review != null)
                  Card(
                    child: Padding(
                      padding: const EdgeInsets.all(12),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            label('reviewTitle'),
                            style: theme.textTheme.titleSmall,
                          ),
                          const SizedBox(height: 8),
                          TextField(
                            key: const Key('group-draft-editor'),
                            controller: _edited,
                            enabled: !busy,
                            minLines: 3,
                            maxLines: 7,
                            onChanged: (_) => setState(() {}),
                            decoration: InputDecoration(
                              labelText: label('draftText'),
                              counterText: label(
                                'draftBytes',
                              ).replaceFirst('{bytes}', '$editedBytes'),
                              errorText: editedBytes > 4000
                                  ? label('tooLong')
                                  : null,
                              border: const OutlineInputBorder(),
                            ),
                          ),
                          CheckboxListTile(
                            contentPadding: EdgeInsets.zero,
                            title: Text(label('publishAsAnnouncement')),
                            value: _announcement,
                            onChanged: busy
                                ? null
                                : (value) => setState(
                                    () => _announcement = value ?? false,
                                  ),
                          ),
                          if (_publicationUnconfirmed && !_needsRefresh)
                            CheckboxListTile(
                              contentPadding: EdgeInsets.zero,
                              title: Text(label('confirmPublicationRetry')),
                              value: _publicationRetryConfirmed,
                              onChanged: busy
                                  ? null
                                  : (value) => setState(() {
                                      _publicationRetryConfirmed =
                                          value ?? false;
                                    }),
                            ),
                          Wrap(
                            spacing: 8,
                            runSpacing: 4,
                            children: [
                              FilledButton(
                                onPressed:
                                    busy ||
                                        _needsRefresh ||
                                        _publicationNeedsConfirmation ||
                                        editedBytes == 0 ||
                                        editedBytes > 4000
                                    ? null
                                    : _publish,
                                child: Text(label('confirmPublish')),
                              ),
                              TextButton(
                                key: const Key('ai-group-save-cloud-draft'),
                                onPressed:
                                    busy || _needsRefresh || editedBytes > 4000
                                    ? null
                                    : _saveToCloudDraft,
                                child: Text(l10n.t('draft.save')),
                              ),
                              TextButton(
                                onPressed: busy
                                    ? null
                                    : () => setState(_clearReview),
                                child: Text(l10n.t('common.cancel')),
                              ),
                            ],
                          ),
                        ],
                      ),
                    ),
                  ),
                for (final message in _messages.reversed.where(
                  (entry) => entry.role == 'assistant',
                ))
                  _GroupDraftReply(
                    message: message,
                    openPost: _openPost,
                    onReview:
                        busy ||
                            _needsRefresh ||
                            _review != null ||
                            _deleteConfirm
                        ? null
                        : () => _startReview(message),
                  ),
                if (_hasOlderMessages)
                  TextButton(
                    onPressed: busy || _needsRefresh ? null : _loadOlder,
                    child: Text(l10n.t('chat.dm.load_older')),
                  ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}
