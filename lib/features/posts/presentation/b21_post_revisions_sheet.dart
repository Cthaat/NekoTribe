// B21 帖子编辑修订历史底部弹窗：以 Liquid Glass 浮层展示指定帖子的归档历史版本，
// 支持基于 `before_revision_no` 游标加载更早修订、按修订号去重合并，以及对 404/503 服务降级错误做友好文案映射。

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

/// 以液态玻璃底部弹窗形式打开 `postId` 的编辑修订历史列表。
Future<void> showB21PostRevisionsSheet({
  required BuildContext context,
  required int postId,
}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => _B21PostRevisionsSheetContent(postId: postId),
  );
}

/// 帖子修订历史弹窗内容组件，负责生命周期内拉取与分页管理。
class _B21PostRevisionsSheetContent extends ConsumerStatefulWidget {
  const _B21PostRevisionsSheetContent({required this.postId});

  final int postId;

  @override
  ConsumerState<_B21PostRevisionsSheetContent> createState() =>
      _B21PostRevisionsSheetContentState();
}

class _B21PostRevisionsSheetContentState
    extends ConsumerState<_B21PostRevisionsSheetContent> {
  List<V2PostRevision> _revisions = const [];
  bool _loading = true;
  bool _loadingMore = false;
  bool _hasNext = false;
  int? _nextBeforeRevisionNo;
  Object? _error;

  @override
  void initState() {
    super.initState();
    _load(reset: true);
  }

  /// 拉取修订历史：`reset == true` 时重置列表从最新归档拉起，`false` 时按 `_nextBeforeRevisionNo` 向更早版本翻页。
  Future<void> _load({required bool reset}) async {
    // 防止在无下一页、缺少游标或正在翻页时重复触发追加请求。
    if (!reset &&
        (_loadingMore || !_hasNext || _nextBeforeRevisionNo == null)) {
      return;
    }
    setState(() {
      if (reset) {
        _loading = true;
        _revisions = const [];
        _hasNext = false;
        _nextBeforeRevisionNo = null;
      } else {
        _loadingMore = true;
      }
      _error = null;
    });
    try {
      final page = await ref
          .read(b21BookmarksRevisionsApiProvider)
          .getPostRevisions(
            widget.postId,
            beforeRevisionNo: reset ? null : _nextBeforeRevisionNo,
          );
      if (!mounted) return;
      // 使用修订号集合去重，避免编辑并发写入导致相邻分页重叠同一修订版本。
      final seen = {for (final r in (reset ? const <V2PostRevision>[] : _revisions)) r.revisionNo};
      setState(() {
        _revisions = [
          if (!reset) ..._revisions,
          for (final item in page.items)
            if (seen.add(item.revisionNo)) item,
        ];
        _hasNext = page.hasNext;
        _nextBeforeRevisionNo = page.nextBeforeRevisionNo;
        _loading = false;
        _loadingMore = false;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _error = error;
        _loading = false;
        _loadingMore = false;
      });
    }
  }

  /// 将后端异常映射为修订历史专属提示（404 帖子不存在、503/50301 功能降级关闭，其余走通用错误描述）。
  String _describeError(AppLocalizations l10n, Object error) {
    if (error is ApiException) {
      if (error.isNotFound) return l10n.t('b21.revisions.not_found');
      if (error.statusCode == 503 || error.code == 50301) {
        return l10n.t('b21.revisions.unavailable');
      }
    }
    return ErrorView.describe(context, error);
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;

    return Padding(
      padding: const EdgeInsets.fromLTRB(20, 4, 20, 24),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            l10n.t('b21.revisions.title'),
            style: theme.textTheme.titleMedium?.copyWith(
              fontWeight: FontWeight.w600,
            ),
          ),
          const SizedBox(height: 4),
          Text(
            l10n.t('b21.revisions.description'),
            style: theme.textTheme.bodySmall?.copyWith(
              color: scheme.onSurfaceVariant,
            ),
          ),
          const SizedBox(height: 12),
          if (_loading)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 28),
              child: Center(child: CircularProgressIndicator()),
            )
          else if (_error != null && _revisions.isEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 16),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(_describeError(l10n, _error!)),
                  const SizedBox(height: 8),
                  OutlinedButton(
                    onPressed: () => _load(reset: true),
                    child: Text(l10n.t('common.retry')),
                  ),
                ],
              ),
            )
          else if (_revisions.isEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 20),
              child: Text(l10n.t('b21.revisions.empty')),
            )
          else
            Flexible(
              child: ListView.separated(
                shrinkWrap: true,
                itemCount: _revisions.length + (_hasNext ? 1 : 0),
                separatorBuilder: (_, _) => const SizedBox(height: 10),
                itemBuilder: (context, index) {
                  if (index >= _revisions.length) {
                    return Center(
                      child: Padding(
                        padding: const EdgeInsets.only(top: 6),
                        child: _loadingMore
                            ? const CircularProgressIndicator()
                            : OutlinedButton(
                                key: const Key('b21-revisions-load-older'),
                                onPressed: () => _load(reset: false),
                                child: Text(l10n.t('b21.revisions.load_older')),
                              ),
                      ),
                    );
                  }
                  final rev = _revisions[index];
                  return LiquidGlassSurface(
                    preset: LiquidGlassPreset.floatingIsland,
                    borderRadius: BorderRadius.circular(AppRadius.inner),
                    child: Padding(
                      padding: const EdgeInsets.all(12),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Row(
                            mainAxisAlignment: MainAxisAlignment.spaceBetween,
                            children: [
                              Text(
                                '#${rev.revisionNo}',
                                style: theme.textTheme.labelMedium?.copyWith(
                                  color: scheme.primary,
                                  fontWeight: FontWeight.w700,
                                ),
                              ),
                              Text(
                                rev.archivedAt,
                                style: theme.textTheme.labelSmall?.copyWith(
                                  color: scheme.onSurfaceVariant,
                                ),
                              ),
                            ],
                          ),
                          const SizedBox(height: 6),
                          if (rev.content != null)
                            SelectableText(rev.content!)
                          else
                            Text(
                              l10n.t('b21.revisions.no_text'),
                              style: theme.textTheme.bodySmall?.copyWith(
                                fontStyle: FontStyle.italic,
                                color: scheme.onSurfaceVariant,
                              ),
                            ),
                          if (rev.markdown != null) ...[
                            const SizedBox(height: 8),
                            Container(
                              width: double.infinity,
                              padding: const EdgeInsets.all(8),
                              decoration: BoxDecoration(
                                color: scheme.surfaceContainerHighest.withValues(
                                  alpha: 0.45,
                                ),
                                borderRadius: BorderRadius.circular(8),
                              ),
                              child: SelectableText(
                                rev.markdown!,
                                style: theme.textTheme.bodySmall?.copyWith(
                                  fontFamily: 'monospace',
                                ),
                              ),
                            ),
                          ],
                        ],
                      ),
                    ),
                  );
                },
              ),
            ),
        ],
      ),
    );
  }
}
