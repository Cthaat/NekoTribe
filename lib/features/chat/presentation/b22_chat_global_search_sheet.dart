// B2.2 跨频道/私信全局消息搜索底部弹窗。
// 支持关键词输入、UTF-8 字节上限前置校验、搜索作用域（全部/频道/私信）切换与游标分页加载。
// 命中项点击后先关闭弹窗再通过 `onSelectHit` 通知外层聊天主页执行跳转。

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

/// 以 Liquid Glass 底部弹窗形式打开 B2.2 全局消息搜索表单。
Future<void> showB22GlobalSearchSheet({
  required BuildContext context,
  void Function(B22GlobalSearchHit hit)? onSelectHit,
}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => B22GlobalSearchSheet(onSelectHit: onSelectHit),
  );
}

/// 全局消息搜索弹窗主体组件，调用 `b22ChatDiscoveryApiProvider.searchGlobal` 检索消息。
class B22GlobalSearchSheet extends ConsumerStatefulWidget {
  const B22GlobalSearchSheet({super.key, this.onSelectHit});

  /// 用户点击某条搜索命中项后的回调（在弹窗 pop 之后触发）。
  final void Function(B22GlobalSearchHit hit)? onSelectHit;

  @override
  ConsumerState<B22GlobalSearchSheet> createState() =>
      _B22GlobalSearchSheetState();
}

class _B22GlobalSearchSheetState extends ConsumerState<B22GlobalSearchSheet> {
  final _queryController = TextEditingController();
  /// 当前选中的检索范围，默认同时检索频道与私信。
  B22ChatSearchScope _scope = B22ChatSearchScope.all;
  List<B22GlobalSearchHit> _hits = const [];
  B22GlobalSearchCursor? _nextBefore;
  bool _hasNext = false;
  bool _loading = false;
  bool _loadingMore = false;
  /// 是否至少成功完成过一次查询，用于区分初始引导态与空结果态。
  bool _hasSearched = false;
  bool _unavailable = false;
  String? _errorText;
  /// 递增请求序号，防止连续提交或翻页回包乱序覆盖当前结果。
  int _requestId = 0;

  @override
  void dispose() {
    _queryController.dispose();
    super.dispose();
  }

  /// 校验输入并提交全局搜索；`loadMore` 为 `true` 时沿 `_nextBefore` 追加结果。
  Future<void> _submit({bool loadMore = false}) async {
    final l10n = AppLocalizations.of(context);
    final trimmed = _queryController.text.trim();
    // 与后端接口保持一致，按 UTF-8 编码字节数而非字符数校验 400 字节上限。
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
      // 丢弃已卸载组件或已被更新查询取代的响应。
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
        // 服务端特性未开放时显示温和提示，其余异常按加载失败标红提示。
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
                        // 列表末尾按 hasNext 渲染加载更多按钮。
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
