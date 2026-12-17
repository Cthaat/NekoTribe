import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/network/api_exception.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_overlays.dart';
import '../../../shared/widgets/status_views.dart';
import '../data/b21_bookmarks_revisions_api.dart';

Future<void> showB21PostRevisionsSheet({
  required BuildContext context,
  required int postId,
}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => _B21PostRevisionsSheetContent(postId: postId),
  );
}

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

  Future<void> _load({required bool reset}) async {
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
                  return Container(
                    decoration: BoxDecoration(
                      color: scheme.surfaceContainerLow,
                      borderRadius: BorderRadius.circular(AppRadius.inner),
                      border: Border.all(
                        color: scheme.outlineVariant.withValues(alpha: 0.65),
                      ),
                    ),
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
