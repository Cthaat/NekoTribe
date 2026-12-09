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
import '../domain/chat_models.dart';

Future<void> showB22ChannelThreadSheet({
  required BuildContext context,
  required int channelId,
  required int rootMessageId,
  bool canSend = true,
  ValueChanged<V2ChatMessage>? onReplySent,
}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => B22ChannelThreadSheet(
      channelId: channelId,
      rootMessageId: rootMessageId,
      canSend: canSend,
      onReplySent: onReplySent,
    ),
  );
}

class B22ChannelThreadSheet extends ConsumerStatefulWidget {
  const B22ChannelThreadSheet({
    super.key,
    required this.channelId,
    required this.rootMessageId,
    this.canSend = true,
    this.onReplySent,
  });

  final int channelId;
  final int rootMessageId;
  final bool canSend;
  final ValueChanged<V2ChatMessage>? onReplySent;

  @override
  ConsumerState<B22ChannelThreadSheet> createState() =>
      _B22ChannelThreadSheetState();
}

class _B22ChannelThreadSheetState
    extends ConsumerState<B22ChannelThreadSheet> {
  final _replyController = TextEditingController();
  V2ChatMessage? _root;
  List<V2ChatMessage> _replies = const [];
  B22ThreadCursor? _nextBefore;
  bool _hasNext = false;
  bool _loading = true;
  bool _loadingMore = false;
  bool _sending = false;
  bool _unavailable = false;
  String? _errorText;
  int _requestId = 0;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    _replyController.dispose();
    super.dispose();
  }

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
          .listChannelMessageThread(
            channelId: widget.channelId,
            messageId: widget.rootMessageId,
            cursor: loadMore ? _nextBefore : null,
          );
      if (!mounted || req != _requestId) return;
      setState(() {
        _root = result.root;
        _replies = loadMore
            ? [..._replies, ...result.replies]
            : result.replies;
        _nextBefore = result.nextBefore;
        _hasNext = result.hasNext;
      });
    } catch (e) {
      if (!mounted || req != _requestId) return;
      final l10n = AppLocalizations.of(context);
      setState(() {
        if (B22ChatDiscoveryApi.isUnavailableError(e)) {
          _unavailable = true;
          _errorText = l10n.t('b22.common.unavailable');
        } else {
          _errorText = l10n.t('b22.thread.load_failed');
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

  Future<void> _sendReply() async {
    final trimmed = _replyController.text.trim();
    if (trimmed.isEmpty || _sending || _unavailable) return;
    final l10n = AppLocalizations.of(context);
    setState(() => _sending = true);
    try {
      final created = await ref
          .read(b22ChatDiscoveryApiProvider)
          .sendThreadReply(
            channelId: widget.channelId,
            threadRootId: widget.rootMessageId,
            content: trimmed,
          );
      if (!mounted) return;
      _replyController.clear();
      setState(() {
        _replies = [..._replies, created];
      });
      widget.onReplySent?.call(created);
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        liquidGlassSnackBar(
          context,
          B22ChatDiscoveryApi.isUnavailableError(e)
              ? l10n.t('b22.common.unavailable')
              : l10n.t('b22.thread.reply_failed'),
        ),
      );
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  String _authorLabel(V2ChatMessage msg) =>
      msg.author.displayName.isEmpty ? msg.author.username : msg.author.displayName;

  String _formatTs(String iso) {
    final parsed = DateTime.tryParse(iso);
    if (parsed == null) return iso;
    return DateFormat.Md().add_Hm().format(parsed.toLocal());
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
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
                Icon(Icons.forum_outlined, color: scheme.primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    l10n.t('b22.thread.title'),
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
              child: _loading && _root == null
                  ? const Center(child: CircularProgressIndicator())
                  : _errorText != null
                  ? Center(
                      child: Padding(
                        padding: const EdgeInsets.all(16),
                        child: Text(
                          _errorText!,
                          key: const Key('b22-thread-error'),
                          textAlign: TextAlign.center,
                          style: theme.textTheme.bodyMedium?.copyWith(
                            color: _unavailable
                                ? scheme.onSurfaceVariant
                                : scheme.error,
                          ),
                        ),
                      ),
                    )
                  : ListView(
                      children: [
                        if (_root != null)
                          SurfaceCard(
                            radius: AppRadius.card,
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Row(
                                  children: [
                                    Expanded(
                                      child: Text(
                                        _authorLabel(_root!),
                                        style: theme.textTheme.labelLarge,
                                      ),
                                    ),
                                    Text(
                                      _formatTs(_root!.createdAt),
                                      style: theme.textTheme.bodySmall?.copyWith(
                                        color: scheme.onSurfaceVariant,
                                      ),
                                    ),
                                  ],
                                ),
                                const SizedBox(height: 6),
                                Text(_root!.content),
                              ],
                            ),
                          ),
                        const SizedBox(height: 12),
                        if (_replies.isEmpty)
                          Padding(
                            padding: const EdgeInsets.symmetric(vertical: 16),
                            child: Center(
                              child: Text(
                                l10n.t('b22.thread.empty_replies'),
                                style: theme.textTheme.bodyMedium?.copyWith(
                                  color: scheme.onSurfaceVariant,
                                ),
                              ),
                            ),
                          )
                        else
                          for (final reply in _replies)
                            Padding(
                              padding: const EdgeInsets.only(bottom: 8),
                              child: SurfaceCard(
                                radius: AppRadius.card,
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Row(
                                      children: [
                                        Expanded(
                                          child: Text(
                                            _authorLabel(reply),
                                            style: theme.textTheme.labelMedium,
                                          ),
                                        ),
                                        Text(
                                          _formatTs(reply.createdAt),
                                          style: theme.textTheme.bodySmall
                                              ?.copyWith(
                                                color: scheme.onSurfaceVariant,
                                              ),
                                        ),
                                      ],
                                    ),
                                    const SizedBox(height: 4),
                                    Text(reply.content),
                                  ],
                                ),
                              ),
                            ),
                        if (_hasNext)
                          Center(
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
                          ),
                      ],
                    ),
            ),
            if (widget.canSend && !_unavailable) ...[
              const SizedBox(height: 8),
              Row(
                children: [
                  Expanded(
                    child: TextField(
                      key: const Key('b22-thread-reply-input'),
                      controller: _replyController,
                      minLines: 1,
                      maxLines: 3,
                      decoration: InputDecoration(
                        hintText: l10n.t('b22.thread.reply_placeholder'),
                        isDense: true,
                        border: const OutlineInputBorder(),
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  IconButton.filled(
                    key: const Key('b22-thread-reply-send'),
                    tooltip: l10n.t('b22.thread.send_reply'),
                    onPressed: _sending ? null : _sendReply,
                    icon: const Icon(Icons.send_rounded),
                  ),
                ],
              ),
            ],
          ],
        ),
      ),
    );
  }
}
