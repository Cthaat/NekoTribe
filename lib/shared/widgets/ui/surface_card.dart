import '../../motion/pressable.dart';
import 'package:flutter/material.dart';

import '../../theme/tokens.dart';

/// Borderless L1 tonal Bento container with subtle light-mode ambient lift,
/// a hairline dark-mode edge (`0.055` white) and zero dark outer shadow.
class SurfaceCard extends StatelessWidget {
  const SurfaceCard({
    super.key,
    required this.child,
    this.onTap,
    this.selected = false,
    this.padding = const EdgeInsets.all(AppGap.lg),
    this.radius = AppRadius.card,
    this.color,
    this.margin,
  });

  final Widget child;
  final VoidCallback? onTap;
  final bool selected;
  final EdgeInsetsGeometry padding;
  final double radius;
  final Color? color;
  final EdgeInsetsGeometry? margin;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final isDark = theme.brightness == Brightness.dark;
    final social = SocialColors.of(context);
    final shape = RoundedSuperellipseBorder(
      borderRadius: BorderRadius.circular(radius),
      side: selected
          ? BorderSide(
              color: theme.colorScheme.primary.withValues(alpha: 0.45),
              width: 1.5,
            )
          : isDark
          ? BorderSide(
              color: Colors.white.withValues(alpha: 0.085),
              width: 1,
            )
          : const BorderSide(
              color: Color(0x140F172A),
              width: 1,
            ),
    );
    final resolvedColor =
        color ?? (selected ? social.primarySoft : social.surfaceCard);

    final shadows = isDark
        ? const <BoxShadow>[]
        : const <BoxShadow>[
            BoxShadow(
              color: Color(0x0A0F172A),
              blurRadius: 10,
              offset: Offset(0, 3),
            ),
            BoxShadow(
              color: Color(0x060F172A),
              blurRadius: 2,
              offset: Offset(0, 1),
            ),
          ];

    final card = Container(
      decoration: ShapeDecoration(
        color: resolvedColor,
        shape: shape,
        shadows: shadows,
      ),
      clipBehavior: Clip.antiAlias,
      child: CustomPaint(
        foregroundPainter: _SpecularTopPainter(
          radius: radius,
          color: isDark
              ? Colors.white.withValues(alpha: 0.075)
              : Colors.white.withValues(alpha: 0.72),
        ),
        child: Padding(padding: padding, child: child),
      ),
    );
    final interactive = onTap == null ? card : Pressable(
      onTap: onTap,
      borderRadius: BorderRadius.circular(radius),
      hoverColor: theme.colorScheme.primary.withValues(alpha: 0.045),
      child: card,
    );
    return margin == null ? interactive : Padding(padding: margin!, child: interactive);
  }
}

class _SpecularTopPainter extends CustomPainter {
  const _SpecularTopPainter({required this.radius, required this.color});

  final double radius;
  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final inset = (radius * 0.45).clamp(8.0, size.width / 3);
    if (size.width <= inset * 2) return;
    final rect = Rect.fromLTWH(inset, 0.5, size.width - inset * 2, 1);
    final paint = Paint()
      ..shader = LinearGradient(
        colors: [
          color.withValues(alpha: 0),
          color,
          color.withValues(alpha: 0),
        ],
      ).createShader(rect)
      ..strokeWidth = 1
      ..style = PaintingStyle.stroke;
    canvas.drawLine(
      Offset(inset, 1),
      Offset(size.width - inset, 1),
      paint,
    );
  }

  @override
  bool shouldRepaint(_SpecularTopPainter old) =>
      old.radius != radius || old.color != color;
}
