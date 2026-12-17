import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/physics.dart';

import '../theme/tokens.dart';

class SpringSegmentOption<T> {
  const SpringSegmentOption({required this.value, required this.label});

  final T value;
  final String label;
}

/// Interruptible velocity-preserving spring segmented control (mirrors Nuxt SpringSegmentedControl).
class SpringSegmentedControl<T> extends StatefulWidget {
  const SpringSegmentedControl({
    super.key,
    required this.value,
    required this.options,
    required this.onChanged,
  });

  final T value;
  final List<SpringSegmentOption<T>> options;
  final ValueChanged<T> onChanged;

  @override
  State<SpringSegmentedControl<T>> createState() =>
      _SpringSegmentedControlState<T>();
}

class _SpringSegmentedControlState<T> extends State<SpringSegmentedControl<T>>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller;

  int get _selectedIndex {
    final idx = widget.options.indexWhere((o) => o.value == widget.value);
    return idx < 0 ? 0 : idx;
  }

  @override
  void initState() {
    super.initState();
    _controller = AnimationController.unbounded(
      vsync: this,
      value: _selectedIndex.toDouble(),
    );
  }

  @override
  void didUpdateWidget(covariant SpringSegmentedControl<T> oldWidget) {
    super.didUpdateWidget(oldWidget);
    final target = _selectedIndex.toDouble();
    if ((target - _controller.value).abs() < 0.0005) return;
    if (AppMotion.reduced(context)) {
      _controller.value = target;
      return;
    }
    final velocity = _controller.velocity;
    final spring = AppMotion.springOf(context);
    _controller.animateWith(
      SpringSimulation(spring, _controller.value, target, velocity),
    );
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final count = widget.options.length;
    if (count == 0) return const SizedBox.shrink();

    return Container(
      height: 38,
      padding: const EdgeInsets.all(3),
      decoration: BoxDecoration(
        color: scheme.onSurface.withValues(alpha: 0.05),
        borderRadius: BorderRadius.circular(999),
        border: Border.all(color: scheme.outlineVariant),
      ),
      child: LayoutBuilder(
        builder: (context, constraints) {
          final slotWidth = constraints.maxWidth / count;
          return Stack(
            children: [
              AnimatedBuilder(
                animation: _controller,
                builder: (context, _) {
                  final pos = _controller.value.clamp(
                    -0.08,
                    (count - 1) + 0.08,
                  );
                  return Transform.translate(
                    offset: Offset(pos * slotWidth, 0),
                    child: Container(
                      width: slotWidth,
                      height: double.infinity,
                      decoration: BoxDecoration(
                        color: scheme.surface,
                        borderRadius: BorderRadius.circular(999),
                        border: Border.all(
                          color: scheme.outlineVariant.withValues(alpha: 0.9),
                        ),
                      ),
                    ),
                  );
                },
              ),
              Row(
                children: [
                  for (final option in widget.options)
                    Expanded(
                      child: Semantics(
                        button: true,
                        selected: option.value == widget.value,
                        child: GestureDetector(
                          behavior: HitTestBehavior.opaque,
                          onTap: () {
                            if (option.value != widget.value) {
                              widget.onChanged(option.value);
                            }
                          },
                          child: Center(
                            child: Padding(
                              padding: const EdgeInsets.symmetric(horizontal: 8),
                              child: AnimatedDefaultTextStyle(
                                duration: AppMotion.fastOf(context),
                                style: TextStyle(
                                  fontSize: 13,
                                  fontWeight: FontWeight.w500,
                                  color: option.value == widget.value
                                      ? scheme.onSurface
                                      : scheme.onSurfaceVariant,
                                ),
                                child: Text(
                                  option.label,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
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
    );
  }
}

/// NumberFlow-style per-digit masked vertical drum roll with tabular numerals.
class SpringNumberRoll extends StatefulWidget {
  const SpringNumberRoll({
    super.key,
    required this.value,
    this.style,
  });

  final int value;
  final TextStyle? style;

  @override
  State<SpringNumberRoll> createState() => _SpringNumberRollState();
}

class _SpringNumberRollState extends State<SpringNumberRoll> {
  List<int> get _digits {
    final safe = widget.value < 0 ? 0 : widget.value;
    return safe.toString().split('').map(int.parse).toList(growable: false);
  }

  @override
  Widget build(BuildContext context) {
    final digits = _digits;
    final baseStyle = (widget.style ?? const TextStyle(fontSize: 28, fontWeight: FontWeight.w600))
        .copyWith(
          height: 1.15,
          fontFeatures: const [FontFeature.tabularFigures()],
        );
    final lineHeight = (baseStyle.fontSize ?? 28) * (baseStyle.height ?? 1.15);

    return Semantics(
      label: '${widget.value < 0 ? 0 : widget.value}',
      excludeSemantics: true,
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          for (var i = 0; i < digits.length; i++)
            _DigitDrum(
              key: ValueKey<int>(digits.length - 1 - i),
              digit: digits[i],
              staggerIndex: i,
              lineHeight: lineHeight,
              style: baseStyle,
            ),
        ],
      ),
    );
  }
}

class _DigitDrum extends StatefulWidget {
  const _DigitDrum({
    super.key,
    required this.digit,
    required this.staggerIndex,
    required this.lineHeight,
    required this.style,
  });

  final int digit;
  final int staggerIndex;
  final double lineHeight;
  final TextStyle style;

  @override
  State<_DigitDrum> createState() => _DigitDrumState();
}

class _DigitDrumState extends State<_DigitDrum>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller;

  @override
  void initState() {
    super.initState();
    _controller = AnimationController.unbounded(
      vsync: this,
      value: widget.digit.toDouble(),
    );
  }

  @override
  void didUpdateWidget(covariant _DigitDrum oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.digit == widget.digit) return;
    final target = widget.digit.toDouble();
    if (AppMotion.reduced(context)) {
      _controller.value = target;
      return;
    }
    final baseSpring = AppMotion.springOf(context);
    final staggered = SpringDescription(
      mass: baseSpring.mass + widget.staggerIndex * 0.06,
      stiffness: baseSpring.stiffness,
      damping: baseSpring.damping,
    );
    _controller.animateWith(
      SpringSimulation(staggered, _controller.value, target, _controller.velocity),
    );
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return ShaderMask(
      shaderCallback: (bounds) => const LinearGradient(
        begin: Alignment.topCenter,
        end: Alignment.bottomCenter,
        colors: [
          Colors.transparent,
          Colors.black,
          Colors.black,
          Colors.transparent,
        ],
        stops: [0.0, 0.16, 0.84, 1.0],
      ).createShader(bounds),
      blendMode: BlendMode.dstIn,
      child: SizedBox(
        height: widget.lineHeight,
        child: ClipRect(
          child: Stack(
            clipBehavior: Clip.none,
            alignment: Alignment.topCenter,
            children: [
              // Intrinsic tabular-figure width sizer so _DigitDrum always has finite width in Rows.
              ExcludeSemantics(
                child: Opacity(
                  opacity: 0,
                  child: SizedBox(
                    height: widget.lineHeight,
                    child: Center(child: Text('8', style: widget.style)),
                  ),
                ),
              ),
              Positioned(
                top: 0,
                left: 0,
                right: 0,
                child: AnimatedBuilder(
                  animation: _controller,
                  builder: (context, child) {
                    final offsetY = -_controller.value * widget.lineHeight;
                    return Transform.translate(
                      offset: Offset(0, offsetY),
                      child: child,
                    );
                  },
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      for (var d = 0; d <= 9; d++)
                        SizedBox(
                          height: widget.lineHeight,
                          child: Center(
                            child: Text('$d', style: widget.style),
                          ),
                        ),
                    ],
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

enum SpringButtonPhase { idle, loading, done }

/// Tactile press-spring button with fluid width morph and live stroke-draw checkmark.
class SpringStatefulButton extends StatefulWidget {
  const SpringStatefulButton({
    super.key,
    required this.phase,
    required this.idleLabel,
    required this.loadingLabel,
    required this.doneLabel,
    required this.onPressed,
    this.idleIcon,
    this.primary = false,
    this.disabled = false,
  });

  final SpringButtonPhase phase;
  final String idleLabel;
  final String loadingLabel;
  final String doneLabel;
  final VoidCallback? onPressed;
  final IconData? idleIcon;
  final bool primary;
  final bool disabled;

  @override
  State<SpringStatefulButton> createState() => _SpringStatefulButtonState();
}

class _SpringStatefulButtonState extends State<SpringStatefulButton>
    with TickerProviderStateMixin {
  late final AnimationController _pressController;
  late final AnimationController _checkController;

  @override
  void initState() {
    super.initState();
    _pressController = AnimationController.unbounded(vsync: this, value: 1.0);
    _checkController = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 280),
      value: widget.phase == SpringButtonPhase.done ? 1.0 : 0.0,
    );
  }

  @override
  void didUpdateWidget(covariant SpringStatefulButton oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.phase == SpringButtonPhase.done &&
        oldWidget.phase != SpringButtonPhase.done) {
      if (AppMotion.reduced(context)) {
        _checkController.value = 1.0;
      } else {
        _checkController.forward(from: 0.0);
      }
    } else if (widget.phase != SpringButtonPhase.done) {
      _checkController.value = 0.0;
    }
  }

  @override
  void dispose() {
    _pressController.dispose();
    _checkController.dispose();
    super.dispose();
  }

  void _animateScale(double target) {
    if (AppMotion.reduced(context)) {
      _pressController.value = 1.0;
      return;
    }
    final spring = target < 1.0
        ? const SpringDescription(mass: 0.7, stiffness: 580, damping: 32)
        : AppMotion.springOf(context);
    _pressController.animateWith(
      SpringSimulation(
        spring,
        _pressController.value,
        target,
        _pressController.velocity,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final fg = widget.primary ? scheme.surface : scheme.onSurface;
    final bg = widget.primary ? scheme.onSurface : scheme.surface;
    final enabled = !widget.disabled && widget.onPressed != null;

    Widget content;
    switch (widget.phase) {
      case SpringButtonPhase.idle:
        content = Row(
          key: const ValueKey('idle'),
          mainAxisSize: MainAxisSize.min,
          children: [
            if (widget.idleIcon != null) ...[
              Icon(widget.idleIcon, size: 15, color: fg.withValues(alpha: 0.8)),
              const SizedBox(width: 6),
            ],
            Text(
              widget.idleLabel,
              style: TextStyle(fontSize: 13, fontWeight: FontWeight.w500, color: fg),
            ),
          ],
        );
      case SpringButtonPhase.loading:
        content = Row(
          key: const ValueKey('loading'),
          mainAxisSize: MainAxisSize.min,
          children: [
            SizedBox(
              width: 14,
              height: 14,
              child: CircularProgressIndicator(
                strokeWidth: 1.8,
                color: fg,
              ),
            ),
            const SizedBox(width: 7),
            Text(
              widget.loadingLabel,
              style: TextStyle(fontSize: 13, fontWeight: FontWeight.w500, color: fg),
            ),
          ],
        );
      case SpringButtonPhase.done:
        content = Row(
          key: const ValueKey('done'),
          mainAxisSize: MainAxisSize.min,
          children: [
            SizedBox(
              width: 15,
              height: 15,
              child: AnimatedBuilder(
                animation: _checkController,
                builder: (context, _) => CustomPaint(
                  painter: _CheckStrokePainter(
                    progress: _checkController.value,
                    color: fg,
                  ),
                ),
              ),
            ),
            const SizedBox(width: 6),
            Text(
              widget.doneLabel,
              style: TextStyle(fontSize: 13, fontWeight: FontWeight.w500, color: fg),
            ),
          ],
        );
    }

    return AnimatedBuilder(
      animation: _pressController,
      builder: (context, child) => Transform.scale(
        scale: _pressController.value.clamp(0.92, 1.04),
        child: child,
      ),
      child: Opacity(
        opacity: enabled ? 1.0 : 0.5,
        child: GestureDetector(
          onTapDown: enabled ? (_) => _animateScale(0.965) : null,
          onTapUp: enabled ? (_) => _animateScale(1.0) : null,
          onTapCancel: enabled ? () => _animateScale(1.0) : null,
          onTap: enabled ? widget.onPressed : null,
          child: Container(
            height: 36,
            padding: const EdgeInsets.symmetric(horizontal: 14),
            decoration: BoxDecoration(
              color: bg,
              borderRadius: BorderRadius.circular(8),
              border: widget.primary
                  ? null
                  : Border.all(color: scheme.outlineVariant),
            ),
            child: Builder(
              builder: (context) {
                final inner = Center(
                  widthFactor: 1.0,
                  child: AnimatedSwitcher(
                    duration: AppMotion.fastOf(context),
                    switchInCurve: AppMotion.curveOf(context),
                    switchOutCurve: Curves.easeOut,
                    transitionBuilder: (child, anim) => FadeTransition(
                      opacity: anim,
                      child: ScaleTransition(
                        scale: Tween<double>(begin: 0.94, end: 1.0).animate(anim),
                        child: child,
                      ),
                    ),
                    child: content,
                  ),
                );
                if (AppMotion.reduced(context)) return inner;
                return AnimatedSize(
                  duration: AppMotion.baseOf(context),
                  curve: AppMotion.curveOf(context),
                  child: inner,
                );
              },
            ),
          ),
        ),
      ),
    );
  }
}

class _CheckStrokePainter extends CustomPainter {
  const _CheckStrokePainter({required this.progress, required this.color});

  final double progress;
  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    if (progress <= 0) return;
    final path = Path()
      ..moveTo(size.width * 0.2, size.height * 0.54)
      ..lineTo(size.width * 0.42, size.height * 0.74)
      ..lineTo(size.width * 0.82, size.height * 0.28);
    final metrics = path.computeMetrics().toList();
    if (metrics.isEmpty) return;
    final metric = metrics.first;
    final drawn = metric.extractPath(0, metric.length * progress.clamp(0.0, 1.0));
    final paint = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 2.0
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;
    canvas.drawPath(drawn, paint);
  }

  @override
  bool shouldRepaint(covariant _CheckStrokePainter oldDelegate) =>
      oldDelegate.progress != progress || oldDelegate.color != color;
}

/// Interruptible velocity-preserving spring FAQ accordion item (no outer card).
class SpringAccordionItem extends StatefulWidget {
  const SpringAccordionItem({
    super.key,
    required this.question,
    required this.answer,
    required this.open,
    required this.onToggle,
  });

  final String question;
  final String answer;
  final bool open;
  final VoidCallback onToggle;

  @override
  State<SpringAccordionItem> createState() => _SpringAccordionItemState();
}

class _SpringAccordionItemState extends State<SpringAccordionItem>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller;

  @override
  void initState() {
    super.initState();
    _controller = AnimationController.unbounded(
      vsync: this,
      value: widget.open ? 1.0 : 0.0,
    );
  }

  @override
  void didUpdateWidget(covariant SpringAccordionItem oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.open == widget.open) return;
    final target = widget.open ? 1.0 : 0.0;
    if (AppMotion.reduced(context)) {
      _controller.value = target;
      return;
    }
    _controller.animateWith(
      SpringSimulation(
        AppMotion.springOf(context),
        _controller.value,
        target,
        _controller.velocity,
      ),
    );
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Semantics(
          button: true,
          expanded: widget.open,
          child: InkWell(
            onTap: widget.onToggle,
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 16),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      widget.question,
                      style: TextStyle(
                        fontSize: 14,
                        fontWeight: FontWeight.w500,
                        color: scheme.onSurface,
                      ),
                    ),
                  ),
                  const SizedBox(width: 12),
                  AnimatedBuilder(
                    animation: _controller,
                    builder: (context, child) => Transform.rotate(
                      angle: _controller.value.clamp(0.0, 1.0) * math.pi,
                      child: child,
                    ),
                    child: Icon(
                      Icons.keyboard_arrow_down_rounded,
                      size: 18,
                      color: scheme.onSurfaceVariant,
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
        AnimatedBuilder(
          animation: _controller,
          builder: (context, child) {
            final p = _controller.value.clamp(0.0, 1.0);
            if (p <= 0.001 && !widget.open) {
              return const SizedBox.shrink();
            }
            return ClipRect(
              child: Align(
                alignment: Alignment.topLeft,
                heightFactor: p,
                child: Opacity(
                  opacity: p,
                  child: Transform.translate(
                    offset: Offset(0, (1 - p) * -6),
                    child: child,
                  ),
                ),
              ),
            );
          },
          child: Padding(
            padding: const EdgeInsets.only(bottom: 18, right: 24),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 640),
              child: Text(
                widget.answer,
                style: TextStyle(
                  fontSize: 13.5,
                  height: 1.6,
                  color: scheme.onSurfaceVariant,
                ),
              ),
            ),
          ),
        ),
      ],
    );
  }
}

class ProCompareRowData {
  const ProCompareRowData({
    required this.label,
    required this.free,
    required this.byok,
    required this.pro,
  });

  final String label;
  final String free;
  final String byok;
  final String pro;
}

class ProCompareGroupData {
  const ProCompareGroupData({required this.label, required this.rows});

  final String label;
  final List<ProCompareRowData> rows;
}

/// Dual-axis magnetic hairline comparison table (sliding spring column slab + row hover highlight).
class ProComparisonTable extends StatefulWidget {
  const ProComparisonTable({
    super.key,
    required this.featureHeader,
    required this.columnHeaders,
    required this.groups,
  });

  final String featureHeader;
  final List<String> columnHeaders; // [Free, BYOK, Pro]
  final List<ProCompareGroupData> groups;

  @override
  State<ProComparisonTable> createState() => _ProComparisonTableState();
}

class _ProComparisonTableState extends State<ProComparisonTable>
    with SingleTickerProviderStateMixin {
  int _activeCol = 1; // Default locked on BYOK
  int? _hoveredRow;
  late final AnimationController _colController;

  @override
  void initState() {
    super.initState();
    _colController = AnimationController.unbounded(vsync: this, value: 1.0);
  }

  void _selectCol(int idx) {
    if (idx == _activeCol) return;
    setState(() => _activeCol = idx);
    if (AppMotion.reduced(context)) {
      _colController.value = idx.toDouble();
      return;
    }
    _colController.animateWith(
      SpringSimulation(
        AppMotion.springOf(context),
        _colController.value,
        idx.toDouble(),
        _colController.velocity,
      ),
    );
  }

  @override
  void dispose() {
    _colController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final borderColor = scheme.outlineVariant;

    return Container(
      decoration: BoxDecoration(
        color: scheme.surface,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: borderColor),
      ),
      clipBehavior: Clip.antiAlias,
      child: LayoutBuilder(
        builder: (context, outerConstraints) {
          final tableWidth = math.max(outerConstraints.maxWidth, 620.0);
          final featureColW = tableWidth * 0.34;
          final planColW = (tableWidth - featureColW) / 3.0;
          var flatRowIndex = 0;

          return SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: SizedBox(
              width: tableWidth,
              child: Stack(
                children: [
                  // Magnetic sliding column highlight slab
                  Positioned.fill(
                    child: AnimatedBuilder(
                      animation: _colController,
                      builder: (context, _) {
                        final left =
                            featureColW +
                            _colController.value.clamp(-0.08, 2.08) * planColW;
                        return Stack(
                          children: [
                            Positioned(
                              top: 0,
                              bottom: 0,
                              left: left,
                              width: planColW,
                              child: IgnorePointer(
                                child: DecoratedBox(
                                  decoration: BoxDecoration(
                                    color: scheme.onSurface.withValues(
                                      alpha: 0.04,
                                    ),
                                    border: Border.symmetric(
                                      vertical: BorderSide(
                                        color: scheme.onSurface.withValues(
                                          alpha: 0.09,
                                        ),
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                            ),
                          ],
                        );
                      },
                    ),
                  ),
                  Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      // Header row
                      Container(
                        decoration: BoxDecoration(
                          border: Border(bottom: BorderSide(color: borderColor)),
                        ),
                        child: Row(
                          children: [
                            SizedBox(
                              width: featureColW,
                              child: Padding(
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 16,
                                  vertical: 13,
                                ),
                                child: Text(
                                  widget.featureHeader,
                                  style: TextStyle(
                                    fontSize: 12,
                                    fontWeight: FontWeight.w500,
                                    color: scheme.onSurfaceVariant,
                                  ),
                                ),
                              ),
                            ),
                            for (var c = 0; c < 3; c++)
                              SizedBox(
                                width: planColW,
                                child: Semantics(
                                  button: true,
                                  selected: _activeCol == c,
                                  child: InkWell(
                                    onTap: () => _selectCol(c),
                                    child: Padding(
                                      padding: const EdgeInsets.symmetric(
                                        horizontal: 14,
                                        vertical: 13,
                                      ),
                                      child: Text(
                                        widget.columnHeaders[c],
                                        style: TextStyle(
                                          fontSize: 12,
                                          fontWeight: _activeCol == c
                                              ? FontWeight.w600
                                              : FontWeight.w500,
                                          color: _activeCol == c
                                              ? scheme.onSurface
                                              : scheme.onSurfaceVariant,
                                        ),
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                          ],
                        ),
                      ),
                      for (final group in widget.groups) ...[
                        Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 16,
                            vertical: 9,
                          ),
                          decoration: BoxDecoration(
                            color: scheme.onSurface.withValues(alpha: 0.025),
                            border: Border(
                              bottom: BorderSide(color: borderColor),
                            ),
                          ),
                          child: Text(
                            group.label,
                            style: TextStyle(
                              fontSize: 12,
                              fontWeight: FontWeight.w500,
                              letterSpacing: 0.25,
                              color: scheme.onSurfaceVariant,
                            ),
                          ),
                        ),
                        for (final row in group.rows)
                          Builder(
                            builder: (context) {
                              final rowIdx = flatRowIndex++;
                              final hovered = _hoveredRow == rowIdx;
                              final values = [row.free, row.byok, row.pro];
                              return MouseRegion(
                                onEnter: (_) =>
                                    setState(() => _hoveredRow = rowIdx),
                                onExit: (_) {
                                  if (_hoveredRow == rowIdx) {
                                    setState(() => _hoveredRow = null);
                                  }
                                },
                                child: AnimatedContainer(
                                  duration: AppMotion.fastOf(context),
                                  curve: AppMotion.curveOf(context),
                                  decoration: BoxDecoration(
                                    color: hovered
                                        ? scheme.onSurface.withValues(
                                            alpha: 0.035,
                                          )
                                        : Colors.transparent,
                                    border: Border(
                                      bottom: BorderSide(
                                        color: borderColor.withValues(
                                          alpha: 0.75,
                                        ),
                                      ),
                                    ),
                                  ),
                                  child: Row(
                                    children: [
                                      SizedBox(
                                        width: featureColW,
                                        child: Padding(
                                          padding: const EdgeInsets.symmetric(
                                            horizontal: 16,
                                            vertical: 13,
                                          ),
                                          child: Text(
                                            row.label,
                                            style: TextStyle(
                                              fontSize: 13,
                                              fontWeight: FontWeight.w500,
                                              color: scheme.onSurface,
                                            ),
                                          ),
                                        ),
                                      ),
                                      for (var c = 0; c < 3; c++)
                                        SizedBox(
                                          width: planColW,
                                          child: Padding(
                                            padding: const EdgeInsets.symmetric(
                                              horizontal: 14,
                                              vertical: 13,
                                            ),
                                            child: Text(
                                              values[c],
                                              style: TextStyle(
                                                fontSize: 13,
                                                fontFeatures: const [
                                                  FontFeature.tabularFigures(),
                                                ],
                                                fontWeight: _activeCol == c
                                                    ? FontWeight.w500
                                                    : FontWeight.w400,
                                                color: _activeCol == c
                                                    ? scheme.onSurface
                                                    : scheme.onSurfaceVariant,
                                              ),
                                            ),
                                          ),
                                        ),
                                    ],
                                  ),
                                ),
                              );
                            },
                          ),
                      ],
                    ],
                  ),
                ],
              ),
            ),
          );
        },
      ),
    );
  }
}
