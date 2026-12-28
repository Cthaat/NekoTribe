import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/glass/liquid_glass_overlays.dart';
import '../../users/domain/user_models.dart';
import '../data/b31_client_api.dart';
import 'b31_post_thread_sheet.dart';

Future<void> showB31ListsSheet({required BuildContext context, V2PublicUser? candidate}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => B31ListsSheet(candidate: candidate),
  );
}

class B31ListsSheet extends ConsumerStatefulWidget {
  const B31ListsSheet({super.key, this.candidate});

  final V2PublicUser? candidate;

  @override
  ConsumerState<B31ListsSheet> createState() => _B31ListsSheetState();
}

class _B31ListsSheetState extends ConsumerState<B31ListsSheet> {
  final _nameController = TextEditingController();
  final _descController = TextEditingController();
  final _query = TextEditingController();
  List<V2PublicUser> _results = const [];
  bool _searching = false;
  int _searchRevision = 0;
  String? _searchNotice;
  String? _cursor;
  bool _timelineFailed = false;
  bool _expired = false;
  late final VoidCallback _stopListening;

  List<B31UserList> _lists = const [];
  B31UserList? _selected;
  List<B31ThreadPost> _timeline = const [];
  String _visibility = 'private';
  bool _loading = true;
  bool _busy = false;
  bool _unavailable = false;
  String? _errorText;
  int _reqId = 0;

  @override
  void initState() {
    super.initState();
    final store = ref.read(tokenStoreProvider);
    _expired = store.isSessionChanging;
    _stopListening = store.listenSessionChanges(_expire);
    if (!_expired) unawaited(_load());
  }

  @override
  void dispose() {
    _nameController.dispose();
    _descController.dispose();
    _stopListening();
    _query.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    final req = ++_reqId;
    setState(() {
      _loading = true;
      _unavailable = false;
      _errorText = null;
    });
    try {
      final res = await ref.read(b31ClientApiProvider).listUserLists();
      if (!mounted || req != _reqId) return;
      setState(() => _lists = res);
    } catch (e) {
      if (!mounted || req != _reqId) return;
      final l10n = AppLocalizations.of(context);
      setState(() {
        if (B31ClientApi.isUnavailableError(e)) {
          _unavailable = true;
          _errorText = l10n.t('b31.common.unavailable');
        } else {
          _errorText = l10n.t('b31.lists.load_failed');
        }
      });
    } finally {
      if (mounted && req == _reqId) setState(() => _loading = false);
    }
  }

  Future<void> _createList() async {
    if (_expired || _busy) return;
    final l10n = AppLocalizations.of(context);
    setState(() => _busy = true);
    try {
      final created = await ref
          .read(b31ClientApiProvider)
          .createUserList(
            name: _nameController.text,
            description: _descController.text,
            visibility: _visibility,
          );
      if (!mounted || _expired) return;
      _nameController.clear();
      _descController.clear();
      setState(() => _lists = [..._lists, created]);
    } catch (_) {
      if (!mounted || _expired) return;
      ScaffoldMessenger.of(context).showSnackBar(
        liquidGlassSnackBar(context, l10n.t('b31.lists.save_failed')),
      );
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  void _clearSearch() {
    _searchRevision++;
    _searching = false;
    _results = const [];
    _searchNotice = null;
  }

  void _expire() {
    if (!mounted || _expired) return;
    _query.clear();
    _nameController.clear();
    _descController.clear();
    setState(() {
      _expired = true;
      _reqId++;
      _clearSearch();
      _lists = const [];
      _selected = null;
      _timeline = const [];
      _cursor = null;
    });
  }

  Future<void> _search() async {
    final query = _query.text.trim();
    if (_expired || _searching || _busy || query.isEmpty) return;
    setState(() {
      _clearSearch();
      _searching = true;
    });
    final revision = _searchRevision;
    try {
      final page = await ref.read(usersApiProvider).searchUsers(query, size: 12);
      if (!mounted || revision != _searchRevision) return;
      final users = {
        for (final user in page.items)
          if (user.userId > 0 && user.username.isNotEmpty) user.userId: user,
      };
      setState(() {
        _results = users.values.toList();
        if (_results.isEmpty) _searchNotice = 'b31.lists.no_results';
      });
    } catch (_) {
      if (mounted && revision == _searchRevision) {
        setState(() => _searchNotice = 'b31.lists.search_failed');
      }
    } finally {
      if (mounted && revision == _searchRevision) setState(() => _searching = false);
    }
  }

  Future<void> _openList(B31UserList list, {String? cursor}) async {
    if (_expired || (cursor != null && _selected?.id != list.id)) return;
    final req = ++_reqId;
    setState(() {
      _selected = list;
      _busy = true;
      _timelineFailed = false;
      if (cursor == null) {
        _timeline = const [];
        _cursor = null;
        _query.clear();
        _clearSearch();
      }
    });
    try {
      final page = await ref.read(b31ClientApiProvider)
          .getUserListTimeline(list.id, cursor: cursor);
      if (!mounted || req != _reqId) return;
      setState(() {
        _timeline = cursor == null ? page.items : page.appendTo(_timeline);
        _cursor = page.nextCursor;
      });
    } catch (_) {
      if (!mounted || req != _reqId) return;
      setState(() {
        _timeline = const [];
        _cursor = null;
        _timelineFailed = true;
      });
    } finally {
      if (mounted && req == _reqId) setState(() => _busy = false);
    }
  }

  Future<void> _mutateMember(int userId, {required bool add}) async {
    final target = _selected;
    if (target == null || userId <= 0 || _busy || _expired) return;
    setState(() => _busy = true);
    try {
      final api = ref.read(b31ClientApiProvider);
      final updated = add
          ? await api.addUserListMember(listId: target.id, userId: userId)
          : await api.removeUserListMember(listId: target.id, userId: userId);
      if (!mounted || _expired || _selected?.id != target.id) return;
      if (updated.id != target.id) throw const FormatException('Wrong list');
      setState(() {
        _lists = _lists.map((l) => l.id == updated.id ? updated : l).toList();
      });
      await _openList(updated);
    } catch (_) {
      if (!mounted || _expired) return;
      ScaffoldMessenger.of(context).showSnackBar(
        liquidGlassSnackBar(context, AppLocalizations.of(context).t('b31.lists.save_failed')),
      );
    } finally {
      if (mounted && !_expired) setState(() => _busy = false);
    }
  }

  Future<void> _openThread(B31ThreadPost post) async {
    if (_expired || post.source != B31PostSource.thread) return;
    final anchor = (id: post.id, threadId: post.threadId, authorId: post.authorId);
    await showLiquidGlassBottomSheet<void>(
      context: context,
      builder: (_) => B31PostThreadViewerSheet(anchor: anchor),
    );
  }

  Future<void> _renameList(B31UserList item) async {
    if (_expired || _busy) return;
    final l10n = AppLocalizations.of(context);
    final controller = TextEditingController(text: item.name);
    final nextName = await showLiquidGlassDialog<String>(
      context: context,
      builder: (ctx) => LiquidGlassAlertContent(
        title: Text(l10n.t('common.edit')),
        content: TextField(
          controller: controller,
          autofocus: true,
          decoration: InputDecoration(
            labelText: l10n.t('b31.lists.name_hint'),
            border: const OutlineInputBorder(),
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: Text(l10n.t('common.cancel')),
          ),
          FilledButton(
            onPressed: () => Navigator.of(ctx).pop(controller.text.trim()),
            child: Text(l10n.t('common.save')),
          ),
        ],
      ),
    );
    controller.dispose();
    if (!mounted || _expired || nextName == null || nextName.isEmpty || nextName == item.name) return;
    setState(() => _busy = true);
    try {
      final updated = await ref
          .read(b31ClientApiProvider)
          .updateUserList(listId: item.id, name: nextName);
      if (!mounted || _expired) return;
      setState(() {
        _lists = _lists.map((l) => l.id == updated.id ? updated : l).toList();
        if (_selected?.id == updated.id) _selected = updated;
      });
    } catch (_) {
      if (!mounted || _expired) return;
      ScaffoldMessenger.of(context).showSnackBar(
        liquidGlassSnackBar(context, l10n.t('b31.lists.save_failed')),
      );
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _deleteList(int id) async {
    if (_expired || _busy) return;
    setState(() => _busy = true);
    try {
      await ref.read(b31ClientApiProvider).deleteUserList(id);
      if (!mounted || _expired) return;
      setState(() {
        _lists = _lists.where((l) => l.id != id).toList();
        if (_selected?.id == id) {
          _selected = null;
          _timeline = const [];
        }
      });
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    if (_expired) return Center(child: Text(l10n.t('b31.common.unavailable')));
    final candidates = widget.candidate == null ? _results : [widget.candidate!];
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final height = math.min(600.0, MediaQuery.sizeOf(context).height * 0.8);

    return SizedBox(
      height: height,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Icon(Icons.playlist_add_check_rounded, color: scheme.primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    '${l10n.t('b31.lists.title')} (${_lists.length}/$b31MaxListsPerUser)',
                    style: theme.textTheme.titleMedium?.copyWith(
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
                IconButton(
                  tooltip: l10n.t('common.close'),
                  onPressed: () => Navigator.of(context).pop(),
                  icon: const Icon(Icons.close),
                ),
              ],
            ),
            const SizedBox(height: 8),
            Expanded(
              child: _loading && _lists.isEmpty
                  ? const Center(child: CircularProgressIndicator())
                  : _errorText != null
                  ? Center(
                      child: Text(
                        _errorText!,
                        key: const Key('b31-lists-error'),
                        style: theme.textTheme.bodyMedium?.copyWith(
                          color: _unavailable
                              ? scheme.onSurfaceVariant
                              : scheme.error,
                        ),
                      ),
                    )
                  : ListView(
                      children: [
                        Row(
                          children: [
                            Expanded(
                              child: TextField(
                                key: const Key('b31-list-name-input'),
                                controller: _nameController,
                                decoration: InputDecoration(
                                  labelText: l10n.t('b31.lists.name_label'),
                                  isDense: true,
                                  border: const OutlineInputBorder(),
                                ),
                              ),
                            ),
                            const SizedBox(width: 8),
                            SizedBox(
                              width: 164,
                              child: LiquidGlassSegmentedControl<String>(
                                height: 38,
                                selected: _visibility,
                                options: [
                                  ('private', l10n.t('b31.lists.private')),
                                  ('public', l10n.t('b31.lists.public')),
                                ],
                                onSelect: (next) =>
                                    setState(() => _visibility = next),
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 8),
                        Align(
                          alignment: Alignment.centerRight,
                          child: FilledButton(
                            key: const Key('b31-list-create'),
                            onPressed: _busy ? null : _createList,
                            child: Text(l10n.t('b31.lists.create')),
                          ),
                        ),
                        const SizedBox(height: 12),
                        for (final item in _lists)
                          Padding(
                            padding: const EdgeInsets.only(bottom: 8),
                            child: Container(
                              decoration: BoxDecoration(
                                color: Theme.of(context).colorScheme.surfaceContainerLow,
                                borderRadius: BorderRadius.circular(AppRadius.inner),
                                border: Border.all(
                                  color: Theme.of(context)
                                      .colorScheme
                                      .outlineVariant
                                      .withValues(alpha: 0.7),
                                ),
                              ),
                              child: ListTile(
                                title: Text(item.name),
                                subtitle: Text(
                                  '${item.visibility} · ${item.memberCount}',
                                  style: const TextStyle(
                                    fontFeatures: [FontFeature.tabularFigures()],
                                  ),
                                ),
                                selected: _selected?.id == item.id,
                                trailing: Row(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    IconButton(
                                      tooltip: l10n.t('common.edit'),
                                      onPressed: _busy
                                          ? null
                                          : () => unawaited(_renameList(item)),
                                      icon: const Icon(Icons.edit_outlined, size: 18),
                                    ),
                                    IconButton(
                                      tooltip: l10n.t('common.delete'),
                                      onPressed: () =>
                                          unawaited(_deleteList(item.id)),
                                      icon: const Icon(Icons.delete_outline),
                                    ),
                                  ],
                                ),
                                onTap: _busy ? null : () => unawaited(_openList(item)),
                              ),
                            ),
                          ),
                        if (_selected != null) ...[
                          const Divider(height: 24),
                          if (widget.candidate == null)
                            TextField(
                              key: const Key('b31-list-member-input'),
                              controller: _query,
                              enabled: !_busy,
                              maxLength: 80,
                              textInputAction: TextInputAction.search,
                              onChanged: (_) => setState(_clearSearch),
                              onSubmitted: (_) => _search(),
                              decoration: InputDecoration(
                                labelText: l10n.t('b31.lists.search_hint'),
                                border: const OutlineInputBorder(),
                                suffixIcon: IconButton(
                                  tooltip: l10n.t('common.search'),
                                  onPressed: _busy || _searching ? null : _search,
                                  icon: const Icon(Icons.search),
                                ),
                              ),
                            ),
                          if (_searching || _busy) const LinearProgressIndicator(),
                          if (_searchNotice != null) Text(l10n.t(_searchNotice!)),
                          for (final person in candidates)
                            ListTile(
                              title: Text('@${person.username}', overflow: TextOverflow.ellipsis),
                              subtitle: Text(person.displayName, overflow: TextOverflow.ellipsis),
                              trailing: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  IconButton(
                                    key: ValueKey('b31-list-add-${person.userId}'),
                                    tooltip: l10n.t('b31.lists.add_member'),
                                    onPressed: _busy ? null : () => _mutateMember(person.userId, add: true),
                                    icon: const Icon(Icons.person_add_alt_outlined),
                                  ),
                                  IconButton(
                                    key: ValueKey('b31-list-remove-${person.userId}'),
                                    tooltip: l10n.t('b31.lists.remove_member'),
                                    onPressed: _busy ? null : () => _mutateMember(person.userId, add: false),
                                    icon: const Icon(Icons.person_remove_outlined),
                                  ),
                                ],
                              ),
                            ),
                          const SizedBox(height: 10),
                          if (_timelineFailed)
                            TextButton(
                              onPressed: _busy ? null : () => _openList(_selected!),
                              child: Text('${l10n.t('b31.lists.load_failed')} ${l10n.t('common.retry')}'),
                            )
                          else if (!_busy && _timeline.isEmpty)
                            Text(l10n.t('b31.lists.empty_timeline')),
                          for (final post in _timeline)
                            Padding(
                              padding: const EdgeInsets.only(bottom: 8),
                              child: Container(
                                padding: const EdgeInsets.all(12),
                                decoration: BoxDecoration(
                                  color: scheme.surfaceContainerLow,
                                  borderRadius: BorderRadius.circular(AppRadius.inner),
                                  border: Border.all(color: scheme.outlineVariant.withValues(alpha: 0.7)),
                                ),
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Text('#${post.id} · @${post.authorId}', style: theme.textTheme.labelSmall),
                                    Text(post.content),
                                    if (post.source == B31PostSource.thread)
                                      TextButton(
                                        key: ValueKey('b31-thread-${post.id}'),
                                        onPressed: _busy ? null : () => _openThread(post),
                                        child: Text(l10n.t('b31.thread.view_action')),
                                      ),
                                    if (post.source == B31PostSource.post)
                                      TextButton(
                                        key: ValueKey('b31-post-${post.id}'),
                                        onPressed: _busy ? null : () => context.push('/posts/${post.id}'),
                                        child: Text(l10n.t('b31.lists.open_post')),
                                      ),
                                  ],
                                ),
                              ),
                            ),
                          if (_cursor != null)
                            OutlinedButton(
                              key: const Key('b31-list-more'),
                              onPressed: _busy ? null : () => _openList(_selected!, cursor: _cursor),
                              child: Text(l10n.t('feed.load_more')),
                            ),
                        ],
                      ],
                    ),
            ),
          ],
        ),
      ),
    );
  }
}
