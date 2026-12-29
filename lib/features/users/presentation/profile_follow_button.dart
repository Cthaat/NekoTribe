part of 'profile_screen.dart';

class _FollowButton extends StatefulWidget {
  const _FollowButton({
    required this.isFollowing,
    required this.followLabel,
    required this.followingLabel,
    required this.unfollowLabel,
    required this.onTap,
  });

  final bool isFollowing;
  final String followLabel;
  final String followingLabel;
  final String unfollowLabel;
  final VoidCallback? onTap;

  @override
  State<_FollowButton> createState() => _FollowButtonState();
}

class _FollowButtonState extends State<_FollowButton> {
  bool _hovered = false;

  void _handleTap() {
    if (!kIsWeb &&
        (defaultTargetPlatform == TargetPlatform.iOS ||
            defaultTargetPlatform == TargetPlatform.android)) {
      HapticFeedback.lightImpact();
    }
    widget.onTap?.call();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final showUnfollow = widget.isFollowing && _hovered;

    return MouseRegion(
      onEnter: (_) => setState(() => _hovered = true),
      onExit: (_) => setState(() => _hovered = false),
      child: SpringPop(
        value: widget.isFollowing,
        from: .94,
        child: Builder(
          builder: (context) {
            final button = widget.isFollowing
                ? FilledButton.tonal(
                    onPressed: widget.onTap == null ? null : _handleTap,
                    style: FilledButton.styleFrom(
                      shape: const StadiumBorder(),
                      elevation: 0,
                      foregroundColor: showUnfollow
                          ? scheme.error
                          : scheme.onSurface,
                      backgroundColor: showUnfollow
                          ? scheme.error.withValues(alpha: 0.10)
                          : scheme.surfaceContainer,
                      padding: const EdgeInsets.symmetric(
                        horizontal: 18,
                        vertical: 10,
                      ),
                    ),
                    child: Text(
                      showUnfollow
                          ? widget.unfollowLabel
                          : widget.followingLabel,
                      style: const TextStyle(fontWeight: FontWeight.w600),
                    ),
                  )
                : FilledButton(
                    onPressed: widget.onTap == null ? null : _handleTap,
                    style: FilledButton.styleFrom(
                      shape: const StadiumBorder(),
                      elevation: 0,
                      padding: const EdgeInsets.symmetric(
                        horizontal: 20,
                        vertical: 10,
                      ),
                    ),
                    child: Text(
                      widget.followLabel,
                      style: const TextStyle(fontWeight: FontWeight.w600),
                    ),
                  );
            if (AppMotion.reduced(context)) return button;
            return AnimatedSize(
              duration: AppMotion.baseOf(context),
              curve: AppMotion.curveOf(context),
              child: button,
            );
          },
        ),
      ),
    );
  }
}
