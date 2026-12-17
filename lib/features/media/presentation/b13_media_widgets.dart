import 'dart:ui' as ui;

import 'package:flutter/material.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_overlays.dart';
import '../../../shared/widgets/glass/liquid_glass_surface.dart';
import '../../../shared/widgets/glass/liquid_glass_tokens.dart';
import '../domain/b13_media_multipart.dart';

class B13BlurHashPlaceholder extends StatefulWidget {
  const B13BlurHashPlaceholder({
    super.key,
    required this.blurhash,
    this.width,
    this.height,
    this.fit = BoxFit.cover,
  });

  final String blurhash;
  final double? width;
  final double? height;
  final BoxFit fit;

  @override
  State<B13BlurHashPlaceholder> createState() => _B13BlurHashPlaceholderState();
}

class _B13BlurHashPlaceholderState extends State<B13BlurHashPlaceholder> {
  static const _decodeWidth = 32;
  static const _decodeHeight = 24;

  ui.Image? _image;
  int _decodeEpoch = 0;

  @override
  void initState() {
    super.initState();
    _decode();
  }

  @override
  void didUpdateWidget(covariant B13BlurHashPlaceholder oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.blurhash != widget.blurhash) {
      _decode();
    }
  }

  void _decode() {
    final epoch = ++_decodeEpoch;
    final pixels = decodeBlurHashRgba(
      widget.blurhash,
      width: _decodeWidth,
      height: _decodeHeight,
    );
    if (pixels == null) {
      _disposeImage();
      if (mounted) setState(() => _image = null);
      return;
    }
    ui.decodeImageFromPixels(
      pixels,
      _decodeWidth,
      _decodeHeight,
      ui.PixelFormat.rgba8888,
      (decoded) {
        if (!mounted || epoch != _decodeEpoch) {
          decoded.dispose();
          return;
        }
        final previous = _image;
        setState(() => _image = decoded);
        previous?.dispose();
      },
    );
  }

  void _disposeImage() {
    _image?.dispose();
    _image = null;
  }

  @override
  void dispose() {
    _decodeEpoch++;
    _disposeImage();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final fallbackColor = Theme.of(context).colorScheme.surfaceContainerHigh;
    if (_image == null) {
      return Container(
        width: widget.width,
        height: widget.height,
        color: fallbackColor,
      );
    }
    return SizedBox(
      width: widget.width,
      height: widget.height,
      child: RawImage(
        image: _image,
        fit: widget.fit,
        filterQuality: FilterQuality.low,
      ),
    );
  }
}

class B13UploadProgressBanner extends StatelessWidget {
  const B13UploadProgressBanner({
    super.key,
    required this.progress,
    this.onCancel,
    this.onRetry,
  });

  final B13UploadProgress progress;
  final VoidCallback? onCancel;
  final VoidCallback? onRetry;

  String _stageText(AppLocalizations l10n) {
    return switch (progress.stage) {
      B13UploadStage.hashing => l10n.t('b13.media.stage_hashing'),
      B13UploadStage.initializing => l10n.t('b13.media.stage_initializing'),
      B13UploadStage.uploadingLocal => l10n.t(
        'b13.media.stage_uploading_local',
      ),
      B13UploadStage.uploadingParts =>
        l10n
            .t('b13.media.stage_uploading_parts')
            .replaceFirst('{current}', '${progress.completedParts}')
            .replaceFirst('{total}', '${progress.totalParts}'),
      B13UploadStage.completing => l10n.t('b13.media.stage_completing'),
      B13UploadStage.completed => l10n.t('b13.media.stage_completed'),
      B13UploadStage.failed => l10n.t('b13.media.stage_failed'),
      B13UploadStage.cancelled => l10n.t('b13.media.stage_cancelled'),
    };
  }

  String _formatMiB(int bytes) =>
      (mathMaxZero(bytes) / (1024 * 1024)).toStringAsFixed(1);

  int mathMaxZero(int v) => v < 0 ? 0 : v;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final pct = (progress.fraction * 100).round().clamp(0, 100);
    final duration = AppMotion.resolve(
      context,
      const Duration(milliseconds: 220),
    );
    final isFailed = progress.stage == B13UploadStage.failed;

    return LiquidGlassSurface(
      preset: LiquidGlassPreset.floatingIsland,
      borderRadius: BorderRadius.circular(AppRadius.tile),
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Icon(
                Icons.cloud_upload_outlined,
                size: 18,
                color: isFailed ? scheme.error : scheme.primary,
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Flexible(
                          child: Text(
                            progress.fileName,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: theme.textTheme.labelMedium?.copyWith(
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ),
                        if (progress.mode != null) ...[
                          const SizedBox(width: 6),
                          LiquidGlassSurface(
                            preset: LiquidGlassPreset.pillIndicator,
                            blurEnabled: false,
                            borderRadius: BorderRadius.circular(AppRadius.pill),
                            padding: const EdgeInsets.symmetric(
                              horizontal: 8,
                              vertical: 2,
                            ),
                            child: Text(
                              progress.mode == 's3'
                                  ? l10n.t('b13.media.mode_s3')
                                  : l10n.t('b13.media.mode_local'),
                              style: theme.textTheme.labelSmall?.copyWith(
                                fontSize: 10,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                          ),
                        ],
                      ],
                    ),
                    const SizedBox(height: 2),
                    Text(
                      '${_stageText(l10n)} · ${_formatMiB(progress.bytesSent)} / ${_formatMiB(progress.totalBytes)} MiB',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: scheme.onSurfaceVariant,
                        fontFeatures: const [FontFeature.tabularFigures()],
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              Text(
                '$pct%',
                style: theme.textTheme.labelMedium?.copyWith(
                  fontWeight: FontWeight.w700,
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
              if (isFailed && progress.retryable && onRetry != null)
                IconButton(
                  tooltip: l10n.t('b13.media.retry_upload'),
                  visualDensity: VisualDensity.compact,
                  onPressed: onRetry,
                  icon: const Icon(Icons.refresh_rounded, size: 18),
                ),
              if (progress.stage != B13UploadStage.completed && onCancel != null)
                IconButton(
                  tooltip: l10n.t('b13.media.cancel_upload'),
                  visualDensity: VisualDensity.compact,
                  onPressed: onCancel,
                  icon: const Icon(Icons.close_rounded, size: 18),
                ),
            ],
          ),
          const SizedBox(height: 8),
          TweenAnimationBuilder<double>(
            tween: Tween<double>(end: progress.fraction.clamp(0.0, 1.0)),
            duration: duration,
            builder: (context, animatedValue, _) => ClipRRect(
              borderRadius: BorderRadius.circular(AppRadius.pill),
              child: LinearProgressIndicator(
                value: animatedValue,
                minHeight: 5,
                color: isFailed ? scheme.error : scheme.primary,
                backgroundColor: scheme.surfaceContainerHighest,
              ),
            ),
          ),
          if (isFailed &&
              progress.errorMessage != null &&
              progress.errorMessage!.isNotEmpty) ...[
            const SizedBox(height: 6),
            Text(
              progress.errorMessage!,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: theme.textTheme.bodySmall?.copyWith(color: scheme.error),
            ),
          ],
        ],
      ),
    );
  }
}

class B13UploadStatusSheet extends StatelessWidget {
  const B13UploadStatusSheet({
    super.key,
    required this.progress,
    this.onCancel,
    this.onRetry,
  });

  final B13UploadProgress progress;
  final VoidCallback? onCancel;
  final VoidCallback? onRetry;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 20),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  l10n.t('b13.media.sheet_title'),
                  style: theme.textTheme.titleMedium?.copyWith(
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
              IconButton(
                tooltip: l10n.t('common.close'),
                onPressed: () {
                  if (Navigator.of(context).canPop()) {
                    Navigator.of(context).pop();
                  }
                },
                icon: const Icon(Icons.close_rounded),
              ),
            ],
          ),
          const SizedBox(height: 8),
          B13UploadProgressBanner(
            progress: progress,
            onCancel: onCancel,
            onRetry: onRetry,
          ),
        ],
      ),
    );
  }
}

Future<void> showB13UploadStatusSheet(
  BuildContext context, {
  required B13UploadProgress progress,
  VoidCallback? onCancel,
  VoidCallback? onRetry,
}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (sheetContext) => B13UploadStatusSheet(
      progress: progress,
      onCancel: onCancel,
      onRetry: onRetry,
    ),
  );
}
