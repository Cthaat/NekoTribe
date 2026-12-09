import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_overlays.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../data/b22_chat_discovery_api.dart';

Future<void> showB22GlobalSearchSheet({
  required BuildContext context,
  void Function(B22GlobalSearchHit hit)? onSelectHit,
}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => B22GlobalSearchSheet(onSelectHit: onSelectHit),
  );
}

class B22GlobalSearchSheet extends ConsumerStatefulWidget {
  const B22GlobalSearchSheet({super.key, this.onSelectHit});

  final void Function(B22GlobalSearchHit hit)? onSelectHit;

  @override
  ConsumerState<B22GlobalSearchSheet> createState() =>
      _B22GlobalSearchSheetState();
}

class _B22GlobalSearchSheetState extends ConsumerState<B22GlobalSearchSheet> {
  final _queryController = TextEditingController();
  B22ChatSearchScope _scope = B22ChatSearchScope.all;
  List<B22GlobalSearchHit> _hits = const [];
  B22GlobalSearchCursor? _nextBefore;
  bool _hasNext = false;
  bool _loading = false;
  bool _loadingMore = false;
  bool _hasSearched = false;
  bool _unavailable = false;
  String? _errorText;
  int _requestId = 0;

  @override
  void dispose() {
    _queryController.dispose();
    super.dispose();
  }

  Future<void> _submit({bool loadMore = false}) async {
    final l10n = AppLocalizations.of(context);
    final trimmed = _queryController.text.trim();
    final bytes = utf8.encode(trimmed).length;
    if (trimmed.isEmpty) {
      setState(() => _errorText = l10n.t('b22.search.validation_empty'));
      return;
    }
    if (bytes > b22SearchQueryMaxBytes) {
      setState(() => _errorText = l10n.t('b22.search.validation_too_long'));
      return;
    }

    final req = ++_requestId;
    setState(() {
      _errorText = null;
      _unavailable = false;
      if (loadMore) {
        _loadingMore = true;
      } else {
        _loading = true;
      }
    });

    try {
      final result = await ref
          .read(b22ChatDiscoveryApiProvider)
          .searchGlobal(
            q: trimmed,
            scope: _scope,
            limit: b22DefaultLimit,
            cursor: loadMore ? _nextBefore : null,
          );
      if (!mounted || req != _requestId) return;
      setState(() {
        _hits = loadMore ? [..._hits, ...result.items] : result.items;
        _nextBefore = result.nextBefore;
        _hasNext = result.hasNext;
        _hasSearched = true;
      });
    } catch (e) {
      if (!mounted || req != _requestId) return;
      setState(() {
        if (B22ChatDiscoveryApi.isUnavailableError(e)) {
          _unavailable = true;
          _errorText = l10n.t('b22.common.unavailable');
        } else {
          _errorText = l10n.t('b22.search.load_failed');
        }
      });
    } finally {
      if (mounted && req == _requestId) {
        setState(() {
          _loading = false;
          _loadingMore = false;
        });
      }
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
                Icon(Icons.search_rounded, color: scheme.primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    l10n.t('b22.search.title'),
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
            Row(
              children: [
                Expanded(
                  child: TextField(
                    key: const Key('b22-global-search-input'),
                    controller: _queryController,
                    textInputAction: TextInputAction.search,
                    onSubmitted: (_) => unawaited(_submit()),
                    decoration: InputDecoration(
                      hintText: l10n.t('b22.search.placeholder'),
                      isDense: true,
                      border: const OutlineInputBorder(),
                    ),
                  ),
                ),
                const SizedBox(width: 8),
                FilledButton(
                  key: const Key('b22-global-search-submit'),
                  onPressed: _loading ? null : () => unawaited(_submit()),
                  child: Text(l10n.t('b22.search.submit')),
                ),
              ],
            ),
            const SizedBox(height: 8),
            SegmentedButton<B22ChatSearchScope>(
              segments: [
                ButtonSegment(
                  value: B22ChatSearchScope.all,
                  label: Text(l10n.t('b22.search.scope.all')),
                ),
                ButtonSegment(
                  value: B22ChatSearchScope.channel,
                  label: Text(l10n.t('b22.search.scope.channel')),
                ),
                ButtonSegment(
                  value: B22ChatSearchScope.direct,
                  label: Text(l10n.t('b22.search.scope.direct')),
                ),
              ],
              selected: {_scope},
              onSelectionChanged: (selected) {
                setState(() => _scope = selected.first);
              },
            ),
            const SizedBox(height: 12),
            Expanded(
              child: _errorText != null
                  ? Center(
                      child: Padding(
                        padding: const EdgeInsets.all(16),
                        child: Text(
                          _errorText!,
                          key: const Key('b22-global-search-error'),
                          textAlign: TextAlign.center,
                          style: theme.textTheme.bodyMedium?.copyWith(
                            color: _unavailable
                                ? scheme.onSurfaceVariant
                                : scheme.error,
                          ),
                        ),
                      ),
                    )
                  : _loading && _hits.isEmpty
                  ? const Center(child: CircularProgressIndicator())
                  : !_hasSearched
                  ? Center(
                      child: Text(
                        l10n.t('b22.search.initial_hint'),
                        style: theme.textTheme.bodyMedium?.copyWith(
                          color: scheme.onSurfaceVariant,
                        ),
                      ),
                    )
                  : _hits.isEmpty
                  ? Center(
                      child: Text(
                        l10n.t('b22.search.empty'),
                        style: theme.textTheme.bodyMedium?.copyWith(
                          color: scheme.onSurfaceVariant,
                        ),
                      ),
                    )
                  : ListView.separated(
                      itemCount: _hits.length + (_hasNext ? 1 : 0),
                      separatorBuilder: (_, _) => const SizedBox(height: 8),
                      itemBuilder: (context, index) {
                        if (index == _hits.length) {
                          return Center(
                            child: TextButton(
                              onPressed: _loadingMore
                                  ? null
                                  : () => unawaited(_submit(loadMore: true)),
                              child: Text(
                                _loadingMore
                                    ? l10n.t('common.loading')
                                    : l10n.t('b22.common.load_more'),
                              ),
                            ),
                          );
                        }
                        final hit = _hits[index];
                        final ts = DateTime.tryParse(hit.createdAt);
                        final formattedTs = ts == null
                            ? hit.createdAt
                            : DateFormat.Md().add_Hm().format(ts.toLocal());
                        final sourceLabel =
                            hit.kind == B22ChatSearchKind.channel
                            ? '${l10n.t('b22.search.scope.channel')} #${hit.channelId}'
                            : '${l10n.t('b22.search.scope.direct')} #${hit.conversationId}';
                        return SurfaceCard(
                          radius: AppRadius.card,
                          padding: EdgeInsets.zero,
                          child: ListTile(
                            leading: Icon(
                              hit.kind == B22ChatSearchKind.channel
                                  ? Icons.tag
                                  : Icons.chat_bubble_outline,
                              color: scheme.primary,
                            ),
                            title: Text(
                              hit.content ?? l10n.t('b22.search.non_text_hit'),
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                            ),
                            subtitle: Text('$sourceLabel · #${hit.senderId}'),
                            trailing: Text(
                              formattedTs,
                              style: theme.textTheme.bodySmall?.copyWith(
                                color: scheme.onSurfaceVariant,
                              ),
                            ),
                            onTap: widget.onSelectHit == null
                                ? null
                                : () {
                                    Navigator.of(context).pop();
                                    widget.onSelectHit!(hit);
                                  },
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
