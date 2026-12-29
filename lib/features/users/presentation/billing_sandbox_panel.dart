import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import 'billing_sandbox.dart';

export 'billing_sandbox.dart' show billingSandboxEnabled;

final _sandboxProvider = ChangeNotifierProvider.autoDispose(
  (ref) => BillingSandboxController(ref.watch(apiClientProvider)),
);

const _labels = <String, (String, String)>{
  'title': ('订阅沙箱', 'Subscription sandbox'),
  'notice': (
    '仅用于模拟，不会扣款，也不会改变实际用量。',
    'Simulation only. No charges or changes to live usage.',
  ),
  'comparison': ('每 {seconds} 秒的请求上限', 'Request limits per {seconds} seconds'),
  'cycle': ('周期为 {days} 天', '{days}-day cycle'),
  'invoices': ('模拟发票', 'Simulated invoices'),
  'empty': ('暂无发票', 'No invoices'),
  'cancel': ('取消自动续费', 'Cancel auto-renewal'),
  'refresh': ('刷新订阅状态', 'Refresh subscription'),
  'none': ('未订阅', 'No subscription'),
  'active': ('生效中', 'Active'),
  'pending_payment': ('等待模拟支付', 'Pending simulated payment'),
  'past_due': ('已逾期', 'Past due'),
  'cancel_at_period_end': ('已关闭续费，到期结束', 'Auto-renewal off until expiry'),
  'canceled': ('已取消', 'Canceled'),
  'expired': ('已到期', 'Expired'),
};

class BillingSandboxPanel extends ConsumerWidget {
  const BillingSandboxPanel({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    if (!billingSandboxEnabled ||
        !ref.watch(authSessionProvider).isAuthenticated) {
      return const SizedBox.shrink();
    }
    final controller = ref.watch(_sandboxProvider);
    final data = controller.value;
    if (data == null) return const SizedBox.shrink();
    final l10n = AppLocalizations.of(context);
    String label(String name) {
      final key = 'billing.sandbox.$name';
      final translated = l10n.t(key);
      if (translated != key) return translated;
      final fallback = _labels[name]!;
      return l10n.locale.languageCode == 'zh' ? fallback.$1 : fallback.$2;
    }

    String date(DateTime time) =>
        time.toIso8601String().substring(0, 16).replaceFirst('T', ' ');
    final text = Theme.of(context).textTheme;
    return Padding(
      padding: const EdgeInsets.only(top: 24),
      child: Card.outlined(
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Semantics(
                      header: true,
                      child: Text(label('title'), style: text.titleMedium),
                    ),
                  ),
                  IconButton(
                    tooltip: label('refresh'),
                    onPressed: controller.busy ? null : controller.refresh,
                    icon: const Icon(Icons.refresh),
                  ),
                ],
              ),
              Text(label('notice')),
              const Divider(height: 24),
              Text(
                label(
                  'comparison',
                ).replaceAll('{seconds}', '${data.windowSeconds}'),
              ),
              Wrap(
                spacing: 24,
                children: [
                  Text('Free · ${data.free}', style: text.titleSmall),
                  Text('Pro · ${data.pro}', style: text.titleSmall),
                ],
              ),
              const SizedBox(height: 12),
              Text(
                '${data.plan} · ${label(data.status)}',
                style: text.titleMedium,
              ),
              Text(label('cycle').replaceAll('{days}', '${data.periodDays}')),
              if (data.start != null && data.end != null)
                Text('${date(data.start!)} – ${date(data.end!)} UTC'),
              if (data.canCancel)
                Align(
                  alignment: AlignmentDirectional.centerStart,
                  child: OutlinedButton(
                    onPressed: controller.busy
                        ? null
                        : () => controller.cancelRenewal(data),
                    child: Text(label('cancel')),
                  ),
                ),
              const Divider(height: 24),
              Text(label('invoices'), style: text.titleSmall),
              if (data.invoices.isEmpty) Text(label('empty')),
              for (final row in data.invoices)
                Text('${row.maskedReference} · ${date(row.issuedAt)} UTC · 0'),
            ],
          ),
        ),
      ),
    );
  }
}
