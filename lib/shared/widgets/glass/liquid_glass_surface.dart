import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/physics.dart';
import 'package:flutter/rendering.dart';

import '../../theme/tokens.dart';
import 'liquid_glass_shader.dart';
import 'liquid_glass_tokens.dart';

class LiquidGlassSurface extends StatelessWidget {
  const LiquidGlassSurface({
    super.key,
    required this.preset,
    required this.borderRadius,
    required this.child,
    this.padding,
    this.margin,
    this.blurEnabled = true,
    this.interactive = false,
    this.onTap,
    this.intensityOverride,
    this.lensProgress = 0,
  });

  final LiquidGlassPreset preset;
  final BorderRadius borderRadius;
  final Widget child;
  final EdgeInsetsGeometry? padding;
  final EdgeInsetsGeometry? margin;
  final bool blurEnabled;
  final bool interactive;
  final VoidCallback? onTap;
  final LiquidGlassIntensity? intensityOverride;
  final double lensProgress;

  @override
  Widget build(BuildContext context) {
    final pressedSurface = interactive
        ? _GlassPress(
            onTap: onTap,
            builder: (context, highlight, lightFocus) =>
                _buildSurface(context, highlight, lightFocus),
          )
        : _buildSurface(context, 0, const Alignment(-0.35, -1));
    return margin == null
        ? pressedSurface
        : Padding(padding: margin!, child: pressedSurface);
  }

  Widget _buildSurface(
    BuildContext context,
    double highlight,
    Alignment lightFocus,
  ) {
    final scheme = Theme.of(context).colorScheme;
    final dark = scheme.brightness == Brightness.dark;
    final highContrast = MediaQuery.highContrastOf(context);
    final intensity =
        intensityOverride ?? SocialColors.of(context).glassIntensity;
    final spec = LiquidGlassSpec.resolve(preset, scheme, intensity);
    final lensClarity =
        preset == LiquidGlassPreset.pillIndicator && !highContrast
        ? 1 - 0.32 * lensProgress.clamp(0.0, 1.0)
        : 1.0;
    final tintAlpha =
        (spec.tintColor.a * lensClarity +
                (AppMotion.reduced(context) ? 0.015 : 0.0) +
                (highContrast ? 0.22 : 0.0))
            .clamp(0.0, 0.92);
    final tint = spec.tintColor.withValues(alpha: tintAlpha);
    final rimTopAlpha =
        (spec.rimTopAlpha + highlight * 0.07 + (highContrast ? 0.22 : 0.0))
            .clamp(0.0, 1.0);
    final rimBottomAlpha =
        (spec.rimBottomAlpha + highlight * 0.05 + (highContrast ? 0.18 : 0.0))
            .clamp(0.0, 1.0);
    final rimStrokeWidth = spec.rimStrokeWidth <= 0
        ? 0.0
        : (highContrast ? spec.rimStrokeWidth * 1.35 : spec.rimStrokeWidth);
    final sheenBegin = Alignment.lerp(
      const Alignment(-0.35, -1),
      lightFocus,
      highlight * 0.7,
    )!;
    final sheenEnd = Alignment.lerp(
      const Alignment(0.25, 0.65),
      Alignment(-lightFocus.x * 0.55, 0.75),
      highlight * 0.65,
    )!;
    final plate = CustomPaint(
      foregroundPainter: _SpecularRimPainter(
        borderRadius: borderRadius,
        begin: Alignment.lerp(Alignment.topLeft, lightFocus, highlight * 0.65)!,
        end: Alignment.lerp(
          Alignment.bottomRight,
          Alignment(-lightFocus.x, -lightFocus.y),
          highlight * 0.65,
        )!,
        colors: [
          Colors.white.withValues(alpha: rimTopAlpha),
          Colors.white.withValues(alpha: dark ? 0.06 : 0.18),
          Colors.white.withValues(alpha: dark ? 0.05 : 0.12),
          Color.lerp(
            Colors.white,
            scheme.primary,
            0.32,
          )!.withValues(alpha: rimBottomAlpha),
        ],
        innerGlowColor: Colors.white.withValues(alpha: dark ? 0.045 : 0.16),
        strokeWidth: rimStrokeWidth,
      ),
      child: ColoredBox(
        color: tint,
        child: DecoratedBox(
          decoration: BoxDecoration(
            gradient: spec.topSheenAlpha <= 0
                ? null
                : LinearGradient(
                    begin: sheenBegin,
                    end: sheenEnd,
                    colors: [
                      Colors.white.withValues(
                        alpha: (spec.topSheenAlpha + highlight * 0.10).clamp(
                          0.0,
                          0.85,
                        ),
                      ),
                      Colors.white.withValues(alpha: dark ? 0.02 : 0.08),
                      Colors.transparent,
                    ],
                    stops: const [0, 0.45, 1],
                  ),
          ),
          child: padding == null
              ? child
              : Padding(padding: padding!, child: child),
        ),
      ),
    );
    final clipped = ClipRRect(
      borderRadius: borderRadius,
      child: blurEnabled
          ? _GlassBackdrop(
              spec: spec,
              cornerRadius: borderRadius.topLeft.x,
              child: plate,
            )
          : plate,
    );
    if (!spec.enableShadow) return clipped;
    return DecoratedBox(
      decoration: BoxDecoration(
        borderRadius: borderRadius,
        boxShadow: preset == LiquidGlassPreset.navDock
            ? [
                BoxShadow(
                  color: dark
                      ? const Color(0x40000000)
                      : const Color(0x180F172A),
                  blurRadius: dark ? 24 : 22,
                  offset: const Offset(0, 8),
                ),
                BoxShadow(
                  color: dark
                      ? const Color(0x26000000)
                      : const Color(0x0D0F172A),
                  blurRadius: dark ? 6 : 5,
                  offset: const Offset(0, 2),
                ),
              ]
            : [
                if (dark)
                  const BoxShadow(
                    color: Color(0x38000000),
                    blurRadius: 26,
                    offset: Offset(0, 10),
                  )
                else
                  const BoxShadow(
                    color: Color(0x140F172A),
                    blurRadius: 24,
                    offset: Offset(0, 8),
                  ),
              ],
      ),
      child: clipped,
    );
  }
}

class _GlassBackdrop extends StatefulWidget {
  const _GlassBackdrop({
    required this.spec,
    required this.cornerRadius,
    required this.child,
  });

  final LiquidGlassSpec spec;
  final double cornerRadius;
  final Widget child;

  @override
  State<_GlassBackdrop> createState() => _GlassBackdropState();
}

class _GlassBackdropState extends State<_GlassBackdrop> {
  ui.FragmentShader? _shader;

  @override
  void dispose() {
    _shader?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final spec = widget.spec;
    final blur = ui.ImageFilter.blur(
      sigmaX: spec.blurSigma,
      sigmaY: spec.blurSigma,
      tileMode: TileMode.clamp,
    );
    final fallback = ui.ImageFilter.compose(
      outer: ui.ColorFilter.matrix(saturationColorMatrix(spec.saturation)),
      inner: blur,
    );
    if (!spec.enableRefraction || !LiquidGlassShaderCache.isSupported) {
      return BackdropFilter(filter: fallback, child: widget.child);
    }
    return FutureBuilder<ui.FragmentProgram?>(
      future: LiquidGlassShaderCache.load(),
      builder: (context, snapshot) {
        final program = snapshot.data;
        if (program == null) {
          return BackdropFilter(filter: fallback, child: widget.child);
        }
        final shader = _shader ??= program.fragmentShader();
        final view = View.of(context);
        (Offset, Offset, Offset, Size)? previous;
        late ui.ImageFilter filter;
        return _RefractionBackdrop(
          resolve: (box) {
            final transform = box.getTransformTo(null);
            Offset point(Offset local) =>
                MatrixUtils.transformPoint(transform, local) *
                view.devicePixelRatio;
            final origin = point(Offset.zero);
            final x = point(const Offset(1, 0)) - origin;
            final y = point(const Offset(0, 1)) - origin;
            final geometry = (origin, x, y, box.size);
            if (previous == geometry) return filter;
            previous = geometry;
            shader
              ..setFloat(2, widget.cornerRadius)
              ..setFloat(3, spec.bezelWidth)
              ..setFloat(4, spec.refractionPx)
              ..setFloat(5, spec.aberrationPx)
              ..setFloat(6, origin.dx)
              ..setFloat(7, origin.dy)
              ..setFloat(8, box.size.width)
              ..setFloat(9, box.size.height)
              ..setFloat(10, x.dx)
              ..setFloat(11, x.dy)
              ..setFloat(12, y.dx)
              ..setFloat(13, y.dy)
              ..setFloat(14, spec.saturation);
            return filter = ui.ImageFilter.compose(
              outer: ui.ImageFilter.shader(shader),
              inner: blur,
            );
          },
          child: widget.child,
        );
      },
    );
  }
}

class _RefractionBackdrop extends SingleChildRenderObjectWidget {
  const _RefractionBackdrop({required this.resolve, required super.child});
  final ui.ImageFilter Function(RenderBox) resolve;

  @override
  _RenderRefractionBackdrop createRenderObject(BuildContext context) =>
      _RenderRefractionBackdrop(resolve);

  @override
  void updateRenderObject(
    BuildContext context,
    _RenderRefractionBackdrop renderObject,
  ) {
    renderObject.resolve = resolve;
    renderObject.markNeedsPaint();
  }
}

class _RenderRefractionBackdrop extends RenderProxyBox {
  _RenderRefractionBackdrop(this.resolve);
  ui.ImageFilter Function(RenderBox) resolve;

  @override
  bool get alwaysNeedsCompositing => true;

  @override
  void paint(PaintingContext context, Offset offset) {
    layer ??= _RefractionLayer(() => resolve(this));
    context.pushLayer(layer!, super.paint, offset);
  }
}

// A retained subtree can move when an ancestor scrolls or animates, without
// repainting its child. Resolve the current transform while composing the scene.
class _RefractionLayer extends ContainerLayer {
  _RefractionLayer(this.resolve);
  final ui.ImageFilter Function() resolve;

  @override
  bool get alwaysNeedsAddToScene => true;

  @override
  void addToScene(ui.SceneBuilder builder) {
    engineLayer = builder.pushBackdropFilter(
      resolve(),
      oldLayer: engineLayer as ui.BackdropFilterEngineLayer?,
    );
    addChildrenToScene(builder);
    builder.pop();
  }
}

class _SpecularRimPainter extends CustomPainter {
  const _SpecularRimPainter({
    required this.borderRadius,
    required this.begin,
    required this.end,
    required this.colors,
    required this.innerGlowColor,
    required this.strokeWidth,
  });

  final BorderRadius borderRadius;
  final Alignment begin;
  final Alignment end;
  final List<Color> colors;
  final Color innerGlowColor;
  final double strokeWidth;

  @override
  void paint(Canvas canvas, Size size) {
    if (strokeWidth <= 0 || size.isEmpty) return;
    final bounds = Offset.zero & size;
    final baseRRect = borderRadius.toRRect(bounds).scaleRadii();
    canvas.drawRRect(
      baseRRect.deflate(strokeWidth / 2),
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = strokeWidth
        ..shader = LinearGradient(
          begin: begin,
          end: end,
          colors: colors,
          stops: const [0, 0.36, 0.70, 1],
        ).createShader(bounds),
    );
    final glowDeflate = strokeWidth * 1.45;
    if (size.width > glowDeflate * 2 && size.height > glowDeflate * 2) {
      canvas.drawRRect(
        baseRRect.deflate(glowDeflate),
        Paint()
          ..style = PaintingStyle.stroke
          ..strokeWidth = strokeWidth * 1.5
          ..shader = LinearGradient(
            begin: begin,
            end: end,
            colors: [
              innerGlowColor,
              Colors.transparent,
              innerGlowColor.withValues(alpha: innerGlowColor.a * 0.45),
            ],
            stops: const [0, 0.55, 1],
          ).createShader(bounds),
      );
    }
  }

  @override
  bool shouldRepaint(covariant _SpecularRimPainter oldDelegate) =>
      borderRadius != oldDelegate.borderRadius ||
      begin != oldDelegate.begin ||
      end != oldDelegate.end ||
      strokeWidth != oldDelegate.strokeWidth ||
      innerGlowColor != oldDelegate.innerGlowColor ||
      colors[0] != oldDelegate.colors[0] ||
      colors[1] != oldDelegate.colors[1] ||
      colors[2] != oldDelegate.colors[2] ||
      colors[3] != oldDelegate.colors[3];
}

class _GlassPress extends StatefulWidget {
  const _GlassPress({required this.builder, this.onTap});

  final Widget Function(
    BuildContext context,
    double highlight,
    Alignment lightFocus,
  )
  builder;
  final VoidCallback? onTap;

  @override
  State<_GlassPress> createState() => _GlassPressState();
}

class _GlassPressState extends State<_GlassPress>
    with SingleTickerProviderStateMixin {
  late final _press = AnimationController.unbounded(vsync: this);
  Alignment _lightFocus = const Alignment(-0.35, -1);

  void _animateTo(double target) {
    _press.animateWith(
      SpringSimulation(
        AppMotion.dampedSpring,
        _press.value,
        target,
        _press.velocity,
      ),
    );
  }

  void _updateFocus(Offset localPosition) {
    final size = context.size;
    if (size == null || size.width <= 0 || size.height <= 0) return;
    final nx = ((localPosition.dx / size.width) * 2 - 1).clamp(-1.0, 1.0);
    final ny = ((localPosition.dy / size.height) * 2 - 1).clamp(-1.0, 1.0);
    final next = Alignment(nx, ny);
    if (next != _lightFocus) {
      setState(() => _lightFocus = next);
    }
  }

  @override
  void dispose() {
    _press.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final child = AppMotion.reduced(context)
        ? widget.builder(context, 0, const Alignment(-0.35, -1))
        : Listener(
            onPointerDown: (e) {
              _updateFocus(e.localPosition);
              _animateTo(1);
            },
            onPointerMove: (e) => _updateFocus(e.localPosition),
            onPointerUp: (_) => _animateTo(0),
            onPointerCancel: (_) => _animateTo(0),
            child: AnimatedBuilder(
              animation: _press,
              builder: (context, _) => Transform.scale(
                scale: 1 + _press.value * 0.02,
                child: widget.builder(
                  context,
                  _press.value.clamp(0, 1),
                  _lightFocus,
                ),
              ),
            ),
          );
    return widget.onTap == null
        ? child
        : GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTap: widget.onTap,
            child: child,
          );
  }
}
