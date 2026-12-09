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

Future<void> showB31AccountExportsSheet({required BuildContext context}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => const B31AccountExportsSheet(),
  );
}

class B31AccountExportsSheet extends ConsumerStatefulWidget {
  const B31AccountExportsSheet({super.key});

  @override
  ConsumerState<B31AccountExportsSheet> createState() =>
      _B31AccountExportsSheetState();
}

class _B31AccountExportsSheetState
    extends ConsumerState<B31AccountExportsSheet> {
  String _format = 'json';
  B31ExportJob? _job;
  B31ExportDownload? _lastDownload;
  bool _busy = false;
  String? _bannerText;

  Future<void> _startExport() async {
    if (_busy) return;
    final l10n = AppLocalizations.of(context);
    setState(() {
      _busy = true;
      _bannerText = null;
      _lastDownload = null;
    });
    try {
      final job = await ref
          .read(b31ClientApiProvider)
          .createAccountExport(format: _format);
      if (!mounted) return;
      setState(() => _job = job);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        if (B31ClientApi.isConflictError(e)) {
          _bannerText = l10n.t('b31.exports.conflict');
        } else if (B31ClientApi.isUnavailableError(e)) {
          _bannerText = l10n.t('b31.common.unavailable');
        } else {
          _bannerText = l10n.t('b31.exports.create_failed');
        }
      });
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _refreshStatus() async {
    final current = _job;
    if (current == null || _busy) return;
    setState(() {
      _busy = true;
      _bannerText = null;
    });
    try {
      final updated = await ref
          .read(b31ClientApiProvider)
          .getAccountExportStatus(current.id);
      if (!mounted) return;
      setState(() => _job = updated);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _download() async {
    final current = _job;
    if (current == null || _busy) return;
    final l10n = AppLocalizations.of(context);
    setState(() {
      _busy = true;
      _bannerText = null;
    });
    try {
      final archive = await ref
          .read(b31ClientApiProvider)
          .downloadAccountExport(current.id);
      if (!mounted) return;
      setState(() => _lastDownload = archive);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        if (B31ClientApi.isExpiredError(e)) {
          _bannerText = l10n.t('b31.exports.expired');
        } else if (B31ClientApi.isConflictError(e)) {
          _bannerText = l10n.t('b31.exports.not_ready');
        } else {
          _bannerText = l10n.t('b31.exports.download_failed');
        }
      });
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final height = math.min(480.0, MediaQuery.sizeOf(context).height * 0.7);

    return SizedBox(
      height: height,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Icon(Icons.archive_outlined, color: scheme.primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    l10n.t('b31.exports.title'),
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
            SegmentedButton<String>(
              segments: const [
                ButtonSegment(value: 'json', label: Text('JSON')),
                ButtonSegment(value: 'markdown', label: Text('Markdown')),
                ButtonSegment(value: 'zip', label: Text('ZIP')),
              ],
              selected: {_format},
              onSelectionChanged: (sel) {
                setState(() => _format = sel.first);
              },
            ),
            const SizedBox(height: 12),
            FilledButton(
              key: const Key('b31-export-start'),
              onPressed: _busy ? null : _startExport,
              child: Text(l10n.t('b31.exports.start')),
            ),
            const SizedBox(height: 12),
            if (_bannerText != null)
              SurfaceCard(
                key: const Key('b31-export-banner'),
                radius: AppRadius.card,
                child: Text(
                  _bannerText!,
                  style: theme.textTheme.bodyMedium?.copyWith(
                    color: scheme.error,
                  ),
                ),
              ),
            if (_job != null) ...[
              const SizedBox(height: 8),
              SurfaceCard(
                radius: AppRadius.card,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text('${_job!.format.toUpperCase()} · ${_job!.status}'),
                    const SizedBox(height: 4),
                    Text(
                      _job!.expiresAt,
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: scheme.onSurfaceVariant,
                      ),
                    ),
                    const SizedBox(height: 8),
                    Row(
                      mainAxisAlignment: MainAxisAlignment.end,
                      children: [
                        TextButton(
                          key: const Key('b31-export-refresh'),
                          onPressed: _busy ? null : _refreshStatus,
                          child: Text(l10n.t('common.refresh')),
                        ),
                        if (_job!.status == 'ready')
                          FilledButton(
                            key: const Key('b31-export-download'),
                            onPressed: _busy ? null : _download,
                            child: Text(l10n.t('b31.exports.download')),
                          ),
                      ],
                    ),
                  ],
                ),
              ),
            ],
            if (_lastDownload != null) ...[
              const SizedBox(height: 8),
              Text(
                '${_lastDownload!.contentType} (${_lastDownload!.bytes.length} B)',
                key: const Key('b31-export-downloaded'),
                style: theme.textTheme.bodySmall,
              ),
            ],
          ],
        ),
      ),
    );
  }
}
