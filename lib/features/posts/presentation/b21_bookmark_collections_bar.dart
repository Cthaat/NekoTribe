import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/network/api_exception.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/motion/animated_count.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_overlays.dart';
import '../../../shared/widgets/status_views.dart';
import '../data/b21_bookmarks_revisions_api.dart';

IconData b21IconForKey(String iconKey) {
  return switch (iconKey) {
    'sparkles' => Icons.auto_awesome_outlined,
    'code' => Icons.code_rounded,
    'book' => Icons.menu_book_outlined,
    'heart' => Icons.favorite_border_rounded,
    'folder' => Icons.folder_outlined,
    _ => Icons.bookmark_border_rounded,
  };
}

String _describeValidationError(
  AppLocalizations l10n,
  B21CollectionValidationError error,
) {
  return switch (error) {
    B21CollectionValidationError.nameRequired =>
      l10n.t('b21.collections.validation_name_required'),
    B21CollectionValidationError.nameTooLong =>
      l10n.t('b21.collections.validation_name_too_long'),
    B21CollectionValidationError.descriptionTooLong =>
      l10n.t('b21.collections.validation_description_too_long'),
    B21CollectionValidationError.controlChars =>
      l10n.t('b21.collections.validation_control_chars'),
    _ => l10n.t('b21.collections.validation_invalid'),
  };
}

class B21BookmarkCollectionsBar extends ConsumerStatefulWidget {
  const B21BookmarkCollectionsBar({
    super.key,
    required this.selectedFilter,
    required this.onFilterChanged,
    this.onCollectionsChanged,
  });

  final B21BookmarkFilter selectedFilter;
  final ValueChanged<B21BookmarkFilter> onFilterChanged;
  final VoidCallback? onCollectionsChanged;

  @override
  ConsumerState<B21BookmarkCollectionsBar> createState() =>
      _B21BookmarkCollectionsBarState();
}

class _B21BookmarkCollectionsBarState
    extends ConsumerState<B21BookmarkCollectionsBar> {
  List<V2BookmarkCollection> _collections = const [];
  bool _loading = true;
  Object? _error;
  int _request = 0;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final request = ++_request;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final list = await ref
          .read(b21BookmarksRevisionsApiProvider)
          .listCollections();
      if (!mounted || request != _request) return;
      setState(() {
        _collections = list;
        _loading = false;
      });
      if (widget.selectedFilter.collectionId != null &&
          !list.any(
            (item) => item.collectionId == widget.selectedFilter.collectionId,
          )) {
        widget.onFilterChanged(const B21BookmarkFilter.all());
      }
    } catch (error) {
      if (!mounted || request != _request) return;
      setState(() {
        _error = error;
        _loading = false;
      });
    }
  }

  Future<void> _openEditor({V2BookmarkCollection? editing}) async {
    final saved = await showLiquidGlassDialog<V2BookmarkCollection>(
      context: context,
      builder: (_) => _CollectionEditorDialog(editing: editing),
    );
    if (!mounted || saved == null) return;
    if (editing == null) {
      widget.onFilterChanged(B21BookmarkFilter.collection(saved.collectionId));
    }
    widget.onCollectionsChanged?.call();
    await _load();
  }

  Future<void> _deleteCollection(V2BookmarkCollection target) async {
    final l10n = AppLocalizations.of(context);
    final confirmed = await showLiquidGlassDialog<bool>(
      context: context,
      builder: (dialogContext) => LiquidGlassAlertContent(
        title: Text(l10n.t('b21.collections.delete_title')),
        content: Text(l10n.t('b21.collections.delete_description')),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialogContext, false),
            child: Text(l10n.t('common.cancel')),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(dialogContext, true),
            child: Text(l10n.t('common.delete')),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    try {
      await ref
          .read(b21BookmarksRevisionsApiProvider)
          .deleteCollection(target.collectionId);
      if (!mounted) return;
      if (widget.selectedFilter.collectionId == target.collectionId) {
        widget.onFilterChanged(const B21BookmarkFilter.all());
      }
      widget.onCollectionsChanged?.call();
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(liquidGlassSnackBar(context, l10n.t('b21.collections.deleted')));
      await _load();
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        liquidGlassSnackBar(context, ErrorView.describe(context, error)),
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final selectedId = widget.selectedFilter.collectionId;
    final selectedCollection = selectedId == null
        ? null
        : _collections.cast<V2BookmarkCollection?>().firstWhere(
            (item) => item?.collectionId == selectedId,
            orElse: () => null,
          );

    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 10, 16, 6),
      child: Container(
        decoration: BoxDecoration(
          color: scheme.surface,
          borderRadius: BorderRadius.circular(AppRadius.inner),
          border: Border.all(
            color: scheme.outlineVariant.withValues(alpha: 0.7),
          ),
        ),
        child: Padding(
          padding: const EdgeInsets.all(12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              Row(
                children: [
                  Icon(Icons.collections_bookmark_outlined, size: 18, color: scheme.primary),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      l10n.t('b21.collections.title'),
                      style: theme.textTheme.titleSmall?.copyWith(
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                  IconButton(
                    key: const Key('b21-refresh-collections-button'),
                    tooltip: l10n.t('b21.collections.refresh'),
                    icon: _loading
                        ? const SizedBox.square(
                            dimension: 16,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Icon(Icons.refresh_rounded, size: 18),
                    onPressed: _loading ? null : _load,
                  ),
                  FilledButton.tonalIcon(
                    key: const Key('b21-create-collection-button'),
                    onPressed: _collections.length >= b21MaxCollections
                        ? null
                        : () => _openEditor(),
                    icon: const Icon(Icons.add_rounded, size: 16),
                    label: Text(l10n.t('b21.collections.create')),
                  ),
                ],
              ),
              if (_error != null) ...[
                const SizedBox(height: 6),
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        _error is ApiException &&
                                ((_error as ApiException).statusCode == 503 ||
                                    (_error as ApiException).code == 50301)
                            ? l10n.t('b21.collections.unavailable')
                            : ErrorView.describe(context, _error!),
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: scheme.onSurfaceVariant,
                        ),
                      ),
                    ),
                    TextButton(
                      onPressed: _load,
                      child: Text(l10n.t('common.retry')),
                    ),
                  ],
                ),
              ],
              const SizedBox(height: 8),
              SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: Row(
                  children: [
                    ChoiceChip(
                      key: const Key('b21-filter-all'),
                      label: Text(l10n.t('b21.collections.all')),
                      selected: widget.selectedFilter.isAll,
                      onSelected: (_) =>
                          widget.onFilterChanged(const B21BookmarkFilter.all()),
                    ),
                    const SizedBox(width: 8),
                    ChoiceChip(
                      key: const Key('b21-filter-unassigned'),
                      label: Text(l10n.t('b21.collections.unassigned')),
                      selected: widget.selectedFilter.isUnassigned,
                      onSelected: (_) => widget.onFilterChanged(
                        const B21BookmarkFilter.unassigned(),
                      ),
                    ),
                    for (final item in _collections) ...[
                      const SizedBox(width: 8),
                      ChoiceChip(
                        key: Key('b21-filter-collection-${item.collectionId}'),
                        avatar: Icon(b21IconForKey(item.iconKey), size: 16),
                        label: AnimatedCount(
                          count: item.itemCount,
                          format: (n) => '${item.name} ($n)',
                        ),
                        selected: selectedId == item.collectionId,
                        onSelected: (_) => widget.onFilterChanged(
                          B21BookmarkFilter.collection(item.collectionId),
                        ),
                      ),
                    ],
                  ],
                ),
              ),
              if (selectedCollection != null) ...[
                const SizedBox(height: 8),
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        selectedCollection.description ??
                            selectedCollection.name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: scheme.onSurfaceVariant,
                        ),
                      ),
                    ),
                    TextButton.icon(
                      onPressed: () => _openEditor(editing: selectedCollection),
                      icon: const Icon(Icons.edit_outlined, size: 15),
                      label: Text(l10n.t('common.edit')),
                    ),
                    TextButton.icon(
                      onPressed: () => _deleteCollection(selectedCollection),
                      icon: Icon(Icons.delete_outline, size: 15, color: scheme.error),
                      label: Text(
                        l10n.t('common.delete'),
                        style: TextStyle(color: scheme.error),
                      ),
                    ),
                  ],
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

class _CollectionEditorDialog extends ConsumerStatefulWidget {
  const _CollectionEditorDialog({this.editing});

  final V2BookmarkCollection? editing;

  @override
  ConsumerState<_CollectionEditorDialog> createState() =>
      _CollectionEditorDialogState();
}

class _CollectionEditorDialogState
    extends ConsumerState<_CollectionEditorDialog> {
  late final TextEditingController _name = TextEditingController(
    text: widget.editing?.name ?? '',
  );
  late final TextEditingController _description = TextEditingController(
    text: widget.editing?.description ?? '',
  );
  late String _iconKey = widget.editing?.iconKey ?? 'bookmark';
  bool _saving = false;
  String? _errorText;

  @override
  void dispose() {
    _name.dispose();
    _description.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    if (_saving) return;
    final l10n = AppLocalizations.of(context);
    final editing = widget.editing;
    final result = validateB21BookmarkCollectionInput(
      name: _name.text,
      description: _description.text,
      includeDescription: true,
      iconKey: _iconKey,
      forUpdate: editing != null,
    );
    if (!result.isValid) {
      setState(() {
        _errorText = _describeValidationError(l10n, result.error!);
      });
      return;
    }

    setState(() {
      _saving = true;
      _errorText = null;
    });
    try {
      final api = ref.read(b21BookmarksRevisionsApiProvider);
      final saved = editing == null
          ? await api.createCollection(result.value!)
          : await api.updateCollection(editing.collectionId, result.value!);
      if (!mounted) return;
      Navigator.pop(context, saved);
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        if (error is ApiException &&
            (error.statusCode == 409 || error.code == 40901)) {
          _errorText = l10n.t('b21.collections.conflict');
        } else {
          _errorText = ErrorView.describe(context, error);
        }
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final editing = widget.editing;
    return LiquidGlassAlertContent(
      title: Text(
        l10n.t(
          editing == null
              ? 'b21.collections.create_title'
              : 'b21.collections.edit_title',
        ),
      ),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          TextField(
            key: const Key('b21-collection-name-input'),
            controller: _name,
            maxLength: b21MaxCollectionNameCodePoints,
            decoration: InputDecoration(
              labelText: l10n.t('b21.collections.name_label'),
            ),
          ),
          const SizedBox(height: 8),
          TextField(
            key: const Key('b21-collection-description-input'),
            controller: _description,
            maxLength: b21MaxCollectionDescriptionCodePoints,
            maxLines: 2,
            decoration: InputDecoration(
              labelText: l10n.t('b21.collections.description_label'),
            ),
          ),
          const SizedBox(height: 8),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: [
              for (final key in b21BookmarkIconKeys)
                ChoiceChip(
                  avatar: Icon(b21IconForKey(key), size: 16),
                  label: Text(key),
                  selected: _iconKey == key,
                  onSelected: (_) => setState(() => _iconKey = key),
                ),
            ],
          ),
          if (_errorText != null) ...[
            const SizedBox(height: 8),
            Text(
              _errorText!,
              style: TextStyle(color: Theme.of(context).colorScheme.error),
            ),
          ],
        ],
      ),
      actions: [
        TextButton(
          onPressed: _saving ? null : () => Navigator.pop(context),
          child: Text(l10n.t('common.cancel')),
        ),
        FilledButton(
          onPressed: _saving ? null : _submit,
          child: Text(l10n.t('common.save')),
        ),
      ],
    );
  }
}

Future<void> showB21CollectionPickerSheet({
  required BuildContext context,
  required int postId,
  ValueChanged<bool?>? onBookmarkStateChanged,
}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => _B21CollectionPickerContent(
      postId: postId,
      onBookmarkStateChanged: onBookmarkStateChanged,
    ),
  );
}

class _B21CollectionPickerContent extends ConsumerStatefulWidget {
  const _B21CollectionPickerContent({
    required this.postId,
    this.onBookmarkStateChanged,
  });

  final int postId;
  final ValueChanged<bool?>? onBookmarkStateChanged;

  @override
  ConsumerState<_B21CollectionPickerContent> createState() =>
      _B21CollectionPickerContentState();
}

class _B21CollectionPickerContentState
    extends ConsumerState<_B21CollectionPickerContent> {
  List<V2BookmarkCollection> _collections = const [];
  final Set<int> _pendingIds = {};
  bool _loading = true;
  Object? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final list = await ref
          .read(b21BookmarksRevisionsApiProvider)
          .listCollections(postId: widget.postId);
      if (!mounted) return;
      setState(() {
        _collections = list;
        _loading = false;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _error = error;
        _loading = false;
      });
    }
  }

  Future<void> _toggle(V2BookmarkCollection item) async {
    if (_pendingIds.contains(item.collectionId)) return;
    setState(() => _pendingIds.add(item.collectionId));
    try {
      final api = ref.read(b21BookmarksRevisionsApiProvider);
      final wasIn = item.containsPost == true;
      final state = wasIn
          ? await api.removePostFromCollection(
              collectionId: item.collectionId,
              postId: widget.postId,
            )
          : await api.addPostToCollection(
              collectionId: item.collectionId,
              postId: widget.postId,
            );
      if (!mounted) return;
      setState(() {
        _collections = [
          for (final candidate in _collections)
            if (candidate.collectionId == item.collectionId)
              candidate.copyWith(
                containsPost: state.inCollection,
                itemCount: (candidate.itemCount +
                        (state.inCollection == wasIn
                            ? 0
                            : (state.inCollection ? 1 : -1)))
                    .clamp(0, 1 << 30),
              )
            else
              candidate,
        ];
      });
      widget.onBookmarkStateChanged?.call(state.isBookmarked);
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        liquidGlassSnackBar(context, ErrorView.describe(context, error)),
      );
    } finally {
      if (mounted) {
        setState(() => _pendingIds.remove(item.collectionId));
      }
    }
  }

  Future<void> _quickCreate() async {
    final created = await showLiquidGlassDialog<V2BookmarkCollection>(
      context: context,
      builder: (_) => const _CollectionEditorDialog(),
    );
    if (!mounted || created == null) return;
    try {
      final state = await ref
          .read(b21BookmarksRevisionsApiProvider)
          .addPostToCollection(
            collectionId: created.collectionId,
            postId: widget.postId,
          );
      if (!mounted) return;
      widget.onBookmarkStateChanged?.call(state.isBookmarked);
      await _load();
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        liquidGlassSnackBar(context, ErrorView.describe(context, error)),
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(20, 4, 20, 24),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  l10n.t('b21.collections.picker_title'),
                  style: theme.textTheme.titleMedium?.copyWith(
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
              TextButton.icon(
                onPressed: _collections.length >= b21MaxCollections
                    ? null
                    : _quickCreate,
                icon: const Icon(Icons.add_rounded, size: 16),
                label: Text(l10n.t('b21.collections.create')),
              ),
            ],
          ),
          const SizedBox(height: 8),
          if (_loading)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 24),
              child: Center(child: CircularProgressIndicator()),
            )
          else if (_error != null)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 16),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(ErrorView.describe(context, _error!)),
                  const SizedBox(height: 8),
                  OutlinedButton(
                    onPressed: _load,
                    child: Text(l10n.t('common.retry')),
                  ),
                ],
              ),
            )
          else if (_collections.isEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 16),
              child: Text(l10n.t('b21.collections.empty')),
            )
          else
            Flexible(
              child: ListView.separated(
                shrinkWrap: true,
                itemCount: _collections.length,
                separatorBuilder: (_, _) => const Divider(height: 1),
                itemBuilder: (context, index) {
                  final item = _collections[index];
                  final pending = _pendingIds.contains(item.collectionId);
                  return ListTile(
                    leading: Icon(b21IconForKey(item.iconKey)),
                    title: Text(item.name),
                    subtitle: item.description != null
                        ? Text(
                            item.description!,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          )
                        : null,
                    trailing: pending
                        ? const SizedBox.square(
                            dimension: 20,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : Icon(
                            item.containsPost == true
                                ? Icons.check_circle_rounded
                                : Icons.radio_button_unchecked_rounded,
                            color: item.containsPost == true
                                ? theme.colorScheme.primary
                                : theme.colorScheme.onSurfaceVariant,
                          ),
                    onTap: pending ? null : () => _toggle(item),
                  );
                },
              ),
            ),
        ],
      ),
    );
  }
}
