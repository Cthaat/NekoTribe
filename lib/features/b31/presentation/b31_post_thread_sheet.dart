// B31 串推（Post Thread）的撰写器与阅读器底部弹窗。
// 撰写器支持维护 1..`b31MaxThreadPosts` 个动态输入槽位并设置可见性后原子发布；
// 阅读器按 `postId` 拉取所属完整串推，按段序号依次呈现并处理功能不可用降级。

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

/// 打开 B31 多段串推撰写底部弹窗。
Future<void> showB31PostThreadComposerSheet({required BuildContext context}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => const B31PostThreadComposerSheet(),
  );
}

/// 打开指定帖子所属串推的完整阅读底部弹窗。
Future<void> showB31PostThreadViewerSheet({
  required BuildContext context,
  required int postId,
}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => B31PostThreadViewerSheet(postId: postId),
  );
}

/// 多段串推撰写弹窗，管理动态文本控制器列表与可见性配置。
class B31PostThreadComposerSheet extends ConsumerStatefulWidget {
  const B31PostThreadComposerSheet({super.key});

  @override
  ConsumerState<B31PostThreadComposerSheet> createState() =>
      _B31PostThreadComposerSheetState();
}

class _B31PostThreadComposerSheetState
    extends ConsumerState<B31PostThreadComposerSheet> {
  // 始终至少保留 1 个段落输入控制器，避免提交空串推结构。
  final List<TextEditingController> _controllers = [TextEditingController()];
  String _visibility = 'public';
  bool _submitting = false;

  @override
  void dispose() {
    for (final c in _controllers) {
      c.dispose();
    }
    super.dispose();
  }

  /// 追加一个新的串推段落输入框，达到 `b31MaxThreadPosts` 上限时不再新增。
  void _addSlot() {
    if (_controllers.length >= b31MaxThreadPosts) return;
    setState(() => _controllers.add(TextEditingController()));
  }

  /// 删除指定索引的段落输入框并释放其 `TextEditingController`，至少保留一段。
  void _removeSlot(int index) {
    if (_controllers.length <= 1) return;
    final removed = _controllers.removeAt(index);
    removed.dispose();
    setState(() {});
  }

  /// 收集全部段落文本并调用串推发布接口；成功后关闭弹窗并给出轻提示。
  Future<void> _submit() async {
    if (_submitting) return;
    final l10n = AppLocalizations.of(context);
    setState(() => _submitting = true);
    try {
      await ref
          .read(b31ClientApiProvider)
          .createPostThread(
            items: _controllers.map((c) => c.text).toList(growable: false),
            visibility: _visibility,
          );
      if (!mounted) return;
      if (Navigator.of(context).canPop()) {
        Navigator.of(context).pop();
      }
      ScaffoldMessenger.of(context).showSnackBar(
        liquidGlassSnackBar(context, l10n.t('b31.thread.created')),
      );
    } catch (_) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        liquidGlassSnackBar(context, l10n.t('b31.thread.create_failed')),
      );
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final height = math.min(580.0, MediaQuery.sizeOf(context).height * 0.78);

    return SizedBox(
      height: height,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Icon(Icons.auto_awesome, color: scheme.primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    l10n.t('b31.thread.compose_title'),
                    style: theme.textTheme.titleMedium?.copyWith(
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
                TextButton.icon(
                  key: const Key('b31-thread-add-slot'),
                  onPressed: _controllers.length >= b31MaxThreadPosts
                      ? null
                      : _addSlot,
                  icon: const Icon(Icons.add),
                  label: Text('${_controllers.length}/$b31MaxThreadPosts'),
                ),
              ],
            ),
            const SizedBox(height: 8),
            SegmentedButton<String>(
              segments: [
                ButtonSegment(
                  value: 'public',
                  label: Text(l10n.t('b31.lists.public')),
                ),
                ButtonSegment(
                  value: 'followers',
                  label: Text(l10n.t('b31.thread.followers')),
                ),
                ButtonSegment(
                  value: 'private',
                  label: Text(l10n.t('b31.lists.private')),
                ),
              ],
              selected: {_visibility},
              onSelectionChanged: (sel) {
                setState(() => _visibility = sel.first);
              },
            ),
            const SizedBox(height: 12),
            Expanded(
              child: ListView.separated(
                itemCount: _controllers.length,
                separatorBuilder: (_, _) => const SizedBox(height: 8),
                itemBuilder: (context, index) => TextField(
                  key: Key('b31-thread-slot-$index'),
                  controller: _controllers[index],
                  minLines: 2,
                  maxLines: 4,
                  decoration: InputDecoration(
                    labelText: '#${index + 1}',
                    border: const OutlineInputBorder(),
                    suffixIcon: _controllers.length > 1
                        ? IconButton(
                            onPressed: () => _removeSlot(index),
                            icon: const Icon(Icons.delete_outline),
                          )
                        : null,
                  ),
                ),
              ),
            ),
            const SizedBox(height: 8),
            FilledButton(
              key: const Key('b31-thread-publish'),
              onPressed: _submitting ? null : _submit,
              child: Text(l10n.t('b31.thread.publish')),
            ),
          ],
        ),
      ),
    );
  }
}

/// 完整串推阅读弹窗，按 `postId` 加载并顺序展示该串推的全部帖子卡片。
class B31PostThreadViewerSheet extends ConsumerStatefulWidget {
  const B31PostThreadViewerSheet({super.key, required this.postId});

  /// 串推内任意一篇帖子的 ID，后端据此解析整条串推。
  final int postId;

  @override
  ConsumerState<B31PostThreadViewerSheet> createState() =>
      _B31PostThreadViewerSheetState();
}

class _B31PostThreadViewerSheetState
    extends ConsumerState<B31PostThreadViewerSheet> {
  B31PostThread? _thread;
  bool _loading = true;
  bool _unavailable = false;
  String? _errorText;
  // 递增请求序号，防止过期加载回写组件状态。
  int _reqId = 0;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  /// 拉取完整串推数据并区分服务不可用与普通加载异常。
  Future<void> _load() async {
    final req = ++_reqId;
    setState(() {
      _loading = true;
      _unavailable = false;
      _errorText = null;
    });
    try {
      final res = await ref
          .read(b31ClientApiProvider)
          .getPostThread(widget.postId);
      if (!mounted || req != _reqId) return;
      setState(() => _thread = res);
    } catch (e) {
      if (!mounted || req != _reqId) return;
      final l10n = AppLocalizations.of(context);
      setState(() {
        if (B31ClientApi.isUnavailableError(e)) {
          _unavailable = true;
          _errorText = l10n.t('b31.common.unavailable');
        } else {
          _errorText = l10n.t('b31.thread.load_failed');
        }
      });
    } finally {
      if (mounted && req == _reqId) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final height = math.min(540.0, MediaQuery.sizeOf(context).height * 0.74);

    return SizedBox(
      height: height,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Icon(Icons.view_agenda_outlined, color: scheme.primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    l10n.t('b31.thread.view_title'),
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
              child: _loading
                  ? const Center(child: CircularProgressIndicator())
                  : _errorText != null
                  ? Center(
                      child: Text(
                        _errorText!,
                        key: const Key('b31-thread-view-error'),
                        style: theme.textTheme.bodyMedium?.copyWith(
                          color: _unavailable
                              ? scheme.onSurfaceVariant
                              : scheme.error,
                        ),
                      ),
                    )
                  : ListView.separated(
                      itemCount: _thread?.posts.length ?? 0,
                      separatorBuilder: (_, _) => const SizedBox(height: 8),
                      itemBuilder: (context, index) {
                        final post = _thread!.posts[index];
                        return SurfaceCard(
                          radius: AppRadius.card,
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(
                                '#${post.threadPosition} / ${_thread!.posts.length}',
                                style: theme.textTheme.labelSmall?.copyWith(
                                  color: scheme.onSurfaceVariant,
                                ),
                              ),
                              const SizedBox(height: 4),
                              Text(post.content),
                            ],
                          ),
                        );
                      },
                    ),
            ),
          ],
        ),
      ),
    );
  }
}
