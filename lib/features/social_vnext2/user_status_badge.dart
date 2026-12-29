import 'dart:async';

import 'package:flutter/material.dart';

import 'social_session.dart';

class UserStatusBadge extends StatefulWidget {
  const UserStatusBadge({
    super.key,
    required this.active,
    required this.source,
    required this.emoji,
    required this.text,
    required this.expiresAt,
    this.clock,
  });
  final SocialSession? active;
  final SocialSession source;
  final String emoji, text;
  final DateTime expiresAt;
  final DateTime Function()? clock;

  static const emojis = {'😊', '☕', '🎧', '💻', '📚', '🌙', '🎮', '💤'};

  @override
  State<UserStatusBadge> createState() => _UserStatusBadgeState();
}

class _UserStatusBadgeState extends State<UserStatusBadge>
    with WidgetsBindingObserver {
  Timer? _timer;
  bool _visible = false;

  @override
  void initState() {
    super.initState();
    if (socialVNext2Enabled) {
      WidgetsBinding.instance.addObserver(this);
      _schedule();
    }
  }

  @override
  void didUpdateWidget(UserStatusBadge oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (socialVNext2Enabled) _schedule();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) setState(_schedule);
  }

  void _schedule() {
    _timer?.cancel();
    final now = (widget.clock ?? DateTime.now)().toUtc();
    final left = widget.expiresAt.toUtc().difference(now);
    final text = widget.text.trim();
    _visible =
        canShowSocial(widget.active, widget.source) &&
        UserStatusBadge.emojis.contains(widget.emoji) &&
        text.isNotEmpty &&
        text.runes.length <= 40 &&
        left > Duration.zero &&
        left <= const Duration(days: 1);
    if (_visible) {
      _timer = Timer(left, () => setState(() => _visible = false));
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    if (socialVNext2Enabled) WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (!_visible) return const SizedBox.shrink();
    final scheme = Theme.of(context).colorScheme;
    final status = '${widget.emoji} ${widget.text.trim()}';
    final label = socialLabel(context, 'status', '用户状态', 'User status');
    return Semantics(
      label: '$label · $status',
      excludeSemantics: true,
      child: DecoratedBox(
        decoration: ShapeDecoration(
          shape: const StadiumBorder(),
          color: scheme.secondaryContainer,
        ),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
          child: Text(
            status,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: Theme.of(context).textTheme.labelMedium?.copyWith(
              color: scheme.onSecondaryContainer,
            ),
          ),
        ),
      ),
    );
  }
}
