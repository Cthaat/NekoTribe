// B21 收藏夹筛选栏与帖子收藏夹归类弹窗模块。
// 提供收藏页顶部的横向收藏夹筛选/管理栏（全部、未分组、自定义收藏夹及增删改），
// 以及帖子详情页使用的底部收藏夹选择器；数据层对接 `b21BookmarksRevisionsApiProvider`，
// 通过递增请求序号与按收藏夹 ID 粒度的并发锁防止过期响应覆盖和重复提交。

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/network/api_exception.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_overlays.dart';
import '../../../shared/widgets/glass/liquid_glass_surface.dart';
import '../../../shared/widgets/glass/liquid_glass_tokens.dart';
import '../../../shared/widgets/status_views.dart';
import '../data/b21_bookmarks_revisions_api.dart';

/// 将后端返回的收藏夹图标键映射为 Material `IconData`，未知键回退到默认书签图标。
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

/// 将收藏夹输入校验错误枚举转换为对应的本地化提示文案。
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

/// 收藏列表页顶部的收藏夹筛选与管理栏。
///
/// 展示全部、未分组及用户自定义的收藏夹筛选芯片，支持新建、编辑、删除收藏夹，
/// 并在筛选条件或收藏夹列表变化时通过 `onFilterChanged` / `onCollectionsChanged` 通知父组件。
class B21BookmarkCollectionsBar extends ConsumerStatefulWidget {
  const B21BookmarkCollectionsBar({
    super.key,
    required this.selectedFilter,
    required this.onFilterChanged,
    this.onCollectionsChanged,
  });

  /// 当前激活的收藏筛选条件（全部、未分组或指定收藏夹）。
  final B21BookmarkFilter selectedFilter;

  /// 用户切换筛选条件或选中收藏夹失效自动回退时触发的回调。
  final ValueChanged<B21BookmarkFilter> onFilterChanged;

  /// 收藏夹增删改完成后触发的可选回调，便于父页面同步刷新列表。
  final VoidCallback? onCollectionsChanged;

  @override
  ConsumerState<B21BookmarkCollectionsBar> createState() =>
      _B21BookmarkCollectionsBarState();
}

class _B21BookmarkCollectionsBarState
    extends ConsumerState<B21BookmarkCollectionsBar> {
  /// 已加载的用户收藏夹列表。
  List<V2BookmarkCollection> _collections = const [];

  /// 是否正在请求收藏夹列表。
  bool _loading = true;

  /// 最近一次加载失败的异常对象，用于在栏内展示错误与重试入口。
  Object? _error;

  /// 请求代次计数器，用于识别并丢弃晚到的过期响应。
  int _request = 0;

  @override
  void initState() {
    super.initState();
    _load();
  }

  /// 从服务端刷新收藏夹列表，并在当前选中收藏夹已不存在时自动回退到“全部”。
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
      // 丢弃已卸载或已被更新请求取代的响应。
      if (!mounted || request != _request) return;
      setState(() {
        _collections = list;
        _loading = false;
      });
      // 若当前选中的收藏夹已被删除或不可见，回退至全量收藏视图防止空筛选态卡死。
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

  /// 打开新建或编辑收藏夹弹窗；新建成功后自动选中该收藏夹并刷新列表。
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

  /// 二次确认后删除目标收藏夹；若删除的是当前选中项则重置筛选条件为全部。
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
      // 若刚删除的正是当前选中的收藏夹，先切回全部视图再刷新列表。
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
    // 查找当前选中 ID 对应的收藏夹实体，用于在底部展示描述与编辑/删除按钮。
    final selectedCollection = selectedId == null
        ? null
        : _collections.cast<V2BookmarkCollection?>().firstWhere(
            (item) => item?.collectionId == selectedId,
            orElse: () => null,
          );

    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 10, 16, 6),
      child: LiquidGlassSurface(
        preset: LiquidGlassPreset.floatingIsland,
        borderRadius: BorderRadius.circular(AppRadius.card),
        child: Padding(
          padding: const EdgeInsets.all(12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              // 顶部标题栏：展示名称、刷新按钮与新建按钮（达到收藏夹上限时禁用新建）。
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
              // 加载异常提示条：对 503/50301 功能降级错误给出专用提示，并附带重试按钮。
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
              // 横向筛选芯片栏：固定提供“全部”“未分组”，后接各自定义收藏夹及其条目数。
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
                        label: Text('${item.name} (${item.itemCount})'),
                        selected: selectedId == item.collectionId,
                        onSelected: (_) => widget.onFilterChanged(
                          B21BookmarkFilter.collection(item.collectionId),
                        ),
                      ),
                    ],
                  ],
                ),
              ),
              // 选中具体收藏夹时展示其描述文本与编辑/删除快捷入口。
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

/// 收藏夹新建与编辑弹窗组件。
///
/// 当 `editing` 为空时执行创建流程，非空时回填原值并执行更新流程。
class _CollectionEditorDialog extends ConsumerStatefulWidget {
  const _CollectionEditorDialog({this.editing});

  /// 待编辑的收藏夹；为空表示新建收藏夹。
  final V2BookmarkCollection? editing;

  @override
  ConsumerState<_CollectionEditorDialog> createState() =>
      _CollectionEditorDialogState();
}

class _CollectionEditorDialogState
    extends ConsumerState<_CollectionEditorDialog> {
  /// 收藏夹名称输入控制器。
  late final TextEditingController _name = TextEditingController(
    text: widget.editing?.name ?? '',
  );

  /// 收藏夹描述输入控制器。
  late final TextEditingController _description = TextEditingController(
    text: widget.editing?.description ?? '',
  );

  /// 当前选中的图标标识键。
  late String _iconKey = widget.editing?.iconKey ?? 'bookmark';

  /// 是否正在提交保存请求，用于防重入并锁定操作按钮。
  bool _saving = false;

  /// 客户端校验失败或服务端返回的错误提示文案。
  String? _errorText;

  @override
  void dispose() {
    _name.dispose();
    _description.dispose();
    super.dispose();
  }

  /// 校验输入并调用创建/更新收藏夹接口，成功后关闭弹窗并返回最新实体。
  Future<void> _submit() async {
    if (_saving) return;
    final l10n = AppLocalizations.of(context);
    final editing = widget.editing;
    // 先执行本地字段长度与非法控制字符校验，避免无效请求。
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
        // 409/40901 代表收藏夹名称冲突，给出明确的重名提示。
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

/// 打开底部收藏夹选择器，允许用户将 `postId` 对应帖子加入或移出多个收藏夹。
///
/// 若后端返回了更新后的帖子整体收藏状态，通过 `onBookmarkStateChanged` 回传给调用页。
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

/// 底部收藏夹选择弹窗内部内容组件。
class _B21CollectionPickerContent extends ConsumerStatefulWidget {
  const _B21CollectionPickerContent({
    required this.postId,
    this.onBookmarkStateChanged,
  });

  /// 当前要归类的帖子 ID。
  final int postId;

  /// 归类操作引起帖子整体收藏状态变动时的回调。
  final ValueChanged<bool?>? onBookmarkStateChanged;

  @override
  ConsumerState<_B21CollectionPickerContent> createState() =>
      _B21CollectionPickerContentState();
}

class _B21CollectionPickerContentState
    extends ConsumerState<_B21CollectionPickerContent> {
  /// 包含当前帖子归属标记（`containsPost`）的收藏夹列表。
  List<V2BookmarkCollection> _collections = const [];

  /// 正在提交加入/移出请求的收藏夹 ID 集合，用于行级防连点锁定。
  final Set<int> _pendingIds = {};

  /// 列表初始/重载加载状态。
  bool _loading = true;

  /// 列表加载失败时的异常对象。
  Object? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  /// 加载全部收藏夹并附带 `widget.postId` 在各收藏夹中的包含状态。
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

  /// 切换当前帖子在指定收藏夹中的加入/移出状态，并同步修正本地条目计数。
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
                // 仅当服务端最终归属状态与操作前不同时才增减计数，防止幂等重复操作导致计数偏移。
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

  /// 在选择器内快捷新建收藏夹，并在创建成功后立即将当前帖子归入其中。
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
          // 依据加载状态依次展示骨架等待、错误重试、空收藏夹提示或可勾选列表。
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
