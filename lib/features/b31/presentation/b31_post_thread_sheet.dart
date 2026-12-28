import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/glass/liquid_glass_overlays.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../data/b31_client_api.dart';

Future<void> showB31PostThreadComposerSheet({required BuildContext context}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => const B31PostThreadComposerSheet(),
  );
}

class B31PostThreadComposerSheet extends ConsumerStatefulWidget {
  const B31PostThreadComposerSheet({super.key});

  @override
  ConsumerState<B31PostThreadComposerSheet> createState() =>
      _B31PostThreadComposerSheetState();
}

class _B31PostThreadComposerSheetState
    extends ConsumerState<B31PostThreadComposerSheet> {
  final List<TextEditingController> _controllers = [TextEditingController()];
  String _visibility = 'public';
  bool _submitting = false;
  B31ThreadAnchor? _created;
  late final VoidCallback _stopListening;
  bool _expired = false;

  @override
  void initState() {
    super.initState();
    _stopListening = ref.read(tokenStoreProvider).listenSessionChanges(() {
      if (!mounted || _expired) return;
      setState(() {
        _expired = true;
        _created = null;
      });
      for (final controller in _controllers) {
        controller.clear();
      }
    });
  }

  @override
  void dispose() {
    _stopListening();
    for (final c in _controllers) {
      c.dispose();
    }
    super.dispose();
  }

  void _addSlot() {
    if (_controllers.length >= b31MaxThreadPosts) return;
    setState(() => _controllers.add(TextEditingController()));
  }

  void _removeSlot(int index) {
    if (_controllers.length <= 1) return;
    final removed = _controllers.removeAt(index);
    removed.dispose();
    setState(() {});
  }

  Future<void> _submit() async {
    if (_submitting || _expired || ref.read(tokenStoreProvider).isSessionChanging) {
      return;
    }
    final l10n = AppLocalizations.of(context);
    setState(() => _submitting = true);
    try {
      final thread = await ref
          .read(b31ClientApiProvider)
          .createPostThread(
            items: _controllers.map((c) => c.text).toList(growable: false),
            visibility: _visibility,
          );
      if (!mounted || _expired) return;
      final anchor = thread.createdAnchor;
      setState(() => _created = anchor);
      ScaffoldMessenger.of(context).showSnackBar(
        liquidGlassSnackBar(context, l10n.t('b31.thread.created')),
      );
    } catch (_) {
      if (!mounted || _expired) return;
      ScaffoldMessenger.of(context).showSnackBar(
        liquidGlassSnackBar(context, l10n.t('b31.thread.create_failed')),
      );
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    if (_expired) {
      return Center(child: Text(l10n.t('b31.common.unavailable')));
    }
    final anchor = _created;
    if (anchor != null) return B31PostThreadViewerSheet(anchor: anchor);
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
                Icon(Icons.auto_awesome, color: scheme.primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    l10n.t('b31.thread.compose_title'),
                    style: theme.textTheme.titleMedium?.copyWith(
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
                TextButton.icon(
                  key: const Key('b31-thread-add-slot'),
                  onPressed: _submitting || _controllers.length >= b31MaxThreadPosts
                      ? null
                      : _addSlot,
                  icon: const Icon(Icons.add),
                  label: Text('${_controllers.length}/$b31MaxThreadPosts'),
                ),
              ],
            ),
            const SizedBox(height: 8),
            LiquidGlassSegmentedControl<String>(
              height: 38,
              selected: _visibility,
              options: [
                ('public', l10n.t('b31.lists.public')),
                ('followers', l10n.t('b31.thread.followers')),
                ('private', l10n.t('b31.lists.private')),
              ],
              onSelect: (next) {
                if (!_submitting) setState(() => _visibility = next);
              },
            ),
            const SizedBox(height: 12),
            Expanded(
              child: ListView.separated(
                itemCount: _controllers.length,
                separatorBuilder: (_, _) => const SizedBox(height: 8),
                itemBuilder: (context, index) => TextField(
                  key: Key('b31-thread-slot-$index'),
                  controller: _controllers[index],
                  enabled: !_submitting,
                  minLines: 2,
                  maxLines: 4,
                  decoration: InputDecoration(
                    labelText: '#${index + 1}',
                    border: const OutlineInputBorder(),
                    suffixIcon: _controllers.length > 1
                        ? IconButton(
                            onPressed: _submitting ? null : () => _removeSlot(index),
                            icon: const Icon(Icons.delete_outline),
                          )
                        : null,
                  ),
                ),
              ),
            ),
            const SizedBox(height: 8),
            FilledButton(
              key: const Key('b31-thread-publish'),
              onPressed: _submitting ? null : _submit,
              child: Text(l10n.t('b31.thread.publish')),
            ),
          ],
        ),
      ),
    );
  }
}

class B31PostThreadViewerSheet extends ConsumerStatefulWidget {
  const B31PostThreadViewerSheet({super.key, required this.anchor});

  final B31ThreadAnchor anchor;

  @override
  ConsumerState<B31PostThreadViewerSheet> createState() =>
      _B31PostThreadViewerSheetState();
}

class _B31PostThreadViewerSheetState
    extends ConsumerState<B31PostThreadViewerSheet> {
  B31PostThread? _thread;
  bool _loading = true;
  bool _unavailable = false;
  String? _errorText;
  int _reqId = 0;
  bool _expired = false;
  late final VoidCallback _stopListening;

  @override
  void initState() {
    super.initState();
    final store = ref.read(tokenStoreProvider);
    _expired = store.isSessionChanging;
    _stopListening = store.listenSessionChanges(() {
      if (!mounted || _expired) return;
      setState(() {
        _expired = true;
        _reqId++;
        _thread = null;
      });
    });
    if (!_expired) unawaited(_load());
  }

  @override
  void dispose() {
    _stopListening();
    super.dispose();
  }

  @override
  void didUpdateWidget(covariant B31PostThreadViewerSheet oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!_expired && oldWidget.anchor != widget.anchor) unawaited(_load());
  }

  Future<void> _load() async {
    final req = ++_reqId;
    setState(() {
      _thread = null;
      _loading = true;
      _unavailable = false;
      _errorText = null;
    });
    try {
      final res = await ref
          .read(b31ClientApiProvider)
          .getPostThread(widget.anchor.id);
      if (!mounted || req != _reqId) return;
      if (!res.matchesAnchor(widget.anchor)) {
        throw const FormatException('Thread anchor mismatch');
      }
      setState(() => _thread = res);
    } catch (e) {
      if (!mounted || req != _reqId) return;
      final l10n = AppLocalizations.of(context);
      setState(() {
        if (B31ClientApi.isUnavailableError(e)) {
          _unavailable = true;
          _errorText = l10n.t('b31.common.unavailable');
        } else {
          _errorText = l10n.t('b31.thread.load_failed');
        }
      });
    } finally {
      if (mounted && req == _reqId) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    if (_expired) return Center(child: Text(l10n.t('b31.common.unavailable')));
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
                Icon(Icons.view_agenda_outlined, color: scheme.primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    l10n.t('b31.thread.view_title'),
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
              child: _loading
                  ? const Center(child: CircularProgressIndicator())
                  : _errorText != null
                  ? Center(
                      child: Text(
                        _errorText!,
                        key: const Key('b31-thread-view-error'),
                        style: theme.textTheme.bodyMedium?.copyWith(
                          color: _unavailable
                              ? scheme.onSurfaceVariant
                              : scheme.error,
                        ),
                      ),
                    )
                  : ListView.separated(
                      itemCount: _thread?.posts.length ?? 0,
                      separatorBuilder: (_, _) => const SizedBox(height: 8),
                      itemBuilder: (context, index) {
                        final post = _thread!.posts[index];
                        return SurfaceCard(
                          radius: AppRadius.card,
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(
                                '#${post.threadPosition} / ${_thread!.posts.length}',
                                style: theme.textTheme.labelSmall?.copyWith(
                                  color: scheme.onSurfaceVariant,
                                ),
                              ),
                              const SizedBox(height: 4),
                              Text(post.content),
                            ],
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
