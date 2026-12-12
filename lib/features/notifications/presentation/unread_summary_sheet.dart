import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/motion/animated_count.dart';
import '../../../shared/providers/providers.dart';
import '../data/unread_summary.dart';
import 'unread_summary_controller.dart';

class UnreadSummarySheet extends ConsumerWidget {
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
          if (!ref.watch(authSessionProvider).isAuthenticated)
            Text(l10n.t('auth.sign_in_required'))
          else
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
