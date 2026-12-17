import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/physics.dart';
import 'package:flutter/services.dart';

import '../../theme/tokens.dart';
import '../glass/liquid_glass_surface.dart';
import '../glass/liquid_glass_tokens.dart';

/// Scrollable variable-width tactile tab bar with gliding hover pill,
/// press-and-drag scrubbing across tabs, velocity snap, and 1:1 TabController sync.
class TactileScrollableTabBar extends StatefulWidget {
  const TactileScrollableTabBar({
    super.key,
    required this.controller,
    required this.labels,
    this.height = 38,
    this.padding = const EdgeInsets.fromLTRB(16, 4, 16, 8),
  });

  final TabController controller;
  final List<String> labels;
  final double height;
  final EdgeInsetsGeometry padding;

  @override
  State<TactileScrollableTabBar> createState() =>
      _TactileScrollableTabBarState();
}

class _TactileScrollableTabBarState extends State<TactileScrollableTabBar>
    with TickerProviderStateMixin {
  final ScrollController _scrollController = ScrollController();
  final GlobalKey _trackKey = GlobalKey();
  late List<GlobalKey> _tabKeys = _buildKeys(widget.labels.length);
  List<({double left, double width})> _rects = const [];

  late final AnimationController _position;
  late final AnimationController _hoverPosition;

  int? _dragIndex;
  int? _hoverIndex;
  Duration? _lastSample;
  double _velocity = 0;
  bool _reduced = false;
  SpringDescription _springDesc = MotionFeelTheme.silky.spring;
  Duration _glideDuration = MotionFeelTheme.silky.base;
  Curve _glideCurve = MotionFeelTheme.silky.curve;
  bool _measureScheduled = false;

  static List<GlobalKey> _buildKeys(int count) =>
      List<GlobalKey>.generate(count, (_) => GlobalKey(), growable: false);

  @override
  void initState() {
    super.initState();
    _position = AnimationController.unbounded(
      vsync: this,
      value: widget.controller.index.toDouble(),
    );
    _hoverPosition = AnimationController.unbounded(vsync: this, value: 0);
    widget.controller.animation?.addListener(_onTabAnimation);
    widget.controller.addListener(_onControllerChange);
    _scheduleMeasure();
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _reduced = AppMotion.reduced(context);
    _springDesc = AppMotion.springOf(context);
    _glideDuration = AppMotion.baseOf(context);
    _glideCurve = AppMotion.curveOf(context);
    if (_reduced) {
      _position.value = widget.controller.index.toDouble();
    }
  }

  @override
  void didUpdateWidget(covariant TactileScrollableTabBar oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != widget.controller) {
      oldWidget.controller.animation?.removeListener(_onTabAnimation);
      oldWidget.controller.removeListener(_onControllerChange);
      widget.controller.animation?.addListener(_onTabAnimation);
      widget.controller.addListener(_onControllerChange);
      _position.value = widget.controller.index.toDouble();
    }
    if (oldWidget.labels.length != widget.labels.length ||
        !_sameLabels(oldWidget.labels, widget.labels)) {
      _tabKeys = _buildKeys(widget.labels.length);
      _rects = const [];
      _hoverIndex = null;
      _scheduleMeasure();
    }
  }

  static bool _sameLabels(List<String> a, List<String> b) {
    if (a.length != b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i] != b[i]) return false;
    }
    return true;
  }

  @override
  void dispose() {
    widget.controller.animation?.removeListener(_onTabAnimation);
    widget.controller.removeListener(_onControllerChange);
    _scrollController.dispose();
    _position.dispose();
    _hoverPosition.dispose();
    super.dispose();
  }

  void _onControllerChange() {
    _scrollActiveTabIntoView(widget.controller.index);
    if (!widget.controller.indexIsChanging && _dragIndex == null) {
      _spring(_position, widget.controller.index.toDouble());
    }
  }

  void _onTabAnimation() {
    if (_dragIndex != null) return;
    final anim = widget.controller.animation;
    if (anim == null) return;
    _position.value = anim.value;
  }

  void _spring(
    AnimationController c,
    double target, [
    double velocity = 0,
  ]) {
    if (_reduced || (c.value == target && velocity == 0)) {
      c.value = target;
    } else {
      c.animateWith(
        SpringSimulation(
          _springDesc,
          c.value,
          target,
          velocity,
          snapToEnd: true,
        ),
      );
    }
  }

  void _scheduleMeasure() {
    if (_measureScheduled) return;
    _measureScheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _measureScheduled = false;
      if (mounted) _measureRects();
    });
  }

  void _measureRects() {
    final trackBox = _trackKey.currentContext?.findRenderObject() as RenderBox?;
    if (trackBox == null || !trackBox.hasSize) return;
    final next = <({double left, double width})>[];
    for (final key in _tabKeys) {
      final box = key.currentContext?.findRenderObject() as RenderBox?;
      if (box == null || !box.hasSize) return;
      final offset = box.localToGlobal(Offset.zero, ancestor: trackBox);
      next.add((left: offset.dx, width: box.size.width));
    }
    if (next.length != widget.labels.length) return;
    var changed = next.length != _rects.length;
    if (!changed) {
      for (var i = 0; i < next.length; i++) {
        if ((next[i].left - _rects[i].left).abs() > 0.5 ||
            (next[i].width - _rects[i].width).abs() > 0.5) {
          changed = true;
          break;
        }
      }
    }
    if (changed) {
      setState(() => _rects = next);
    }
  }

  void _scrollActiveTabIntoView(int index) {
    if (index < 0 || index >= _tabKeys.length) return;
    final ctx = _tabKeys[index].currentContext;
    if (ctx == null) return;
    Scrollable.ensureVisible(
      ctx,
      duration: _reduced ? Duration.zero : _glideDuration,
      curve: _glideCurve,
      alignment: 0.5,
    );
  }

  double _rawIndexFromDx(double dx) {
    if (_rects.length != widget.labels.length || _rects.isEmpty) {
      return widget.controller.index.toDouble();
    }
    final centers = [
      for (final r in _rects) r.left + r.width / 2,
    ];
    if (_rects.length == 1 || dx <= centers.first) {
      final w = math.max(_rects.first.width, 24.0);
      return (dx - centers.first) / w;
    }
    if (dx >= centers.last) {
      final w = math.max(_rects.last.width, 24.0);
      return (_rects.length - 1) + (dx - centers.last) / w;
    }
    for (var i = 0; i < centers.length - 1; i++) {
      final c0 = centers[i];
      final c1 = centers[i + 1];
      if (dx >= c0 && dx <= c1) {
        return i + (dx - c0) / math.max(c1 - c0, 1.0);
      }
    }
    return widget.controller.index.toDouble();
  }

  ({double left, double width}) _rectAtPosition(double pos) {
    if (_rects.isEmpty) return (left: 0, width: 0);
    if (_rects.length == 1) return _rects.first;
    final last = _rects.length - 1;
    if (pos <= 0) {
      final first = _rects.first;
      return (left: first.left + pos * first.width, width: first.width);
    }
    if (pos >= last) {
      final tail = _rects.last;
      return (left: tail.left + (pos - last) * tail.width, width: tail.width);
    }
    final i = pos.floor().clamp(0, last - 1);
    final t = pos - i;
    final a = _rects[i];
    final b = _rects[i + 1];
    return (
      left: a.left + (b.left - a.left) * t,
      width: a.width + (b.width - a.width) * t,
    );
  }

  void _trackDrag(double dx, Duration? stamp) {
    if (_rects.isEmpty) _measureRects();
    if (_rects.length != widget.labels.length || widget.labels.isEmpty) return;
    final raw = _rawIndexFromDx(dx);
    final last = widget.labels.length - 1;
    final edge = raw.clamp(0.0, last.toDouble());
    final extra = raw - edge;
    final next = _reduced
        ? edge
        : edge + extra.sign * 0.22 * (1 - math.exp(-extra.abs() / 0.22));
    final index = next.round().clamp(0, last);
    if (index != (_dragIndex ?? widget.controller.index)) {
      HapticFeedback.selectionClick();
    }
    if (stamp != null && _lastSample != null && stamp > _lastSample!) {
      final sec = (stamp - _lastSample!).inMicroseconds /
          Duration.microsecondsPerSecond;
      if (sec > 0) {
        _velocity = ((next - _position.value) / sec).clamp(-12.0, 12.0);
      }
    }
    _lastSample = stamp;
    if (_dragIndex == null) {
      setState(() {
        _dragIndex = index;
        _hoverIndex = null;
      });
    } else {
      _dragIndex = index;
    }
    _position.value = next;
  }

  void _releaseDrag([double pxVelocity = 0, bool cancel = false]) {
    if (_dragIndex == null) return;
    final last = widget.labels.length - 1;
    final approxWidth = _rects.isNotEmpty
        ? _rects[_dragIndex!.clamp(0, last)].width
        : 80.0;
    final unitVelocity =
        (pxVelocity != 0 ? pxVelocity / math.max(approxWidth, 24.0) : _velocity)
            .clamp(-12.0, 12.0);
    final next = cancel
        ? widget.controller.index
        : (_position.value + 0.08 * unitVelocity).round().clamp(0, last);
    if (!cancel && next != _dragIndex) HapticFeedback.selectionClick();
    setState(() => _dragIndex = null);
    _lastSample = null;
    _velocity = 0;
    _spring(_position, next.toDouble(), unitVelocity);
    if (!cancel && next != widget.controller.index) {
      widget.controller.animateTo(next);
    }
  }

  void _setHover(int? index) {
    if (!mounted || _hoverIndex == index) return;
    final wasNull = _hoverIndex == null;
    setState(() => _hoverIndex = index);
    if (index != null) {
      if (wasNull || _reduced) {
        _hoverPosition.value = index.toDouble();
      } else {
        _spring(_hoverPosition, index.toDouble(), _hoverPosition.velocity);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    if (widget.labels.isEmpty) return const SizedBox.shrink();
    _scheduleMeasure();
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final isDark = theme.brightness == Brightness.dark;
    final radius = BorderRadius.circular(AppRadius.pill);

    return Align(
      alignment: Alignment.centerLeft,
      child: SingleChildScrollView(
        controller: _scrollController,
        scrollDirection: Axis.horizontal,
        padding: widget.padding,
        child: Container(
          height: widget.height,
          padding: const EdgeInsets.all(3),
          decoration: BoxDecoration(
            color: social.surfaceSubtle,
            borderRadius: radius,
            border: Border.all(
              color: isDark
                  ? Colors.white.withValues(alpha: 0.08)
                  : const Color(0x140F172A),
              width: 1,
            ),
          ),
          child: GestureDetector(
            excludeFromSemantics: true,
            onHorizontalDragStart: (e) =>
                _trackDrag(e.localPosition.dx, e.sourceTimeStamp),
            onHorizontalDragUpdate: (e) =>
                _trackDrag(e.localPosition.dx, e.sourceTimeStamp),
            onHorizontalDragEnd: (e) => _releaseDrag(e.primaryVelocity ?? 0),
            onHorizontalDragCancel: () => _releaseDrag(0, true),
            child: AnimatedBuilder(
              animation: Listenable.merge([
                _position,
                _hoverPosition,
                widget.controller,
              ]),
              builder: (context, _) {
                final indicator = _rectAtPosition(_position.value);
                final hoverTarget = _hoverIndex;
                final showHover = hoverTarget != null &&
                    !_reduced &&
                    _dragIndex == null &&
                    hoverTarget != widget.controller.index &&
                    _rects.length == widget.labels.length;
                final hoverRect = showHover
                    ? _rectAtPosition(
                        _hoverPosition.value.clamp(
                          0.0,
                          math.max(0, _rects.length - 1).toDouble(),
                        ),
                      )
                    : null;

                return Stack(
                  key: _trackKey,
                  clipBehavior: Clip.none,
                  children: [
                    if (hoverRect != null && hoverRect.width > 0)
                      Positioned(
                        key: const ValueKey('tactile-tab-hover-pill'),
                        left: 0,
                        top: 0,
                        bottom: 0,
                        width: hoverRect.width,
                        child: Transform.translate(
                          offset: Offset(hoverRect.left, 0),
                          child: DecoratedBox(
                            decoration: BoxDecoration(
                              color: scheme.onSurface.withValues(
                                alpha: isDark ? 0.08 : 0.055,
                              ),
                              borderRadius: BorderRadius.circular(
                                (widget.height - 6) / 2,
                              ),
                            ),
                          ),
                        ),
                      ),
                    if (indicator.width > 0)
                      Positioned(
                        key: const ValueKey('tactile-tab-indicator'),
                        left: 0,
                        top: 0,
                        bottom: 0,
                        width: indicator.width,
                        child: Transform.translate(
                          offset: Offset(indicator.left, 0),
                          child: LiquidGlassSurface(
                            preset: LiquidGlassPreset.pillIndicator,
                            blurEnabled: false,
                            borderRadius: BorderRadius.circular(
                              (widget.height - 6) / 2,
                            ),
                            child: const SizedBox.expand(),
                          ),
                        ),
                      ),
                    Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        for (final (i, label) in widget.labels.indexed)
                          MouseRegion(
                            cursor: SystemMouseCursors.click,
                            onEnter: (_) => _setHover(i),
                            onExit: (_) {
                              if (_hoverIndex == i) _setHover(null);
                            },
                            child: Semantics(
                              selected: i == widget.controller.index,
                              button: true,
                              child: GestureDetector(
                                key: _tabKeys[i],
                                behavior: HitTestBehavior.opaque,
                                onTap: () {
                                  if (i != widget.controller.index) {
                                    HapticFeedback.selectionClick();
                                    widget.controller.animateTo(i);
                                  }
                                },
                                child: Container(
                                  height: widget.height - 6,
                                  alignment: Alignment.center,
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 14,
                                  ),
                                  child: Text(
                                    label,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: theme.textTheme.labelMedium?.copyWith(
                                      fontWeight:
                                          (_position.value - i).abs() < 0.5
                                          ? FontWeight.w600
                                          : FontWeight.w500,
                                      color: Color.lerp(
                                        scheme.onSurfaceVariant,
                                        scheme.onSurface,
                                        (1 - (_position.value - i).abs())
                                            .clamp(0.0, 1.0),
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                            ),
                          ),
                      ],
                    ),
                  ],
                );
              },
            ),
          ),
        ),
      ),
    );
  }
}
