// 悬浮上下文胶囊 HUD：用于列表多选批量操作栏或撤销提示条等临时浮层交互。
// 基于 `LiquidGlassSurface` 浮岛材质实现，全程仅使用合成层位移与透明度动画以避免触发布局重排。

import 'package:flutter/material.dart';

import '../../motion/animated_count.dart';
import '../../theme/tokens.dart';
import '../glass/liquid_glass_surface.dart';
import '../glass/liquid_glass_tokens.dart';

/// Floating frosted contextual pill HUD for bulk selections and undo bars.
/// Animates exclusively with compositor transform + opacity (0 layout shift).
/// 悬浮液态玻璃胶囊操作条：展示滚动计数的选中数量 `count`、主操作区 `action` 及可选清除按钮 `onClear`。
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
    // 减弱动效模式下关闭入场/离场补间，保持瞬时显隐
    final reduced = AppMotion.reduced(context);
    final duration = reduced ? Duration.zero : const Duration(milliseconds: 200);
    final scheme = Theme.of(context).colorScheme;

    // 不可见时忽略指针命中，确保底层列表与按钮可正常接收点击事件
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
                // 计数徽章：内部由 AnimatedCount 提供数字翻转过渡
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
