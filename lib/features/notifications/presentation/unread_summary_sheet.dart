// 全局未读汇总底部面板组件，集中展示当前登录用户的六类未读与待处理计数。
// 依赖 `authSessionProvider` 与 `unreadSummaryProvider` 响应登录态及异步加载/错误状态，并在拉取失败时提供手动重试入口。

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/motion/animated_count.dart';
import '../../../shared/providers/providers.dart';
import '../data/unread_summary.dart';
import 'unread_summary_controller.dart';

/// 展示全站分类未读汇总的底部弹层内容组件。
class UnreadSummarySheet extends ConsumerWidget {
  /// 构造未读汇总面板。
  const UnreadSummarySheet({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    return SafeArea(
      child: ListView(
        shrinkWrap: true,
        padding: const EdgeInsets.all(16),
        children: [
          Text(
            l10n.t('unread.summary'),
            style: Theme.of(context).textTheme.titleLarge,
          ),
          // 未登录时直接提示登录，不订阅 `unreadSummaryProvider` 避免触发无效加载态。
          if (!ref.watch(authSessionProvider).isAuthenticated)
            Text(l10n.t('auth.sign_in_required'))
          else
            // 按未读汇总的异步状态分别渲染分类角标列表、加载进度条或失败重试入口。
            ...ref
                .watch(unreadSummaryProvider)
                .when(
                  data: (sample) => [
                    for (final category in UnreadCategory.values)
                      ListTile(
                        title: Text(l10n.t(category.label)),
                        trailing: Badge(
                          label: AnimatedCount(
                            count: sample.counts[category] ?? 0,
                          ),
                        ),
                      ),
                  ],
                  loading: () => [const LinearProgressIndicator()],
                  error: (_, _) => [
                    ListTile(
                      title: Text(l10n.t('unread.stale')),
                      trailing: TextButton(
                        onPressed: ref
                            .read(unreadSummaryProvider.notifier)
                            .refresh,
                        child: Text(l10n.t('common.retry')),
                      ),
                    ),
                  ],
                ),
        ],
      ),
    );
  }
}
