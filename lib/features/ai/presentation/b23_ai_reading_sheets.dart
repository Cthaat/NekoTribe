import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_overlays.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../data/b23_ai_reading_api.dart';

Future<void> showB23TranslateSheet({
  required BuildContext context,
  required String text,
}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => B23TranslateSheet(text: text),
  );
}

Future<void> showB23PostSummarySheet({
  required BuildContext context,
  required int postId,
}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => B23PostSummarySheet(postId: postId),
  );
}

Future<void> showB23ChannelDigestSheet({
  required BuildContext context,
  required int channelId,
  String? channelName,
}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => B23ChannelDigestSheet(
      channelId: channelId,
      channelName: channelName,
    ),
  );
}

class B23TranslateSheet extends ConsumerStatefulWidget {
  const B23TranslateSheet({super.key, required this.text});

  final String text;

  @override
  ConsumerState<B23TranslateSheet> createState() => _B23TranslateSheetState();
}

class _B23TranslateSheetState extends ConsumerState<B23TranslateSheet> {
  String _targetLanguage = 'en';
  bool _initializedLocale = false;
  bool _loading = false;
  bool _unavailable = false;
  String? _errorText;
  B23TranslateResult? _result;
  int _requestId = 0;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_initializedLocale) return;
    _initializedLocale = true;
    final code = Localizations.localeOf(context).languageCode;
    _targetLanguage = code == 'zh' ? 'en' : 'zh-Hans';
    unawaited(_translate());
  }

  Future<void> _translate() async {
    final l10n = AppLocalizations.of(context);
    final req = ++_requestId;
    setState(() {
      _loading = true;
      _unavailable = false;
      _errorText = null;
    });
    try {
      final result = await ref
          .read(b23AiReadingApiProvider)
          .translateText(
            text: widget.text,
            targetLanguage: _targetLanguage,
          );
      if (!mounted || req != _requestId) return;
      setState(() => _result = result);
    } catch (e) {
      if (!mounted || req != _requestId) return;
      setState(() {
        if (B23AiReadingApi.isUnavailableError(e)) {
          _unavailable = true;
          _errorText = l10n.t('b23.common.unavailable');
        } else {
          _errorText = l10n.t('b23.translate.failed');
        }
      });
    } finally {
      if (mounted && req == _requestId) {
        setState(() => _loading = false);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final height = math.min(500.0, MediaQuery.sizeOf(context).height * 0.72);

    return SizedBox(
      height: height,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Icon(Icons.translate_rounded, color: scheme.primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    l10n.t('b23.translate.title'),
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
                  child: DropdownButtonFormField<String>(
                    key: const Key('b23-translate-lang-select'),
                    initialValue: _targetLanguage,
                    decoration: InputDecoration(
                      labelText: l10n.t('b23.translate.target_label'),
                      isDense: true,
                      border: const OutlineInputBorder(),
                    ),
                    items: [
                      for (final tag in b23LanguageTags)
                        DropdownMenuItem(value: tag, child: Text(tag)),
                    ],
                    onChanged: _loading
                        ? null
                        : (val) {
                            if (val == null) return;
                            setState(() => _targetLanguage = val);
                          },
                  ),
                ),
                const SizedBox(width: 8),
                FilledButton(
                  key: const Key('b23-translate-run'),
                  onPressed: _loading ? null : _translate,
                  child: Text(l10n.t('b23.translate.run')),
                ),
              ],
            ),
            const SizedBox(height: 12),
            Expanded(
              child: _loading
                  ? const Center(child: CircularProgressIndicator())
                  : _errorText != null
                  ? Center(
                      child: Text(
                        _errorText!,
                        key: const Key('b23-translate-error'),
                        textAlign: TextAlign.center,
                        style: theme.textTheme.bodyMedium?.copyWith(
                          color: _unavailable
                              ? scheme.onSurfaceVariant
                              : scheme.error,
                        ),
                      ),
                    )
                  : _result == null
                  ? const SizedBox.shrink()
                  : SingleChildScrollView(
                      child: SurfaceCard(
                        radius: AppRadius.card,
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              _result!.targetLanguage,
                              style: theme.textTheme.labelSmall?.copyWith(
                                color: scheme.onSurfaceVariant,
                              ),
                            ),
                            const SizedBox(height: 6),
                            SelectableText(_result!.text),
                          ],
                        ),
                      ),
                    ),
            ),
          ],
        ),
      ),
    );
  }
}

class B23PostSummarySheet extends ConsumerStatefulWidget {
  const B23PostSummarySheet({super.key, required this.postId});

  final int postId;

  @override
  ConsumerState<B23PostSummarySheet> createState() =>
      _B23PostSummarySheetState();
}

class _B23PostSummarySheetState extends ConsumerState<B23PostSummarySheet> {
  bool _includeComments = false;
  bool _loading = true;
  bool _unavailable = false;
  String? _errorText;
  B23PostSummaryResult? _result;
  int _requestId = 0;

  @override
  void initState() {
    super.initState();
    unawaited(_summarize());
  }

  Future<void> _summarize() async {
    final req = ++_requestId;
    setState(() {
      _loading = true;
      _unavailable = false;
      _errorText = null;
    });
    try {
      final result = await ref
          .read(b23AiReadingApiProvider)
          .summarizePost(
            postId: widget.postId,
            includeComments: _includeComments,
          );
      if (!mounted || req != _requestId) return;
      setState(() => _result = result);
    } catch (e) {
      if (!mounted || req != _requestId) return;
      final l10n = AppLocalizations.of(context);
      setState(() {
        if (B23AiReadingApi.isUnavailableError(e)) {
          _unavailable = true;
          _errorText = l10n.t('b23.common.unavailable');
        } else {
          _errorText = l10n.t('b23.post_summary.failed');
        }
      });
    } finally {
      if (mounted && req == _requestId) {
        setState(() => _loading = false);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final height = math.min(520.0, MediaQuery.sizeOf(context).height * 0.74);

    return SizedBox(
      height: height,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Icon(Icons.auto_awesome, color: scheme.primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    l10n.t('b23.post_summary.title'),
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
            SwitchListTile(
              key: const Key('b23-summary-include-comments'),
              dense: true,
              contentPadding: EdgeInsets.zero,
              title: Text(l10n.t('b23.post_summary.include_comments')),
              value: _includeComments,
              onChanged: _loading
                  ? null
                  : (value) {
                      setState(() => _includeComments = value);
                      unawaited(_summarize());
                    },
            ),
            const SizedBox(height: 8),
            Expanded(
              child: _loading
                  ? const Center(child: CircularProgressIndicator())
                  : _errorText != null
                  ? Center(
                      child: Text(
                        _errorText!,
                        key: const Key('b23-summary-error'),
                        textAlign: TextAlign.center,
                        style: theme.textTheme.bodyMedium?.copyWith(
                          color: _unavailable
                              ? scheme.onSurfaceVariant
                              : scheme.error,
                        ),
                      ),
                    )
                  : _result?.status == B23ReadingStatus.empty
                  ? Center(
                      child: Text(
                        l10n.t('b23.post_summary.empty'),
                        style: theme.textTheme.bodyMedium?.copyWith(
                          color: scheme.onSurfaceVariant,
                        ),
                      ),
                    )
                  : _result?.text == null
                  ? const SizedBox.shrink()
                  : SingleChildScrollView(
                      child: SurfaceCard(
                        radius: AppRadius.card,
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(_result!.text!),
                            if (_result!.sources.isNotEmpty) ...[
                              const SizedBox(height: 10),
                              Wrap(
                                spacing: 6,
                                runSpacing: 6,
                                children: [
                                  for (final src in _result!.sources)
                                    Chip(
                                      visualDensity: VisualDensity.compact,
                                      label: Text('${src.kind} #${src.id}'),
                                    ),
                                ],
                              ),
                            ],
                          ],
                        ),
                      ),
                    ),
            ),
          ],
        ),
      ),
    );
  }
}

class B23ChannelDigestSheet extends ConsumerStatefulWidget {
  const B23ChannelDigestSheet({
    super.key,
    required this.channelId,
    this.channelName,
  });

  final int channelId;
  final String? channelName;

  @override
  ConsumerState<B23ChannelDigestSheet> createState() =>
      _B23ChannelDigestSheetState();
}

class _B23ChannelDigestSheetState
    extends ConsumerState<B23ChannelDigestSheet> {
  int _limit = 20;
  bool _loading = true;
  bool _unavailable = false;
  String? _errorText;
  B23ChannelDigestResult? _result;
  int _requestId = 0;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    final req = ++_requestId;
    setState(() {
      _loading = true;
      _unavailable = false;
      _errorText = null;
    });
    try {
      final result = await ref
          .read(b23AiReadingApiProvider)
          .digestChannel(channelId: widget.channelId, limit: _limit);
      if (!mounted || req != _requestId) return;
      setState(() => _result = result);
    } catch (e) {
      if (!mounted || req != _requestId) return;
      final l10n = AppLocalizations.of(context);
      setState(() {
        if (B23AiReadingApi.isUnavailableError(e)) {
          _unavailable = true;
          _errorText = l10n.t('b23.common.unavailable');
        } else {
          _errorText = l10n.t('b23.channel_digest.failed');
        }
      });
    } finally {
      if (mounted && req == _requestId) {
        setState(() => _loading = false);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final height = math.min(520.0, MediaQuery.sizeOf(context).height * 0.74);

    return SizedBox(
      height: height,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Icon(Icons.auto_awesome, color: scheme.primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    l10n.t('b23.channel_digest.title'),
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
            SegmentedButton<int>(
              segments: const [
                ButtonSegment(value: 10, label: Text('10')),
                ButtonSegment(value: 20, label: Text('20')),
                ButtonSegment(value: 30, label: Text('30')),
                ButtonSegment(value: 50, label: Text('50')),
              ],
              selected: {_limit},
              onSelectionChanged: (selected) {
                setState(() => _limit = selected.first);
                unawaited(_load());
              },
            ),
            const SizedBox(height: 12),
            Expanded(
              child: _loading
                  ? const Center(child: CircularProgressIndicator())
                  : _errorText != null
                  ? Center(
                      child: Text(
                        _errorText!,
                        key: const Key('b23-digest-error'),
                        textAlign: TextAlign.center,
                        style: theme.textTheme.bodyMedium?.copyWith(
                          color: _unavailable
                              ? scheme.onSurfaceVariant
                              : scheme.error,
                        ),
                      ),
                    )
                  : _result?.status == B23ReadingStatus.empty
                  ? Center(
                      child: Text(
                        l10n.t('b23.channel_digest.empty'),
                        style: theme.textTheme.bodyMedium?.copyWith(
                          color: scheme.onSurfaceVariant,
                        ),
                      ),
                    )
                  : _result?.text == null
                  ? const SizedBox.shrink()
                  : SingleChildScrollView(
                      child: SurfaceCard(
                        radius: AppRadius.card,
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(_result!.text!),
                            if (_result!.sources.isNotEmpty) ...[
                              const SizedBox(height: 10),
                              Wrap(
                                spacing: 6,
                                runSpacing: 6,
                                children: [
                                  for (final src in _result!.sources)
                                    Chip(
                                      visualDensity: VisualDensity.compact,
                                      label: Text('#${src.id}'),
                                    ),
                                ],
                              ),
                            ],
                          ],
                        ),
                      ),
                    ),
            ),
          ],
        ),
      ),
    );
  }
}
