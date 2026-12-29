import 'dart:math' as math;
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/network/api_exception.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/glass/liquid_glass_overlays.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../../media/presentation/attachment_save.dart';
import '../../media/presentation/save_attachment_native.dart'
    if (dart.library.js_interop) '../../media/presentation/save_attachment_web.dart';
import '../data/b31_client_api.dart';

Future<void> showB31AccountExportsSheet({required BuildContext context}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => const B31AccountExportsSheet(),
  );
}

class B31AccountExportsSheet extends ConsumerStatefulWidget {
  const B31AccountExportsSheet({super.key, this.save = saveAttachment});

  final AttachmentSaver save;

  @override
  ConsumerState<B31AccountExportsSheet> createState() =>
      _B31AccountExportsSheetState();
}

class _B31AccountExportsSheetState
    extends ConsumerState<B31AccountExportsSheet> {
  String _format = 'json';
  B31ExportJob? _job;
  AttachmentSaveResult? _saveResult;
  CancelToken? _request;
  late VoidCallback _stopListening;
  bool get _busy => _request != null;
  bool get _activeJob => _job?.status == 'pending' || _job?.status == 'running';

  bool _validJob(B31ExportJob job) =>
      RegExp(r'^[A-Za-z0-9_-]{1,64}$').hasMatch(job.id) &&
      job.id != 'latest' &&
      job.userId > 0 &&
      const {'json', 'markdown', 'zip'}.contains(job.format) &&
      const {'ready', 'expired', 'pending', 'running', 'failed'}
          .contains(job.status) &&
      (job.status == 'ready'
          ? (job.artifactBytes ?? 0) > 0
          : job.artifactBytes == null);
  String? _bannerText;

  String _failureKey(String? code) => switch (code?.toLowerCase()) {
    'export_timeout' => 'b31.exports.failure.timeout',
    'export_generation_failed' => 'b31.exports.failure.generation',
    'export_storage_failed' => 'b31.exports.failure.storage',
    _ => 'b31.exports.failure.generic',
  };

  String _failureTime(DateTime timestamp) {
    final local = timestamp.toLocal();
    final material = MaterialLocalizations.of(context);
    final time = material.formatTimeOfDay(TimeOfDay.fromDateTime(local));
    return '${AppLocalizations.of(context).t('b31.exports.failed_at')} '
        '${material.formatShortDate(local)} $time';
  }

  @override
  void initState() {
    super.initState();
    _stopListening = ref.read(tokenStoreProvider).listenSessionChanges(_clear);
  }

  void _clear() {
    _request?.cancel();
    setState(() {
      _request = null;
      _job = null;
      _saveResult = null;
      _bannerText = null;
    });
  }

  @override
  void dispose() {
    _stopListening();
    _request?.cancel();
    super.dispose();
  }

  CancelToken? _begin() {
    if (_busy || ref.read(tokenStoreProvider).isSessionChanging) return null;
    final token = CancelToken();
    setState(() {
      _request = token;
      _bannerText = null;
      _saveResult = null;
    });
    return token;
  }

  bool _current(CancelToken token) =>
      mounted && identical(_request, token) && !token.isCancelled;

  void _finish(CancelToken token) {
    if (_current(token)) setState(() => _request = null);
  }

  Future<void> _startExport() async {
    final token = _begin();
    if (token == null) return;
    final l10n = AppLocalizations.of(context);
    _job = null;
    try {
      final job = await ref
          .read(b31ClientApiProvider)
          .createAccountExport(format: _format, cancelToken: token);
      if (!_current(token)) return;
      if (!_validJob(job) || job.format != _format) {
        throw const FormatException('Invalid export job');
      }
      setState(() => _job = job);
    } catch (e) {
      if (!_current(token)) return;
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
      _finish(token);
    }
  }

  Future<void> _refreshStatus({bool recover = false}) async {
    final current = recover ? null : _job;
    if (current == null && !recover) return;
    final token = _begin();
    if (token == null) return;
    final l10n = AppLocalizations.of(context);
    try {
      final updated = await ref
          .read(b31ClientApiProvider)
          .getAccountExportStatus(current?.id ?? 'latest', cancelToken: token);
      if (!_current(token)) return;
      if (!_validJob(updated) ||
          (current != null &&
              (updated.id != current.id ||
                  updated.userId != current.userId ||
                  updated.format != current.format))) {
        throw const FormatException('Export job changed');
      }
      setState(() {
        _job = updated;
        _format = updated.format;
      });
    } catch (error) {
      if (!_current(token)) return;
      setState(() {
        if (error is ApiException && error.isNotFound) {
          _job = null;
          _bannerText = l10n.t('b31.exports.none');
          return;
        }
        _bannerText = l10n.t(B31ClientApi.isExpiredError(error)
            ? 'b31.exports.expired'
            : 'b31.exports.refresh_failed');
      });
    } finally {
      _finish(token);
    }
  }

  Future<void> _download() async {
    final current = _job;
    if (current == null || current.status != 'ready') return;
    final token = _begin();
    if (token == null) return;
    final l10n = AppLocalizations.of(context);
    var failure = 'b31.exports.save_failed';
    try {
      final (extension, mime) = switch (current.format) {
        'json' => ('json', 'application/json'),
        'markdown' => ('md', 'text/markdown'),
        'zip' => ('zip', 'application/zip'),
        _ => throw const FormatException('Unsupported export format'),
      };
      final api = ref.read(b31ClientApiProvider);
      Future<Uint8List> readBytes() async {
        if (!_current(token)) throw StateError('Export cancelled');
        failure = 'b31.exports.download_failed';
        final archive = await api.downloadAccountExport(
          current.id,
          cancelToken: token,
        );
        if (!_current(token)) throw StateError('Export cancelled');
        final type = archive.contentType.split(';').first.trim().toLowerCase();
        final size = current.artifactBytes;
        if (archive.bytes.isEmpty || type != mime ||
            (size != null && archive.bytes.length != size)) {
          throw const FormatException('Invalid export artifact');
        }
        failure = 'b31.exports.save_failed';
        return archive.bytes;
      }

      // Open the picker during the tap. Fetch once, only when it needs data.
      final result = await widget.save(
        'nekotribe-export.$extension',
        readBytes: readBytes,
        readParts: () async* {
          yield await readBytes();
        },
        isCurrent: () => _current(token),
      );
      if (_current(token)) setState(() => _saveResult = result);
    } catch (e) {
      if (!_current(token)) return;
      setState(() {
        if (B31ClientApi.isExpiredError(e)) {
          _bannerText = l10n.t('b31.exports.expired');
        } else if (B31ClientApi.isConflictError(e)) {
          _bannerText = l10n.t('b31.exports.not_ready');
        } else {
          _bannerText = l10n.t(failure);
        }
      });
    } finally {
      _finish(token);
    }
  }

  @override
  Widget build(BuildContext context) {
    ref.listen(b31ClientApiProvider, (previous, next) {
      if (!identical(previous, next)) _clear();
    });
    ref.listen(tokenStoreProvider, (previous, next) {
      _stopListening();
      _clear();
      _stopListening = next.listenSessionChanges(_clear);
    });
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final failed = _job?.status == 'failed';
    final height = math.min(480.0, MediaQuery.sizeOf(context).height * 0.7);

    return SizedBox(
      height: height,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
        child: ListView(
          padding: EdgeInsets.zero,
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
            LiquidGlassSegmentedControl<String>(
              height: 38,
              selected: _format,
              options: const [
                ('json', 'JSON'),
                ('markdown', 'Markdown'),
                ('zip', 'ZIP'),
              ],
              onSelect: (next) {
                if (!_busy && !_activeJob) setState(() => _format = next);
              },
            ),
            const SizedBox(height: 12),
            Wrap(
              spacing: 8,
              alignment: WrapAlignment.center,
              children: [
                OutlinedButton(
                  key: const Key('b31-export-recover'),
                  onPressed: _busy ? null : () => _refreshStatus(recover: true),
                  child: Text(l10n.t('b31.exports.recover')),
                ),
                FilledButton(
                  key: const Key('b31-export-start'),
                  onPressed: _busy || _activeJob ? null : _startExport,
                  child: Text(
                    l10n.t(failed ? 'b31.exports.again' : 'b31.exports.start'),
                  ),
                ),
              ],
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
                    Text(
                      '${_job!.format.toUpperCase()} · '
                      '${l10n.t('b31.exports.status.${_job!.status}')}',
                    ),
                    const SizedBox(height: 4),
                    if (failed) ...[
                      Text(
                        l10n.t(_failureKey(_job!.errorCode)),
                        style: theme.textTheme.bodyMedium?.copyWith(
                          color: scheme.error,
                        ),
                      ),
                      if (_job!.failedAt case final timestamp?)
                        Text(
                          _failureTime(timestamp),
                          style: theme.textTheme.bodySmall?.copyWith(
                            color: scheme.onSurfaceVariant,
                          ),
                        ),
                    ] else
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
                          onPressed: _busy ? null : () => _refreshStatus(),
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
            if (_saveResult != null) ...[
              const SizedBox(height: 8),
              Text(
                l10n.t(switch (_saveResult!) {
                  AttachmentSaveResult.saved => 'b31.exports.saved',
                  AttachmentSaveResult.requested => 'b31.exports.requested',
                  AttachmentSaveResult.cancelled => 'b31.exports.cancelled',
                }),
                key: Key('b31-export-${_saveResult!.name}'),
                style: theme.textTheme.bodySmall,
              ),
            ],
          ],
        ),
      ),
    );
  }
}
