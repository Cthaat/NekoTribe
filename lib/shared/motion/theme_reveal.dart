import 'dart:math' as math;
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../i18n/app_localizations.dart';
import '../theme/app_theme.dart';
import '../theme/tokens.dart';

/// Computes the Euclidean radius needed for a circle at [origin] to cover [size].
double computeCircularRevealRadius(Offset origin, Size size) {
  if (size.isEmpty) return 0;
  final dx = math.max(origin.dx, size.width - origin.dx);
  final dy = math.max(origin.dy, size.height - origin.dy);
  return math.sqrt(dx * dx + dy * dy);
}

class ThemeRevealScope extends StatefulWidget {
  const ThemeRevealScope({
    super.key,
    required this.builder,
  });

  final Widget Function(BuildContext context, bool isRevealing) builder;

  static ThemeRevealScopeState? maybeOf(BuildContext context) {
    return context.findAncestorStateOfType<ThemeRevealScopeState>();
  }

  @override
  State<ThemeRevealScope> createState() => ThemeRevealScopeState();
}

class ThemeRevealScopeState extends State<ThemeRevealScope>
    with SingleTickerProviderStateMixin {
  final GlobalKey _boundaryKey = GlobalKey();
  late final AnimationController _controller;
  late final Animation<double> _progress;

  ui.Image? _snapshot;
  Offset _origin = Offset.zero;
  double _maxRadius = 0;
  bool _shrink = false;
  int _seq = 0;

  bool get isRevealing => _snapshot != null;

  @override
  void initState() {
    super.initState();
    _controller = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 460),
    );
    _progress = CurvedAnimation(
      parent: _controller,
      curve: AppMotion.glideCurve,
    );
    _controller.addStatusListener((status) {
      if (status == AnimationStatus.completed ||
          status == AnimationStatus.dismissed) {
        if (!mounted) return;
        setState(_disposeSnapshot);
      }
    });
  }

  @override
  void dispose() {
    _controller.dispose();
    _disposeSnapshot();
    super.dispose();
  }

  void _disposeSnapshot() {
    _snapshot?.dispose();
    _snapshot = null;
  }

  /// Switches theme with a circular reveal at [globalOrigin] (expands on Dark→Light, shrinks on Light→Dark).
  Future<void> reveal(
    Offset globalOrigin,
    VoidCallback onSwitch, {
    bool shrink = false,
    bool forceAnimate = false,
    bool? reducedMotion,
  }) async {
    final seq = ++_seq;
    final reduced = reducedMotion ?? AppMotion.reduced(context);
    if (!mounted || (!forceAnimate && reduced)) {
      _controller.stop();
      if (_snapshot != null && mounted) {
        setState(_disposeSnapshot);
      } else {
        _disposeSnapshot();
      }
      onSwitch();
      return;
    }

    WidgetsBinding.instance.scheduleFrame();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || seq != _seq) return;
      _beginFromCapturedFrame(globalOrigin, onSwitch, seq, shrink);
    });
  }

  void _beginFromCapturedFrame(
    Offset globalOrigin,
    VoidCallback onSwitch,
    int seq,
    bool shrink,
  ) {
    if (!mounted || seq != _seq) return;
    final renderObject = _boundaryKey.currentContext?.findRenderObject();
    if (renderObject is! RenderRepaintBoundary ||
        !renderObject.hasSize ||
        renderObject.size.isEmpty) {
      onSwitch();
      return;
    }

    ui.Image? captured;
    try {
      final dpr = MediaQuery.maybeDevicePixelRatioOf(context) ?? 1.0;
      captured = renderObject.toImageSync(pixelRatio: dpr.clamp(1.0, 2.0));
    } catch (_) {
      captured = null;
    }

    if (captured == null) {
      onSwitch();
      return;
    }

    final localOrigin = renderObject.globalToLocal(globalOrigin);
    final size = renderObject.size;
    final maxRadius = computeCircularRevealRadius(localOrigin, size);
    if (maxRadius <= 0) {
      captured.dispose();
      onSwitch();
      return;
    }

    _controller.stop();
    setState(() {
      _disposeSnapshot();
      _snapshot = captured;
      _origin = localOrigin;
      _maxRadius = maxRadius;
      _shrink = shrink;
    });
    onSwitch();
    _controller.forward(from: 0);
  }

  @override
  Widget build(BuildContext context) {
    final content = RepaintBoundary(
      key: _boundaryKey,
      child: widget.builder(context, isRevealing),
    );

    return Stack(
      alignment: Alignment.topLeft,
      textDirection: TextDirection.ltr,
      fit: StackFit.expand,
      children: [
        content,
        if (_snapshot != null)
          Positioned.fill(
            child: IgnorePointer(
              child: AnimatedBuilder(
                key: const Key('theme-reveal-overlay'),
                animation: _progress,
                builder: (context, child) => ClipPath(
                  clipper: _shrink
                      ? _CircularShrinkClipper(
                          origin: _origin,
                          radius: _maxRadius * (1.0 - _progress.value),
                        )
                      : _CircularRevealHoleClipper(
                          origin: _origin,
                          radius: _maxRadius * _progress.value,
                        ),
                  child: child,
                ),
                child: RawImage(
                  image: _snapshot,
                  fit: BoxFit.fill,
                ),
              ),
            ),
          ),
      ],
    );
  }
}

class _CircularRevealHoleClipper extends CustomClipper<Path> {
  const _CircularRevealHoleClipper({
    required this.origin,
    required this.radius,
  });

  final Offset origin;
  final double radius;

  @override
  Path getClip(Size size) {
    final path = Path()..fillType = PathFillType.evenOdd;
    path.addRect(Offset.zero & size);
    if (radius > 0) {
      path.addOval(Rect.fromCircle(center: origin, radius: radius));
    }
    return path;
  }

  @override
  bool shouldReclip(covariant _CircularRevealHoleClipper oldClipper) {
    return oldClipper.origin != origin || oldClipper.radius != radius;
  }
}

class _CircularShrinkClipper extends CustomClipper<Path> {
  const _CircularShrinkClipper({
    required this.origin,
    required this.radius,
  });

  final Offset origin;
  final double radius;

  @override
  Path getClip(Size size) {
    final path = Path();
    if (radius > 0) {
      path.addOval(Rect.fromCircle(center: origin, radius: radius));
    }
    return path;
  }

  @override
  bool shouldReclip(covariant _CircularShrinkClipper oldClipper) {
    return oldClipper.origin != origin || oldClipper.radius != radius;
  }
}

class ThemeToggleButton extends ConsumerWidget {
  const ThemeToggleButton({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    ref.watch(themeProvider.select((pref) => pref.mode));
    final theme = Theme.of(context);
    final isDark = theme.brightness == Brightness.dark;
    final tooltip =
        Localizations.of<AppLocalizations>(context, AppLocalizations)
            ?.t('common.theme') ??
        'Theme';

    return Tooltip(
      message: tooltip,
      child: Material(
        type: MaterialType.transparency,
        child: InkWell(
          key: const Key('app-shell-theme-toggle'),
          borderRadius: BorderRadius.circular(AppRadius.pill),
          onTap: () {
            final next = isDark ? ThemeMode.light : ThemeMode.dark;
            void switchTheme() {
              ref.read(themeProvider.notifier).setMode(next);
            }

            final box = context.findRenderObject() as RenderBox?;
            final origin = box != null && box.hasSize
                ? box.localToGlobal(box.size.center(Offset.zero))
                : Offset.zero;
            final scope = ThemeRevealScope.maybeOf(context);
            if (scope != null) {
              scope.reveal(
                origin,
                switchTheme,
                shrink: next == ThemeMode.dark,
                forceAnimate: true,
                reducedMotion: AppMotion.reduced(context),
              );
            } else {
              switchTheme();
            }
          },
          child: SizedBox(
            width: 34,
            height: 34,
            child: Center(
              child: AnimatedSwitcher(
                duration: AppMotion.resolve(context, AppMotion.base),
                switchInCurve: AppMotion.glideCurve,
                switchOutCurve: AppMotion.glideCurve,
                transitionBuilder: (child, animation) => RotationTransition(
                  turns: Tween<double>(begin: 0.78, end: 1.0).animate(animation),
                  child: ScaleTransition(
                    scale: animation,
                    child: FadeTransition(opacity: animation, child: child),
                  ),
                ),
                child: Icon(
                  isDark ? Icons.light_mode_rounded : Icons.dark_mode_rounded,
                  key: ValueKey<bool>(isDark),
                  size: 18,
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
