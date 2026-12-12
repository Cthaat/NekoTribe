import 'package:flutter/material.dart';

import '../../motion/animated_count.dart';
import '../../theme/tokens.dart';
import '../glass/liquid_glass_surface.dart';
import '../glass/liquid_glass_tokens.dart';

/// Floating frosted contextual pill HUD for bulk selections and undo bars.
/// Animates exclusively with compositor transform + opacity (0 layout shift).
class FloatingContextHud extends StatelessWidget {
  const FloatingContextHud({
    super.key,
    required this.visible,
    required this.count,
    required this.action,
    this.onClear,
    this.clearLabel,
  });

  final bool visible;
  final int count;
  final Widget action;
  final VoidCallback? onClear;
  final String? clearLabel;

  @override
  Widget build(BuildContext context) {
    final reduced = AppMotion.reduced(context);
    final duration = reduced ? Duration.zero : const Duration(milliseconds: 200);
    final scheme = Theme.of(context).colorScheme;

    return IgnorePointer(
      ignoring: !visible,
      child: AnimatedSlide(
        offset: visible ? Offset.zero : const Offset(0, 0.35),
        duration: duration,
        curve: AppMotion.glideCurve,
        child: AnimatedOpacity(
          opacity: visible ? 1 : 0,
          duration: duration,
          curve: AppMotion.glideCurve,
          child: LiquidGlassSurface(
            preset: LiquidGlassPreset.floatingIsland,
            borderRadius: BorderRadius.circular(AppRadius.pill),
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Container(
                  constraints: const BoxConstraints(minWidth: 26, minHeight: 24),
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                    color: scheme.primary.withValues(alpha: 0.14),
                    borderRadius: BorderRadius.circular(AppRadius.pill),
                  ),
                  child: AnimatedCount(
                    count: count,
                    style: Theme.of(context).textTheme.labelMedium?.copyWith(
                      color: scheme.primary,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
                const SizedBox(width: 8),
                Flexible(child: action),
                if (onClear != null) ...[
                  const SizedBox(width: 4),
                  IconButton(
                    tooltip: clearLabel,
                    visualDensity: VisualDensity.compact,
                    onPressed: onClear,
                    icon: const Icon(Icons.close_rounded, size: 18),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}
