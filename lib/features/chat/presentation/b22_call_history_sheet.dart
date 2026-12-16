// B2.2 个人通话历史底部弹窗（Liquid Glass Bottom Sheet）。
// 按游标分页拉取当前用户的语音/视频通话记录，展示方向、媒体模式、通话结果与本地时间，点击可跳转对应私信会话。
// 通过递增请求序号防御并发刷新与翻页竞态，并对服务端 B2.2 不可用错误做独立降级提示。

import 'dart:async';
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

/// 以 Liquid Glass 底部弹窗形式展示当前用户的 B2.2 通话历史列表。
/// 若传入 `onSelectConversation`，用户点击记录后将关闭弹窗并回调目标 `conversationId`。
Future<void> showB22CallHistorySheet({
  required BuildContext context,
  ValueChanged<int>? onSelectConversation,
}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => B22CallHistorySheet(
      onSelectConversation: onSelectConversation,
    ),
  );
}

/// 个人通话历史弹窗主体组件，依赖 `b22ChatDiscoveryApiProvider` 拉取历史数据。
class B22CallHistorySheet extends ConsumerStatefulWidget {
  const B22CallHistorySheet({super.key, this.onSelectConversation});

  /// 选中某条通话记录时的私信会话跳转回调，为空时条目不可点击。
  final ValueChanged<int>? onSelectConversation;

  @override
  ConsumerState<B22CallHistorySheet> createState() =>
      _B22CallHistorySheetState();
}

class _B22CallHistorySheetState extends ConsumerState<B22CallHistorySheet> {
  /// 当前已加载的通话历史记录列表。
  List<B22OwnCallHistoryEntry> _entries = const [];
  /// 下一页游标，由服务端 `meta.next_before` 返回。
  B22OwnCallHistoryCursor? _nextBefore;
  bool _hasNext = false;
  bool _loading = true;
  bool _loadingMore = false;
  /// 服务端功能关闭/不可用标识，用于区分柔和提示色与错误红。
  bool _unavailable = false;
  String? _errorText;
  /// 递增请求序号，用于忽略已过期的并发响应。
  int _requestId = 0;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  /// 加载通话历史：首次加载清空游标覆盖列表，分页加载沿 `_nextBefore` 追加。
  Future<void> _load({bool loadMore = false}) async {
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
          .listOwnCallHistory(cursor: loadMore ? _nextBefore : null);
      // 弹窗已销毁或有更新请求发出时丢弃本次结果。
      if (!mounted || req != _requestId) return;
      setState(() {
        _entries = loadMore ? [..._entries, ...result.items] : result.items;
        _nextBefore = result.nextBefore;
        _hasNext = result.hasNext;
      });
    } catch (e) {
      if (!mounted || req != _requestId) return;
      final l10n = AppLocalizations.of(context);
      setState(() {
        // 区分功能未开启（404/503）与普通网络/解析失败。
        if (B22ChatDiscoveryApi.isUnavailableError(e)) {
          _unavailable = true;
          _errorText = l10n.t('b22.common.unavailable');
        } else {
          _errorText = l10n.t('b22.call_history.load_failed');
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

  /// 按通话结果、视频模式与呼入/呼出方向映射条目左侧图标。
  IconData _iconFor(B22OwnCallHistoryEntry entry) {
    // 未接或拒接优先突出未接来电图标。
    if (entry.outcome == B22CallOutcome.missed ||
        entry.outcome == B22CallOutcome.declined) {
      return Icons.phone_missed_rounded;
    }
    if (entry.mode == B22CallMode.video) return Icons.videocam_outlined;
    return entry.direction == B22CallDirection.incoming
        ? Icons.call_received_rounded
        : Icons.call_made_rounded;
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
                Icon(Icons.history_rounded, color: scheme.primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    l10n.t('b22.call_history.title'),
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
              child: _loading && _entries.isEmpty
                  ? const Center(child: CircularProgressIndicator())
                  : _errorText != null
                  ? Center(
                      child: Padding(
                        padding: const EdgeInsets.all(16),
                        child: Text(
                          _errorText!,
                          key: const Key('b22-call-history-error'),
                          textAlign: TextAlign.center,
                          style: theme.textTheme.bodyMedium?.copyWith(
                            color: _unavailable
                                ? scheme.onSurfaceVariant
                                : scheme.error,
                          ),
                        ),
                      ),
                    )
                  : _entries.isEmpty
                  ? Center(
                      child: Text(
                        l10n.t('b22.call_history.empty'),
                        style: theme.textTheme.bodyMedium?.copyWith(
                          color: scheme.onSurfaceVariant,
                        ),
                      ),
                    )
                  : ListView.separated(
                      itemCount: _entries.length + (_hasNext ? 1 : 0),
                      separatorBuilder: (_, _) => const SizedBox(height: 8),
                      itemBuilder: (context, index) {
                        // 列表末尾附加游标翻页触发按钮。
                        if (index == _entries.length) {
                          return Center(
                            child: TextButton(
                              onPressed: _loadingMore
                                  ? null
                                  : () => unawaited(_load(loadMore: true)),
                              child: Text(
                                _loadingMore
                                    ? l10n.t('common.loading')
                                    : l10n.t('b22.common.load_more'),
                              ),
                            ),
                          );
                        }
                        final entry = _entries[index];
                        final invited = DateTime.tryParse(entry.invitedAt);
                        final timeText = invited == null
                            ? entry.invitedAt
                            : DateFormat.Md().add_Hm().format(invited.toLocal());
                        final subtitle = [
                          l10n.t('b22.call_history.direction.${entry.direction.wire}'),
                          l10n.t('b22.call_history.mode.${entry.mode.wire}'),
                          l10n.t('b22.call_history.outcome.${entry.outcome.wire}'),
                        ].join(' · ');
                        return SurfaceCard(
                          radius: AppRadius.card,
                          padding: EdgeInsets.zero,
                          child: ListTile(
                            leading: Icon(
                              _iconFor(entry),
                              color:
                                  entry.outcome == B22CallOutcome.missed ||
                                      entry.outcome == B22CallOutcome.declined
                                  ? scheme.error
                                  : scheme.primary,
                            ),
                            title: Text('#${entry.peerId}'),
                            subtitle: Text(subtitle),
                            trailing: Text(
                              timeText,
                              style: theme.textTheme.bodySmall?.copyWith(
                                color: scheme.onSurfaceVariant,
                              ),
                            ),
                            onTap: widget.onSelectConversation == null
                                ? null
                                : () {
                                    Navigator.of(context).pop();
                                    widget.onSelectConversation!(
                                      entry.conversationId,
                                    );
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
