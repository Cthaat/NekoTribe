import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/physics.dart';
import 'package:flutter/services.dart';

import '../../theme/tokens.dart';
import 'liquid_glass_surface.dart';
import 'liquid_glass_tokens.dart';

enum LiquidGlassMaterial { clear, tinted }

enum LiquidGlassControlSize {
  sm(height: 34, horizontalPadding: 14, fontSize: 13),
  md(height: 40, horizontalPadding: 18, fontSize: 14),
  lg(height: 48, horizontalPadding: 22, fontSize: 15);

  const LiquidGlassControlSize({
    required this.height,
    required this.horizontalPadding,
    required this.fontSize,
  });

  final double height;
  final double horizontalPadding;
  final double fontSize;
}

class LiquidGlassButton extends StatelessWidget {
  const LiquidGlassButton({
    super.key,
    required this.child,
    this.onPressed,
    this.material = LiquidGlassMaterial.clear,
    this.size = LiquidGlassControlSize.md,
    this.intensityOverride,
  });

  final Widget child;
  final VoidCallback? onPressed;
  final LiquidGlassMaterial material;
  final LiquidGlassControlSize size;
  final LiquidGlassIntensity? intensityOverride;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final dark = scheme.brightness == Brightness.dark;
    final enabled = onPressed != null;
    final radius = BorderRadius.circular(AppRadius.pill);

    final labelStyle =
        (theme.textTheme.labelLarge ?? const TextStyle()).copyWith(
          fontSize: size.fontSize,
          fontWeight: FontWeight.w600,
          color: material == LiquidGlassMaterial.tinted
              ? scheme.onPrimary
              : scheme.onSurface,
        );

    final inner = ConstrainedBox(
      constraints: BoxConstraints(minHeight: size.height),
      child: Padding(
        padding: EdgeInsets.symmetric(horizontal: size.horizontalPadding),
        child: Center(
          widthFactor: 1,
          child: DefaultTextStyle.merge(
            style: labelStyle,
            child: IconTheme.merge(
              data: IconThemeData(
                color: labelStyle.color,
                size: size.fontSize + 2,
              ),
              child: child,
            ),
          ),
        ),
      ),
    );

    final buttonSurface = material == LiquidGlassMaterial.tinted
        ? LiquidGlassSurface(
            preset: LiquidGlassPreset.floatingIsland,
            borderRadius: radius,
            interactive: enabled,
            onTap: onPressed,
            intensityOverride: intensityOverride,
            child: DecoratedBox(
              decoration: BoxDecoration(
                borderRadius: radius,
                color: scheme.primary.withValues(alpha: dark ? 0.84 : 0.90),
              ),
              child: inner,
            ),
          )
        : LiquidGlassSurface(
            preset: LiquidGlassPreset.floatingIsland,
            borderRadius: radius,
            interactive: enabled,
            onTap: onPressed,
            intensityOverride: intensityOverride,
            child: inner,
          );

    return Semantics(
      button: true,
      enabled: enabled,
      child: AnimatedOpacity(
        opacity: enabled ? 1.0 : 0.45,
        duration: AppMotion.resolve(context, AppMotion.fast),
        child: buttonSurface,
      ),
    );
  }
}

class LiquidGlassCard extends StatelessWidget {
  const LiquidGlassCard({
    super.key,
    required this.child,
    this.radius,
    this.padding = const EdgeInsets.all(16),
    this.interactive = false,
    this.onTap,
    this.intensityOverride,
  });

  final Widget child;
  final double? radius;
  final EdgeInsetsGeometry? padding;
  final bool interactive;
  final VoidCallback? onTap;
  final LiquidGlassIntensity? intensityOverride;

  @override
  Widget build(BuildContext context) {
    return LiquidGlassSurface(
      preset: LiquidGlassPreset.floatingIsland,
      borderRadius: BorderRadius.circular(radius ?? AppRadius.card),
      padding: padding,
      interactive: interactive,
      onTap: onTap,
      intensityOverride: intensityOverride,
      child: child,
    );
  }
}

class LiquidGlassBadge extends StatefulWidget {
  const LiquidGlassBadge({
    super.key,
    required this.label,
    this.dotColor,
    this.continuous = false,
    this.duration = const Duration(milliseconds: 2600),
    this.intensityOverride,
  });

  final String label;
  final Color? dotColor;
  final bool continuous;
  final Duration duration;
  final LiquidGlassIntensity? intensityOverride;

  @override
  State<LiquidGlassBadge> createState() => _LiquidGlassBadgeState();
}

class _LiquidGlassBadgeState extends State<LiquidGlassBadge>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller = AnimationController(
    vsync: this,
    duration: widget.duration,
  );
  bool _reduced = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _reduced = AppMotion.reduced(context);
    _syncAnimation();
  }

  @override
  void didUpdateWidget(covariant LiquidGlassBadge oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.duration != widget.duration) {
      _controller.duration = widget.duration;
    }
    if (oldWidget.continuous != widget.continuous ||
        oldWidget.label != widget.label) {
      _syncAnimation();
    }
  }

  void _syncAnimation() {
    if (_reduced) {
      _controller.stop();
      _controller.value = 0;
      return;
    }
    if (widget.continuous) {
      if (!_controller.isAnimating) {
        _controller.repeat();
      }
    } else if (!_controller.isAnimating && _controller.value == 0) {
      _controller.forward(from: 0);
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final dark = scheme.brightness == Brightness.dark;
    final radius = BorderRadius.circular(AppRadius.pill);
    final textStyle = TextStyle(
      fontSize: 11,
      fontWeight: FontWeight.w600,
      height: 1.1,
      color: scheme.onPrimary,
      letterSpacing: -0.1,
    );

    final body = _reduced
        ? Center(
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 10),
              child: Text(
                widget.label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: textStyle,
              ),
            ),
          )
        : ClipRRect(
            borderRadius: radius,
            child: AnimatedBuilder(
              animation: _controller,
              builder: (context, _) {
                final segment = '${widget.label}  ▪  ';
                final offsetX = -(_controller.value * 48.0);
                return OverflowBox(
                  maxWidth: 320,
                  alignment: Alignment.centerLeft,
                  child: Transform.translate(
                    offset: Offset(10 + offsetX, 0),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        for (int i = 0; i < 3; i++)
                          Padding(
                            padding: const EdgeInsets.only(right: 4),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Text(widget.label, style: textStyle),
                                const SizedBox(width: 5),
                                DecoratedBox(
                                  decoration: BoxDecoration(
                                    color: widget.dotColor ?? scheme.onPrimary,
                                    shape: BoxShape.circle,
                                  ),
                                  child: const SizedBox.square(dimension: 4),
                                ),
                                const SizedBox(width: 5),
                                Text(segment.trimRight(), style: const TextStyle(fontSize: 0)),
                              ],
                            ),
                          ),
                      ],
                    ),
                  ),
                );
              },
            ),
          );

    return GestureDetector(
      onTap: _reduced
          ? null
          : () {
              if (!widget.continuous) _controller.forward(from: 0);
            },
      child: SizedBox(
        height: 24,
        width: 78,
        child: LiquidGlassSurface(
          preset: LiquidGlassPreset.pillIndicator,
          borderRadius: radius,
          blurEnabled: true,
          intensityOverride: widget.intensityOverride,
          child: DecoratedBox(
            decoration: BoxDecoration(
              borderRadius: radius,
              color: scheme.primary.withValues(alpha: dark ? 0.88 : 0.94),
            ),
            child: body,
          ),
        ),
      ),
    );
  }
}

class LiquidGlassSlideToConfirm extends StatefulWidget {
  const LiquidGlassSlideToConfirm({
    super.key,
    required this.label,
    required this.successLabel,
    this.onConfirm,
    this.enabled = true,
    this.height = 44,
    this.confirmThreshold = 0.82,
    this.resetAfter = const Duration(seconds: 2),
    this.intensityOverride,
  });

  final String label;
  final String successLabel;
  final VoidCallback? onConfirm;
  final bool enabled;
  final double height;
  final double confirmThreshold;
  final Duration resetAfter;
  final LiquidGlassIntensity? intensityOverride;

  @override
  State<LiquidGlassSlideToConfirm> createState() =>
      _LiquidGlassSlideToConfirmState();
}

class _LiquidGlassSlideToConfirmState extends State<LiquidGlassSlideToConfirm>
    with SingleTickerProviderStateMixin {
  late final AnimationController _progress = AnimationController.unbounded(
    vsync: this,
    value: 0,
  );
  Timer? _resetTimer;
  bool _confirmed = false;
  bool _dragging = false;

  @override
  void dispose() {
    _resetTimer?.cancel();
    _progress.dispose();
    super.dispose();
  }

  void _complete() {
    if (_confirmed || !widget.enabled) return;
    _progress.stop();
    _progress.value = 1.0;
    setState(() {
      _confirmed = true;
      _dragging = false;
    });
    HapticFeedback.mediumImpact();
    widget.onConfirm?.call();
    _resetTimer?.cancel();
    _resetTimer = Timer(widget.resetAfter, _resetToStart);
  }

  void _resetToStart() {
    if (!mounted) return;
    setState(() => _confirmed = false);
    if (AppMotion.reduced(context)) {
      _progress.value = 0;
    } else {
      _progress.animateWith(
        SpringSimulation(
          AppMotion.liquidSnapSpring,
          _progress.value,
          0,
          0,
          snapToEnd: true,
        ),
      );
    }
  }

  void _onDragEnd() {
    if (!_dragging) return;
    _dragging = false;
    if (_progress.value >= widget.confirmThreshold) {
      _complete();
    } else if (AppMotion.reduced(context)) {
      _progress.value = 0;
    } else {
      _progress.animateWith(
        SpringSimulation(
          AppMotion.liquidSnapSpring,
          _progress.value,
          0,
          0,
          snapToEnd: true,
        ),
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final reduced = AppMotion.reduced(context);
    const pad = 4.0;
    final thumbSize = widget.height - pad * 2;
    final radius = BorderRadius.circular(AppRadius.pill);

    return Semantics(
      slider: true,
      enabled: widget.enabled,
      label: widget.label,
      value: _confirmed ? widget.successLabel : widget.label,
      child: AnimatedOpacity(
        opacity: widget.enabled ? 1.0 : 0.45,
        duration: AppMotion.resolve(context, AppMotion.fast),
        child: LayoutBuilder(
          builder: (context, constraints) {
            final maxWidth = constraints.maxWidth.isFinite
                ? constraints.maxWidth
                : 260.0;
            final maxTravel = (maxWidth - thumbSize - pad * 2).clamp(
              1.0,
              double.infinity,
            );

            return GestureDetector(
              behavior: HitTestBehavior.opaque,
              onTap: widget.enabled && reduced && !_confirmed ? _complete : null,
              onHorizontalDragStart: widget.enabled && !_confirmed
                  ? (_) {
                      _progress.stop();
                      _dragging = true;
                    }
                  : null,
              onHorizontalDragUpdate: widget.enabled && !_confirmed
                  ? (details) {
                      final next = (_progress.value +
                              details.delta.dx / maxTravel)
                          .clamp(0.0, 1.0);
                      _progress.value = next;
                      if (next >= 0.96) {
                        _complete();
                      }
                    }
                  : null,
              onHorizontalDragEnd: widget.enabled ? (_) => _onDragEnd() : null,
              onHorizontalDragCancel: widget.enabled ? _onDragEnd : null,
              child: Container(
                height: widget.height,
                padding: const EdgeInsets.all(pad),
                decoration: BoxDecoration(
                  color: _confirmed
                      ? social.statusOnlineBg
                      : social.surfaceSubtle,
                  borderRadius: radius,
                  border: Border.all(
                    color: _confirmed
                        ? social.statusOnlineFg.withValues(alpha: 0.45)
                        : scheme.outlineVariant.withValues(alpha: 0.45),
                  ),
                ),
                child: AnimatedBuilder(
                  animation: _progress,
                  builder: (context, _) {
                    final progress = _progress.value.clamp(0.0, 1.0);
                    return Stack(
                      alignment: Alignment.centerLeft,
                      children: [
                        Center(
                          child: Padding(
                            padding: EdgeInsets.symmetric(
                              horizontal: thumbSize + 8,
                            ),
                            child: Text(
                              _confirmed ? widget.successLabel : widget.label,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: theme.textTheme.labelMedium?.copyWith(
                                fontWeight: FontWeight.w600,
                                color: _confirmed
                                    ? social.statusOnlineFg
                                    : scheme.onSurfaceVariant,
                              ),
                            ),
                          ),
                        ),
                        Transform.translate(
                          offset: Offset(progress * maxTravel, 0),
                          child: SizedBox.square(
                            dimension: thumbSize,
                            child: LiquidGlassSurface(
                              preset: LiquidGlassPreset.iconButton,
                              borderRadius: radius,
                              intensityOverride: widget.intensityOverride,
                              child: DecoratedBox(
                                decoration: BoxDecoration(
                                  borderRadius: radius,
                                  color: (_confirmed
                                          ? social.statusOnlineFg
                                          : scheme.primary)
                                      .withValues(alpha: 0.92),
                                ),
                                child: Center(
                                  child: Icon(
                                    _confirmed
                                        ? Icons.check_rounded
                                        : Icons.chevron_right_rounded,
                                    size: 18,
                                    color: scheme.onPrimary,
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
            );
          },
        ),
      ),
    );
  }
}
