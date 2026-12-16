// 克制型社交互动点赞按钮：采用无粒子临界阻尼心形微弹动画，并联动 `AnimatedCount` 展示实时计数。
// 组件本身为受控模式，点赞状态由上游驱动，点击仅触发 `onTap` 并在原生移动端附带轻触觉反馈。

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../theme/tokens.dart';
import 'animated_count.dart';

/// 克制临界阻尼风格的点赞按钮，支持悬停态圆形底色、心形分段缩放与滚动数字联动。
///
/// 仅在受控字段 `liked` 发生变化时触发点赞或取消点赞动效；`showZero` 控制计数为 0 时是否占位显示。
/// Calm critical-damping like button without radial burst particles.
class SocialLikeButton extends StatefulWidget {
  const SocialLikeButton({
    super.key,
    required this.liked,
    required this.count,
    required this.onTap,
    this.iconSize = 18,
    this.showZero = false,
  });

  final bool liked;
  final int count;
  final VoidCallback onTap;
  final double iconSize;
  final bool showZero;

  @override
  State<SocialLikeButton> createState() => _SocialLikeButtonState();
}

class _SocialLikeButtonState extends State<SocialLikeButton>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller;
  bool _hovered = false;
  bool _bursting = false;

  @override
  void initState() {
    super.initState();
    _controller = AnimationController(
      vsync: this,
      duration: AppMotion.likeBurst,
    );
  }

  @override
  void didUpdateWidget(covariant SocialLikeButton oldWidget) {
    super.didUpdateWidget(oldWidget);
    // 仅在受控 `liked` 状态实际翻转时触发动效，避免父组件无关刷新导致重复播放。
    if (oldWidget.liked != widget.liked) {
      if (widget.liked) {
        _playBurst();
      } else {
        _playUnlike();
      }
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  // 播放点赞正向三段式微弹动画；无障碍减少动态开启时跳过。
  void _playBurst() {
    if (!mounted || AppMotion.reduced(context)) return;
    _bursting = true;
    _controller.duration = AppMotion.likeBurst;
    _controller.forward(from: 0);
  }

  // 播放取消点赞的轻量回缩动画。
  void _playUnlike() {
    if (!mounted || AppMotion.reduced(context)) return;
    _bursting = false;
    _controller.duration = AppMotion.fast;
    _controller.forward(from: 0);
  }

  // 仅在原生 iOS / Android 上触发轻震动反馈，Web 与桌面端直接执行业务回调。
  void _handleTap() {
    if (!kIsWeb &&
        (defaultTargetPlatform == TargetPlatform.iOS ||
            defaultTargetPlatform == TargetPlatform.android)) {
      HapticFeedback.lightImpact();
    }
    widget.onTap();
  }

  // 按归一化进度 `t` 计算心形缩放比例：取消点赞为对称微缩，点赞为“蓄力压低 -> 轻弹越界 -> 稳定归位”。
  double _heartScale(double t) {
    if (!_controller.isAnimating && t == 0) return 1.0;
    if (!_bursting) {
      final p = AppMotion.curve.transform(t);
      return p <= 0.5 ? 1.0 - 0.08 * (p / 0.5) : 0.92 + 0.08 * ((p - 0.5) / 0.5);
    }
    // Critical-damping nudge (1.0 -> 0.86 -> 1.06 -> 1.0) without particles
    if (t < 0.30) {
      final p = AppMotion.curve.transform((t / 0.30).clamp(0, 1));
      return 1.0 - 0.14 * p;
    }
    if (t < 0.68) {
      final p = AppMotion.glideCurve.transform(((t - 0.30) / 0.38).clamp(0, 1));
      return 0.86 + 0.20 * p;
    }
    final p = AppMotion.glideCurve.transform(((t - 0.68) / 0.32).clamp(0, 1));
    return 1.06 - 0.06 * p;
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final social = SocialColors.of(context);
    final likeColor = social.like;
    // 已点赞或鼠标悬停时统一高亮为主点赞色，其余状态使用次级前景色。
    final fgColor = widget.liked
        ? likeColor
        : (_hovered ? likeColor : theme.colorScheme.onSurfaceVariant);

    return MouseRegion(
      cursor: SystemMouseCursors.click,
      onEnter: (_) => setState(() => _hovered = true),
      onExit: (_) => setState(() => _hovered = false),
      child: InkWell(
        borderRadius: BorderRadius.circular(999),
        hoverColor: Colors.transparent,
        splashColor: likeColor.withValues(alpha: 0.10),
        onTap: _handleTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 4),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              SizedBox(
                width: 28,
                height: 28,
                child: AnimatedBuilder(
                  animation: _controller,
                  builder: (context, _) {
                    final scale = _heartScale(_controller.value);
                    return Stack(
                      alignment: Alignment.center,
                      children: [
                        AnimatedContainer(
                          duration: AppMotion.fast,
                          width: 28,
                          height: 28,
                          decoration: BoxDecoration(
                            shape: BoxShape.circle,
                            color: _hovered
                                ? likeColor.withValues(alpha: 0.10)
                                : Colors.transparent,
                          ),
                        ),
                        Transform.scale(
                          scale: scale,
                          child: Icon(
                            widget.liked
                                ? Icons.favorite
                                : Icons.favorite_border,
                            size: widget.iconSize,
                            color: fgColor,
                          ),
                        ),
                      ],
                    );
                  },
                ),
              ),
              if (widget.showZero || widget.count > 0) ...[
                const SizedBox(width: 2),
                AnimatedCount(
                  count: widget.count,
                  hideZero: !widget.showZero,
                  style: theme.textTheme.labelMedium?.copyWith(
                    color: fgColor,
                    fontWeight: widget.liked
                        ? FontWeight.w600
                        : FontWeight.w500,
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}
