import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/glass/liquid_glass_overlays.dart';
import '../data/b31_client_api.dart';

Future<void> showB31ListsSheet({required BuildContext context}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => const B31ListsSheet(),
  );
}

class B31ListsSheet extends ConsumerStatefulWidget {
  const B31ListsSheet({super.key});

  @override
  ConsumerState<B31ListsSheet> createState() => _B31ListsSheetState();
}

class _B31ListsSheetState extends ConsumerState<B31ListsSheet> {
  final _nameController = TextEditingController();
  final _descController = TextEditingController();
  final _memberIdController = TextEditingController();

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
    unawaited(_load());
  }

  @override
  void dispose() {
    _nameController.dispose();
    _descController.dispose();
    _memberIdController.dispose();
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
    if (_busy) return;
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
      if (!mounted) return;
      _nameController.clear();
      _descController.clear();
      setState(() => _lists = [..._lists, created]);
    } catch (_) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        liquidGlassSnackBar(context, l10n.t('b31.lists.save_failed')),
      );
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _openList(B31UserList list) async {
    setState(() {
      _selected = list;
      _busy = true;
    });
    try {
      final posts = await ref
          .read(b31ClientApiProvider)
          .getUserListTimeline(list.id);
      if (!mounted) return;
      setState(() => _timeline = posts);
    } catch (_) {
      if (!mounted) return;
      setState(() => _timeline = const []);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _addMember() async {
    await _mutateMember(add: true);
  }

  Future<void> _removeMember() async {
    await _mutateMember(add: false);
  }

  Future<void> _mutateMember({required bool add}) async {
    final target = _selected;
    final userId = int.tryParse(_memberIdController.text.trim());
    if (target == null || userId == null || userId <= 0 || _busy) return;
    setState(() => _busy = true);
    try {
      final api = ref.read(b31ClientApiProvider);
      final updated = add
          ? await api.addUserListMember(listId: target.id, userId: userId)
          : await api.removeUserListMember(listId: target.id, userId: userId);
      final posts = await api.getUserListTimeline(updated.id);
      if (!mounted) return;
      _memberIdController.clear();
      setState(() {
        _selected = updated;
        _lists = _lists.map((l) => l.id == updated.id ? updated : l).toList();
        _timeline = posts;
      });
    } catch (_) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        liquidGlassSnackBar(
          context,
          AppLocalizations.of(context).t('b31.lists.save_failed'),
        ),
      );
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _renameList(B31UserList item) async {
    if (_busy) return;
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
    if (nextName == null || nextName.isEmpty || nextName == item.name) return;
    setState(() => _busy = true);
    try {
      final updated = await ref
          .read(b31ClientApiProvider)
          .updateUserList(listId: item.id, name: nextName);
      if (!mounted) return;
      setState(() {
        _lists = _lists.map((l) => l.id == updated.id ? updated : l).toList();
        if (_selected?.id == updated.id) _selected = updated;
      });
    } catch (_) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        liquidGlassSnackBar(context, l10n.t('b31.lists.save_failed')),
      );
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _deleteList(int id) async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      await ref.read(b31ClientApiProvider).deleteUserList(id);
      if (!mounted) return;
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
                                onTap: () => unawaited(_openList(item)),
                              ),
                            ),
                          ),
                        if (_selected != null) ...[
                          const Divider(height: 24),
                          Row(
                            children: [
                              Expanded(
                                child: TextField(
                                  key: const Key('b31-list-member-input'),
                                  controller: _memberIdController,
                                  keyboardType: TextInputType.number,
                                  decoration: InputDecoration(
                                    labelText: l10n.t('b31.lists.member_id'),
                                    isDense: true,
                                    border: const OutlineInputBorder(),
                                  ),
                                ),
                              ),
                              const SizedBox(width: 8),
                              FilledButton(
                                key: const Key('b31-list-member-add'),
                                onPressed: _busy ? null : _addMember,
                                child: Text(l10n.t('b31.lists.add_member')),
                              ),
                              const SizedBox(width: 4),
                              IconButton(
                                key: const Key('b31-list-member-remove'),
                                tooltip: l10n.t('common.delete'),
                                onPressed: _busy ? null : _removeMember,
                                icon: const Icon(Icons.person_remove_outlined),
                              ),
                            ],
                          ),
                          const SizedBox(height: 10),
                          for (final post in _timeline)
                            Padding(
                              padding: const EdgeInsets.only(bottom: 8),
                              child: Container(
                                padding: const EdgeInsets.all(12),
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
                                child: Text(post.content),
                              ),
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
