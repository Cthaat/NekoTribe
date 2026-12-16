// B31 自定义用户列表管理底部弹窗。
// 负责加载用户的自定义列表及配额计数、创建与删除列表、选中列表后拉取成员时间线，
// 以及按用户 ID 添加成员并同步刷新对应列表的成员计数与时间线内容。

import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_overlays.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../data/b31_client_api.dart';

/// 打开 B31 自定义用户列表管理底部弹窗。
Future<void> showB31ListsSheet({required BuildContext context}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => const B31ListsSheet(),
  );
}

/// 自定义用户列表与成员时间线展示弹窗组件。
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
  // 递增请求序号，防止重复拉取列表时旧响应覆盖新数据。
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

  /// 拉取当前用户的全部自定义列表，并区分功能不可用与加载失败状态。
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

  /// 创建自定义列表，成功后清空表单并将新列表追加至本地列表集合。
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

  /// 选中目标列表并拉取其成员时间线；查询失败时回退为空时间线。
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

  /// 解析输入的用户 ID 并加入当前选中列表，随后立即重拉该列表时间线以保持视图同步。
  Future<void> _addMember() async {
    final target = _selected;
    final userId = int.tryParse(_memberIdController.text.trim());
    if (target == null || userId == null || userId <= 0 || _busy) return;
    setState(() => _busy = true);
    try {
      final updated = await ref
          .read(b31ClientApiProvider)
          .addUserListMember(listId: target.id, userId: userId);
      final posts = await ref
          .read(b31ClientApiProvider)
          .getUserListTimeline(updated.id);
      if (!mounted) return;
      _memberIdController.clear();
      // 同步更新当前选中项、列表清单中的成员数以及成员时间线帖子。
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

  /// 删除指定列表；若删除的正好是当前选中列表则一并清空选中态与时间线。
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
                            SegmentedButton<String>(
                              segments: [
                                ButtonSegment(
                                  value: 'private',
                                  label: Text(l10n.t('b31.lists.private')),
                                ),
                                ButtonSegment(
                                  value: 'public',
                                  label: Text(l10n.t('b31.lists.public')),
                                ),
                              ],
                              selected: {_visibility},
                              onSelectionChanged: (sel) {
                                setState(() => _visibility = sel.first);
                              },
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
                            child: SurfaceCard(
                              radius: AppRadius.card,
                              padding: EdgeInsets.zero,
                              child: ListTile(
                                title: Text(item.name),
                                subtitle: Text(
                                  '${item.visibility} · ${item.memberCount}',
                                ),
                                selected: _selected?.id == item.id,
                                trailing: IconButton(
                                  onPressed: () =>
                                      unawaited(_deleteList(item.id)),
                                  icon: const Icon(Icons.delete_outline),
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
                            ],
                          ),
                          const SizedBox(height: 10),
                          for (final post in _timeline)
                            Padding(
                              padding: const EdgeInsets.only(bottom: 8),
                              child: SurfaceCard(
                                radius: AppRadius.card,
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
