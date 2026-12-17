import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/motion/spring_pro_widgets.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../media/presentation/save_attachment_native.dart'
    if (dart.library.js_interop) '../../media/presentation/save_attachment_web.dart';
import '../domain/account_usage.dart';

final proAccountUsageProvider = FutureProvider.autoDispose<AccountUsage?>((ref) {
  final session = ref.watch(authSessionProvider);
  final repository = ref.watch(usersRepositoryProvider);
  return session.isAuthenticated ? repository.accountUsage() : null;
});

/// Vercel-style 1px hairline live usage & export ledger with NumberFlow drums
/// and zero-CLS SVG-checkmark stateful buttons.
class ProLiveUsageLedger extends ConsumerStatefulWidget {
  const ProLiveUsageLedger({
    super.key,
    this.title,
    this.heroHeading = false,
  });

  final String? title;
  final bool heroHeading;

  @override
  ConsumerState<ProLiveUsageLedger> createState() => _ProLiveUsageLedgerState();
}

class _ProLiveUsageLedgerState extends ConsumerState<ProLiveUsageLedger> {
  CancelToken? _download;
  late final VoidCallback _stopSessionListener;
  SpringButtonPhase _refreshPhase = SpringButtonPhase.idle;
  SpringButtonPhase _jsonPhase = SpringButtonPhase.idle;
  SpringButtonPhase _mdPhase = SpringButtonPhase.idle;
  Timer? _refreshTimer;
  Timer? _jsonTimer;
  Timer? _mdTimer;

  @override
  void initState() {
    super.initState();
    _stopSessionListener = ref.read(tokenStoreProvider).listenSessionChanges(
      () {
        _download?.cancel();
        ref.invalidate(proAccountUsageProvider);
      },
    );
  }

  @override
  void dispose() {
    _stopSessionListener();
    _download?.cancel();
    _refreshTimer?.cancel();
    _jsonTimer?.cancel();
    _mdTimer?.cancel();
    super.dispose();
  }

  Future<void> _refresh() async {
    if (_refreshPhase == SpringButtonPhase.loading) return;
    _refreshTimer?.cancel();
    setState(() => _refreshPhase = SpringButtonPhase.loading);
    try {
      ref.invalidate(proAccountUsageProvider);
      await ref.read(proAccountUsageProvider.future);
      if (!mounted) return;
      setState(() => _refreshPhase = SpringButtonPhase.done);
      _refreshTimer = Timer(const Duration(milliseconds: 1400), () {
        if (mounted) setState(() => _refreshPhase = SpringButtonPhase.idle);
      });
    } catch (_) {
      if (mounted) setState(() => _refreshPhase = SpringButtonPhase.idle);
    }
  }

  Future<void> _export(AccountExportFormat format) async {
    if (_download != null) return;
    final repository = ref.read(usersRepositoryProvider);
    final tokens = ref.read(tokenStoreProvider);
    if (tokens.isSessionChanging) return;
    final cancel = CancelToken();
    setState(() {
      _download = cancel;
      if (format == AccountExportFormat.json) {
        _jsonPhase = SpringButtonPhase.loading;
      } else {
        _mdPhase = SpringButtonPhase.loading;
      }
    });
    bool isCurrent() =>
        mounted &&
        !cancel.isCancelled &&
        identical(ref.read(usersRepositoryProvider), repository);
    try {
      await saveAttachment(
        'nekotribe-account.${format.extension}',
        readBytes: () => repository.exportAccount(format, cancelToken: cancel),
        readParts: () async* {
          yield await repository.exportAccount(format, cancelToken: cancel);
        },
        isCurrent: isCurrent,
      );
      if (!isCurrent()) return;
      setState(() {
        if (format == AccountExportFormat.json) {
          _jsonPhase = SpringButtonPhase.done;
          _jsonTimer?.cancel();
          _jsonTimer = Timer(const Duration(milliseconds: 1500), () {
            if (mounted) setState(() => _jsonPhase = SpringButtonPhase.idle);
          });
        } else {
          _mdPhase = SpringButtonPhase.done;
          _mdTimer?.cancel();
          _mdTimer = Timer(const Duration(milliseconds: 1500), () {
            if (mounted) setState(() => _mdPhase = SpringButtonPhase.idle);
          });
        }
      });
    } catch (_) {
      if (isCurrent()) {
        final l10n = AppLocalizations.of(context);
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(l10n.t('account.resources.export_failed'))),
        );
        setState(() {
          if (format == AccountExportFormat.json) {
            _jsonPhase = SpringButtonPhase.idle;
          } else {
            _mdPhase = SpringButtonPhase.idle;
          }
        });
      }
    } finally {
      if (mounted) setState(() => _download = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final scheme = Theme.of(context).colorScheme;
    final authenticated = ref.watch(authSessionProvider).isAuthenticated;
    final usageAsync = ref.watch(proAccountUsageProvider);
    final borderColor = scheme.outlineVariant;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Wrap(
          alignment: WrapAlignment.spaceBetween,
          crossAxisAlignment: WrapCrossAlignment.end,
          spacing: 12,
          runSpacing: 12,
          children: [
            ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 640),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    widget.title ?? l10n.t('pro_pricing.usage.title'),
                    style: AppEditorialType.style(
                      fontSize: widget.heroHeading ? 30 : 22,
                      color: scheme.onSurface,
                    ),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    l10n.t('pro_pricing.usage.subtitle'),
                    style: TextStyle(
                      fontSize: 13.5,
                      height: 1.5,
                      color: scheme.onSurfaceVariant,
                    ),
                  ),
                ],
              ),
            ),
            if (authenticated)
              SpringStatefulButton(
                phase: _refreshPhase,
                idleLabel: l10n.t('pro_pricing.usage.refresh'),
                loadingLabel: l10n.t('pro_pricing.usage.refreshing'),
                doneLabel: l10n.t('pro_pricing.usage.refreshed'),
                idleIcon: Icons.refresh_rounded,
                onPressed: _refresh,
              ),
          ],
        ),
        const SizedBox(height: 16),
        Container(
          decoration: BoxDecoration(
            color: scheme.surface,
            borderRadius: BorderRadius.circular(10),
            border: Border.all(color: borderColor),
          ),
          clipBehavior: Clip.antiAlias,
          child: !authenticated
              ? Padding(
                  padding: const EdgeInsets.all(20),
                  child: Text(
                    l10n.t('pro_pricing.usage.login_hint'),
                    style: TextStyle(
                      fontSize: 13.5,
                      color: scheme.onSurfaceVariant,
                    ),
                  ),
                )
              : usageAsync.when(
                  loading: () => Padding(
                    padding: const EdgeInsets.all(20),
                    child: Row(
                      children: [
                        SizedBox(
                          width: 16,
                          height: 16,
                          child: CircularProgressIndicator(
                            strokeWidth: 1.8,
                            color: scheme.onSurfaceVariant,
                          ),
                        ),
                        const SizedBox(width: 10),
                        Text(
                          l10n.t('common.loading'),
                          style: TextStyle(
                            fontSize: 13.5,
                            color: scheme.onSurfaceVariant,
                          ),
                        ),
                      ],
                    ),
                  ),
                  error: (_, _) => Padding(
                    padding: const EdgeInsets.all(20),
                    child: Wrap(
                      alignment: WrapAlignment.spaceBetween,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      spacing: 12,
                      runSpacing: 10,
                      children: [
                        Text(
                          l10n.t('account.resources.load_failed'),
                          style: TextStyle(
                            fontSize: 13.5,
                            color: scheme.error,
                          ),
                        ),
                        OutlinedButton(
                          onPressed: _refresh,
                          child: Text(l10n.t('common.retry')),
                        ),
                      ],
                    ),
                  ),
                  data: (usage) {
                    final used = usage?.usedUnits;
                    final limit = usage?.limitUnits;
                    final window = usage?.windowSeconds ?? 60;
                    final mediaBytes = usage?.mediaBytes ?? 0;
                    final mediaKb = mediaBytes > 0
                        ? (mediaBytes / 1024).round().clamp(1, 99999999)
                        : 0;
                    final files = usage?.mediaFiles ?? 0;
                    final conversations = usage?.conversations ?? 0;

                    final metrics = [
                      _LedgerMetric(
                        label: l10n.t('account.resources.quota'),
                        valueWidget: (used != null && limit != null)
                            ? Row(
                                mainAxisSize: MainAxisSize.min,
                                crossAxisAlignment: CrossAxisAlignment.baseline,
                                textBaseline: TextBaseline.alphabetic,
                                children: [
                                  SpringNumberRoll(
                                    value: used,
                                    style: TextStyle(
                                      fontSize: 28,
                                      fontWeight: FontWeight.w600,
                                      color: scheme.onSurface,
                                    ),
                                  ),
                                  Padding(
                                    padding: const EdgeInsets.symmetric(
                                      horizontal: 4,
                                    ),
                                    child: Text(
                                      '/',
                                      style: TextStyle(
                                        fontSize: 16,
                                        color: scheme.onSurfaceVariant,
                                      ),
                                    ),
                                  ),
                                  SpringNumberRoll(
                                    value: limit,
                                    style: TextStyle(
                                      fontSize: 28,
                                      fontWeight: FontWeight.w600,
                                      color: scheme.onSurface,
                                    ),
                                  ),
                                  const SizedBox(width: 6),
                                  Text(
                                    l10n.t('pro_pricing.usage.quota_unit'),
                                    style: TextStyle(
                                      fontSize: 12,
                                      color: scheme.onSurfaceVariant,
                                    ),
                                  ),
                                ],
                              )
                            : Text(
                                l10n.t('account.resources.unavailable'),
                                style: TextStyle(
                                  fontSize: 14,
                                  fontWeight: FontWeight.w500,
                                  color: scheme.onSurfaceVariant,
                                ),
                              ),
                        note: l10n
                            .t('pro_pricing.usage.quota_window')
                            .replaceAll('{seconds}', '$window'),
                      ),
                      _LedgerMetric(
                        label: l10n.t('account.resources.media'),
                        valueWidget: Row(
                          mainAxisSize: MainAxisSize.min,
                          crossAxisAlignment: CrossAxisAlignment.baseline,
                          textBaseline: TextBaseline.alphabetic,
                          children: [
                            SpringNumberRoll(
                              value: mediaKb,
                              style: TextStyle(
                                fontSize: 28,
                                fontWeight: FontWeight.w600,
                                color: scheme.onSurface,
                              ),
                            ),
                            const SizedBox(width: 5),
                            Text(
                              'KB',
                              style: TextStyle(
                                fontSize: 12,
                                color: scheme.onSurfaceVariant,
                              ),
                            ),
                          ],
                        ),
                        note: l10n
                            .t('pro_pricing.usage.media_files')
                            .replaceAll('{files}', '$files'),
                      ),
                      _LedgerMetric(
                        label: l10n.t('account.resources.history'),
                        valueWidget: Row(
                          mainAxisSize: MainAxisSize.min,
                          crossAxisAlignment: CrossAxisAlignment.baseline,
                          textBaseline: TextBaseline.alphabetic,
                          children: [
                            SpringNumberRoll(
                              value: conversations,
                              style: TextStyle(
                                fontSize: 28,
                                fontWeight: FontWeight.w600,
                                color: scheme.onSurface,
                              ),
                            ),
                            const SizedBox(width: 5),
                            Text(
                              l10n.t('pro_pricing.usage.conversations_unit'),
                              style: TextStyle(
                                fontSize: 12,
                                color: scheme.onSurfaceVariant,
                              ),
                            ),
                          ],
                        ),
                        note: l10n.t('account.resources.ai_title'),
                      ),
                    ];

                    return Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        LayoutBuilder(
                          builder: (context, constraints) {
                            final wide = constraints.maxWidth >= 600;
                            if (wide) {
                              return IntrinsicHeight(
                                child: Row(
                                  crossAxisAlignment:
                                      CrossAxisAlignment.stretch,
                                  children: [
                                    for (var i = 0; i < metrics.length; i++)
                                      Expanded(
                                        child: Container(
                                          padding: const EdgeInsets.all(20),
                                          decoration: BoxDecoration(
                                            border: i > 0
                                                ? Border(
                                                    left: BorderSide(
                                                      color: borderColor,
                                                    ),
                                                  )
                                                : null,
                                          ),
                                          child: metrics[i],
                                        ),
                                      ),
                                  ],
                                ),
                              );
                            }
                            return Column(
                              crossAxisAlignment: CrossAxisAlignment.stretch,
                              children: [
                                for (var i = 0; i < metrics.length; i++)
                                  Container(
                                    padding: const EdgeInsets.all(18),
                                    decoration: BoxDecoration(
                                      border: i > 0
                                          ? Border(
                                              top: BorderSide(
                                                color: borderColor,
                                              ),
                                            )
                                          : null,
                                    ),
                                    child: metrics[i],
                                  ),
                              ],
                            );
                          },
                        ),
                        Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 20,
                            vertical: 16,
                          ),
                          decoration: BoxDecoration(
                            color: scheme.onSurface.withValues(alpha: 0.025),
                            border: Border(top: BorderSide(color: borderColor)),
                          ),
                          child: Wrap(
                            alignment: WrapAlignment.spaceBetween,
                            crossAxisAlignment: WrapCrossAlignment.center,
                            spacing: 12,
                            runSpacing: 12,
                            children: [
                              ConstrainedBox(
                                constraints: const BoxConstraints(
                                  maxWidth: 480,
                                ),
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Text(
                                      l10n.t('pro_pricing.usage.export_title'),
                                      style: TextStyle(
                                        fontSize: 13.5,
                                        fontWeight: FontWeight.w500,
                                        color: scheme.onSurface,
                                      ),
                                    ),
                                    const SizedBox(height: 2),
                                    Text(
                                      l10n.t('pro_pricing.usage.export_desc'),
                                      style: TextStyle(
                                        fontSize: 12,
                                        color: scheme.onSurfaceVariant,
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                              Wrap(
                                spacing: 8,
                                runSpacing: 8,
                                children: [
                                  SpringStatefulButton(
                                    phase: _jsonPhase,
                                    idleLabel: l10n.t(
                                      'pro_pricing.usage.export_json',
                                    ),
                                    loadingLabel: l10n.t(
                                      'pro_pricing.usage.exporting',
                                    ),
                                    doneLabel: l10n.t(
                                      'pro_pricing.usage.exported',
                                    ),
                                    idleIcon: Icons.download_outlined,
                                    disabled:
                                        _download != null &&
                                        _jsonPhase == SpringButtonPhase.idle,
                                    onPressed: () =>
                                        _export(AccountExportFormat.json),
                                  ),
                                  SpringStatefulButton(
                                    phase: _mdPhase,
                                    idleLabel: l10n.t(
                                      'pro_pricing.usage.export_md',
                                    ),
                                    loadingLabel: l10n.t(
                                      'pro_pricing.usage.exporting',
                                    ),
                                    doneLabel: l10n.t(
                                      'pro_pricing.usage.exported',
                                    ),
                                    idleIcon: Icons.download_outlined,
                                    disabled:
                                        _download != null &&
                                        _mdPhase == SpringButtonPhase.idle,
                                    onPressed: () =>
                                        _export(AccountExportFormat.markdown),
                                  ),
                                ],
                              ),
                            ],
                          ),
                        ),
                      ],
                    );
                  },
                ),
        ),
      ],
    );
  }
}

class _LedgerMetric extends StatelessWidget {
  const _LedgerMetric({
    required this.label,
    required this.valueWidget,
    required this.note,
  });

  final String label;
  final Widget valueWidget;
  final String note;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          label,
          style: TextStyle(
            fontSize: 12,
            fontWeight: FontWeight.w500,
            color: scheme.onSurfaceVariant,
          ),
        ),
        const SizedBox(height: 8),
        valueWidget,
        const SizedBox(height: 6),
        Text(
          note,
          style: TextStyle(
            fontSize: 12,
            fontFeatures: const [FontFeature.tabularFigures()],
            color: scheme.onSurfaceVariant,
          ),
        ),
      ],
    );
  }
}
