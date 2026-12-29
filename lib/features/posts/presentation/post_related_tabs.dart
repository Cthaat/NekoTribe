part of 'post_detail_screen.dart';

class _RelatedTabsDelegate extends SliverPersistentHeaderDelegate {
  _RelatedTabsDelegate({
    required this.showRetweets,
    required this.repliesLabel,
    required this.repostsLabel,
    required this.onSelect,
  });

  final bool showRetweets;
  final String repliesLabel;
  final String repostsLabel;
  final void Function({required bool retweets}) onSelect;

  @override
  double get minExtent => 60;

  @override
  double get maxExtent => 60;

  @override
  Widget build(
    BuildContext context,
    double shrinkOffset,
    bool overlapsContent,
  ) {
    return LiquidGlassSurface(
      preset: LiquidGlassPreset.stickyHeader,
      borderRadius: BorderRadius.zero,
      padding: const EdgeInsets.fromLTRB(16, 10, 16, 8),
      child: _RelatedTactileTabs(
        showRetweets: showRetweets,
        repliesLabel: repliesLabel,
        repostsLabel: repostsLabel,
        onSelect: onSelect,
      ),
    );
  }

  @override
  bool shouldRebuild(covariant _RelatedTabsDelegate oldDelegate) =>
      oldDelegate.showRetweets != showRetweets ||
      oldDelegate.repliesLabel != repliesLabel ||
      oldDelegate.repostsLabel != repostsLabel;
}

class _RelatedTactileTabs extends StatefulWidget {
  const _RelatedTactileTabs({
    required this.showRetweets,
    required this.repliesLabel,
    required this.repostsLabel,
    required this.onSelect,
  });

  final bool showRetweets;
  final String repliesLabel;
  final String repostsLabel;
  final void Function({required bool retweets}) onSelect;

  @override
  State<_RelatedTactileTabs> createState() => _RelatedTactileTabsState();
}

class _RelatedTactileTabsState extends State<_RelatedTactileTabs>
    with TickerProviderStateMixin {
  int get _selected => widget.showRetweets ? 1 : 0;
  late final AnimationController _position;
  late final AnimationController _hoverPosition;
  int? _dragIndex;
  int? _hoverIndex;
  bool _reduced = false;

  @override
  void initState() {
    super.initState();
    _position = AnimationController.unbounded(
      vsync: this,
      value: _selected.toDouble(),
    );
    _hoverPosition = AnimationController.unbounded(
      vsync: this,
      value: _selected.toDouble(),
    );
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _reduced = AppMotion.reduced(context);
    if (_reduced) {
      _position.value = _selected.toDouble();
    }
  }

  @override
  void didUpdateWidget(covariant _RelatedTactileTabs oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.showRetweets != widget.showRetweets) {
      _dragIndex = null;
      _spring(_position, _selected.toDouble(), AppMotion.liquidSnapSpring);
    }
  }

  @override
  void dispose() {
    _position.dispose();
    _hoverPosition.dispose();
    super.dispose();
  }

  void _spring(
    AnimationController c,
    double target,
    SpringDescription spring, [
    double velocity = 0,
  ]) {
    if (_reduced || (c.value == target && velocity == 0)) {
      c.value = target;
    } else {
      c.animateWith(
        SpringSimulation(spring, c.value, target, velocity, snapToEnd: true),
      );
    }
  }

  void _track(double raw) {
    final edge = raw.clamp(0.0, 1.0);
    final extra = raw - edge;
    final next = _reduced
        ? edge
        : edge + extra.sign * 0.22 * (1 - math.exp(-extra.abs() / 0.22));
    final idx = next.round().clamp(0, 1);
    if (idx != (_dragIndex ?? _selected)) {
      HapticFeedback.selectionClick();
    }
    _dragIndex = idx;
    _position.value = next;
  }

  void _release([double velocity = 0, bool cancel = false]) {
    if (_dragIndex == null) return;
    final next = cancel
        ? _selected
        : (_position.value + 0.08 * velocity).round().clamp(0, 1);
    if (!cancel && next != _dragIndex) HapticFeedback.selectionClick();
    _dragIndex = null;
    _spring(_position, next.toDouble(), AppMotion.liquidSnapSpring, velocity);
    if (!cancel) {
      widget.onSelect(retweets: next == 1);
    }
  }

  void _setHover(int? idx) {
    if (!mounted || _hoverIndex == idx) return;
    final wasNull = _hoverIndex == null;
    setState(() => _hoverIndex = idx);
    if (idx != null) {
      if (wasNull || _reduced) {
        _hoverPosition.value = idx.toDouble();
      } else {
        _spring(
          _hoverPosition,
          idx.toDouble(),
          AppMotion.dampedSpring,
          _hoverPosition.velocity,
        );
      }
    }
  }

  Widget _buildTabChip(
    BuildContext context,
    String label,
    int idx,
    double width,
  ) {
    final scheme = Theme.of(context).colorScheme;
    final retweets = idx == 1;
    final selected = retweets == widget.showRetweets;
    final weight = (1 - (_position.value - idx).abs()).clamp(0.0, 1.0);
    final caption = SizedBox(
      width: width,
      height: 34,
      child: Center(
        child: Text(
          label,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: TextStyle(
            fontSize: 13.5,
            fontWeight: weight >= 0.5 ? FontWeight.w600 : FontWeight.w500,
            color: Color.lerp(
              scheme.onSurfaceVariant,
              scheme.onPrimary,
              weight,
            ),
          ),
        ),
      ),
    );
    return MouseRegion(
      cursor: SystemMouseCursors.click,
      onEnter: (_) => _setHover(idx),
      onExit: (_) {
        if (_hoverIndex == idx) _setHover(null);
      },
      child: ChoiceChip(
        showCheckmark: false,
        materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
        visualDensity: VisualDensity.compact,
        elevation: 0,
        pressElevation: 0,
        surfaceTintColor: Colors.transparent,
        backgroundColor: Colors.transparent,
        selectedColor: Colors.transparent,
        side: BorderSide.none,
        shape: const StadiumBorder(),
        padding: EdgeInsets.zero,
        labelPadding: EdgeInsets.zero,
        selected: selected,
        onSelected: (_) {
          if (selected) return;
          HapticFeedback.selectionClick();
          widget.onSelect(retweets: retweets);
        },
        label: caption,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final isDark = theme.brightness == Brightness.dark;

    return DecoratedBox(
      decoration: BoxDecoration(
        color: Colors.black.withValues(alpha: isDark ? 0.22 : 0.06),
        borderRadius: BorderRadius.circular(AppRadius.pill),
        border: Border.all(
          color: isDark
              ? Colors.white.withValues(alpha: 0.08)
              : const Color(0x140F172A),
          width: 1,
        ),
      ),
      child: Padding(
        padding: const EdgeInsets.all(4),
        child: SizedBox(
          height: 34,
          child: LayoutBuilder(
            builder: (context, bounds) {
              final width = bounds.maxWidth / 2;
              if (width <= 0) return const SizedBox.shrink();
              final rtl = Directionality.of(context) == TextDirection.rtl;
              double slot(double dx) =>
                  (rtl ? bounds.maxWidth - dx : dx) / width - 0.5;
              return GestureDetector(
                excludeFromSemantics: true,
                onHorizontalDragStart: (e) => _track(slot(e.localPosition.dx)),
                onHorizontalDragUpdate: (e) => _track(slot(e.localPosition.dx)),
                onHorizontalDragEnd: (e) =>
                    _release((rtl ? -1 : 1) * (e.primaryVelocity ?? 0) / width),
                onHorizontalDragCancel: () => _release(0, true),
                child: AnimatedBuilder(
                  animation: Listenable.merge([_position, _hoverPosition]),
                  builder: (context, _) {
                    final showHover =
                        _hoverIndex != null &&
                        !_reduced &&
                        _dragIndex == null &&
                        _hoverIndex != _selected;
                    return Stack(
                      clipBehavior: Clip.none,
                      fit: StackFit.expand,
                      children: [
                        if (showHover)
                          PositionedDirectional(
                            key: const ValueKey('related-tabs-hover-pill'),
                            start: width * _hoverPosition.value,
                            top: 0,
                            bottom: 0,
                            width: width,
                            child: DecoratedBox(
                              decoration: BoxDecoration(
                                color: scheme.onSurface.withValues(
                                  alpha: isDark ? 0.08 : 0.055,
                                ),
                                borderRadius: BorderRadius.circular(
                                  AppRadius.pill,
                                ),
                              ),
                            ),
                          ),
                        PositionedDirectional(
                          start: width * _position.value,
                          top: 0,
                          bottom: 0,
                          width: width,
                          child: DecoratedBox(
                            decoration: BoxDecoration(
                              color: scheme.primary,
                              borderRadius: BorderRadius.circular(
                                AppRadius.pill,
                              ),
                            ),
                          ),
                        ),
                        Row(
                          children: [
                            Expanded(
                              child: _buildTabChip(
                                context,
                                widget.repliesLabel,
                                0,
                                width,
                              ),
                            ),
                            Expanded(
                              child: _buildTabChip(
                                context,
                                widget.repostsLabel,
                                1,
                                width,
                              ),
                            ),
                          ],
                        ),
                      ],
                    );
                  },
                ),
              );
            },
          ),
        ),
      ),
    );
  }
}
