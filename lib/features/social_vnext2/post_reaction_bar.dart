import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'social_session.dart';

typedef PostReaction = ({String emoji, int count, bool reactedByMe});
typedef SetReaction =
    Future<bool> Function(
      SocialSession session,
      int postId,
      String emoji,
      bool present,
    );

class PostReactionBar extends StatelessWidget {
  const PostReactionBar({
    super.key,
    required this.active,
    required this.source,
    required this.postId,
    required this.reactions,
    required this.onChange,
  });
  final SocialSession? active;
  final SocialSession source;
  final int postId;
  final List<PostReaction> reactions;
  final SetReaction onChange;

  static const emojis = ['👍', '❤️', '😂', '😮', '😢', '🎉'];
  static const maxPerPost = 3;

  /// Each row is a total for one emoji. Repeated rows replace earlier totals.
  static Map<String, PostReaction> normalize(Iterable<PostReaction> rows) => {
    for (final row in rows)
      if (emojis.contains(row.emoji) &&
          row.count >= 0 &&
          (!row.reactedByMe || row.count > 0))
        row.emoji: row,
  };

  @override
  Widget build(BuildContext context) {
    if (!canShowSocial(active, source) || postId <= 0) {
      return const SizedBox.shrink();
    }
    return _Reactions(key: ValueKey((source, postId)), bar: this);
  }
}

class _Reactions extends StatefulWidget {
  const _Reactions({super.key, required this.bar});
  final PostReactionBar bar;
  @override
  State<_Reactions> createState() => _ReactionsState();
}

class _ReactionsState extends State<_Reactions> {
  late Map<String, PostReaction> _snapshot = PostReactionBar.normalize(
    widget.bar.reactions,
  );
  late Map<String, PostReaction> _rows = Map.of(_snapshot);
  bool _busy = false;

  @override
  void didUpdateWidget(_Reactions oldWidget) {
    super.didUpdateWidget(oldWidget);
    final next = PostReactionBar.normalize(widget.bar.reactions);
    if (!mapEquals(next, _snapshot)) {
      _snapshot = next;
      _rows = Map.of(next);
    }
  }

  Future<void> _toggle(PostReaction row) async {
    if (_busy) return;
    final bar = widget.bar;
    final baseline = _snapshot;
    final present = !row.reactedByMe;
    setState(() => _busy = true);
    HapticFeedback.selectionClick();
    try {
      final ok = await bar.onChange(bar.source, bar.postId, row.emoji, present);
      if (ok && mounted && identical(_snapshot, baseline)) {
        _rows[row.emoji] = (
          emoji: row.emoji,
          count: row.count + (present ? 1 : -1),
          reactedByMe: present,
        );
      }
    } on Exception {
      // No optimistic mutation. Keep the last confirmed counts for retry.
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final full =
        _rows.values.where((row) => row.reactedByMe).length >=
        PostReactionBar.maxPerPost;
    return Wrap(
      spacing: 6,
      runSpacing: 4,
      children: [
        for (final emoji in PostReactionBar.emojis)
          _button(
            context,
            _rows[emoji] ?? (emoji: emoji, count: 0, reactedByMe: false),
            full,
          ),
      ],
    );
  }

  Widget _button(BuildContext context, PostReaction row, bool full) {
    final selected = row.reactedByMe;
    final enabled = !_busy && (!full || selected);
    final action = selected
        ? socialLabel(context, 'undoReaction', '撤销回应', 'Remove reaction')
        : socialLabel(context, 'addReaction', '添加回应', 'Add reaction');
    final onTap = enabled ? () => _toggle(row) : null;
    final scheme = Theme.of(context).colorScheme;
    return Semantics(
      button: true,
      selected: selected,
      enabled: enabled,
      excludeSemantics: true,
      label: '$action ${row.emoji} · ${row.count}',
      onTap: onTap,
      child: TextButton(
        onPressed: onTap,
        style: TextButton.styleFrom(
          enableFeedback: false,
          minimumSize: const Size(48, 48),
          backgroundColor: selected
              ? scheme.secondaryContainer
              : scheme.surfaceContainerLow,
          foregroundColor: selected
              ? scheme.onSecondaryContainer
              : scheme.onSurface,
        ),
        child: Text(row.count == 0 ? row.emoji : '${row.emoji} ${row.count}'),
      ),
    );
  }
}
