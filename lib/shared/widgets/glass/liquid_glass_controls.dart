// Liquid Glass 交互控件集：基于 `LiquidGlassSurface` 封装胶囊按钮（`LiquidGlassButton`）、
// 悬浮玻璃卡片（`LiquidGlassCard`）、跑马灯微光徽章（`LiquidGlassBadge`）与防误触滑动确认条
// （`LiquidGlassSlideToConfirm`），统一支持主题玻璃强度覆盖、减动效降级与无障碍语义暴露。

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/physics.dart';
import 'package:flutter/services.dart';

import '../../theme/tokens.dart';
import 'liquid_glass_surface.dart';
import 'liquid_glass_tokens.dart';

/// Liquid Glass 按钮表面材质风格：`clear` 保持中性通透玻璃并配 `onSurface` 前景；
/// `tinted` 在玻璃层内叠加高饱和主色遮罩并配 `onPrimary` 前景以突出主操作。
enum LiquidGlassMaterial { clear, tinted }

/// Liquid Glass 交互控件的三档标准尺寸阶梯，集中约束最小高度、水平留白与字号。
enum LiquidGlassControlSize {
  sm(height: 34, horizontalPadding: 14, fontSize: 13),
  md(height: 40, horizontalPadding: 18, fontSize: 14),
  lg(height: 48, horizontalPadding: 22, fontSize: 15);

  const LiquidGlassControlSize({
    required this.height,
    required this.horizontalPadding,
    required this.fontSize,
  });

  /// 控件最小高度（逻辑像素）。
  final double height;

  /// 左右内边距（逻辑像素）。
  final double horizontalPadding;

  /// 标签字号（图标尺寸默认在此基础上 +2px）。
  final double fontSize;
}

/// 胶囊形 Liquid Glass 按钮：支持 `clear` / `tinted` 双材质与按压追光微膨反馈，禁用态自动降不透明度至 0.45 并关闭交互。
class LiquidGlassButton extends StatelessWidget {
  const LiquidGlassButton({
    super.key,
    required this.child,
    this.onPressed,
    this.material = LiquidGlassMaterial.clear,
    this.size = LiquidGlassControlSize.md,
    this.intensityOverride,
  });

  /// 按钮内部标签或图文子组件。
  final Widget child;

  /// 点击回调；为 `null` 时自动进入禁用态并停用玻璃按压反馈。
  final VoidCallback? onPressed;

  /// 玻璃表面材质风格（通透或主色着色）。
  final LiquidGlassMaterial material;

  /// 按钮尺寸档位。
  final LiquidGlassControlSize size;

  /// 可选玻璃渲染强度覆盖，缺省继承 `SocialColors.glassIntensity`。
  final LiquidGlassIntensity? intensityOverride;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final dark = scheme.brightness == Brightness.dark;
    final enabled = onPressed != null;
    final radius = BorderRadius.circular(AppRadius.pill);

    // 依据材质决定前景文字/图标颜色，确保 `tinted` 实色底与 `clear` 玻璃底均满足对比度。
    final labelStyle =
        (theme.textTheme.labelLarge ?? const TextStyle()).copyWith(
          fontSize: size.fontSize,
          fontWeight: FontWeight.w600,
          color: material == LiquidGlassMaterial.tinted
              ? scheme.onPrimary
              : scheme.onSurface,
        );

    // 通过 `Center(widthFactor: 1)` 按内容自然收紧宽度，同时合并文本与图标主题样式。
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

    // `tinted` 变体在玻璃层内部再覆一层 84%/90% 不透明主色，既保留外缘折射描边又维持主按钮识别度。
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

/// 基于 `LiquidGlassPreset.floatingIsland` 的通用悬浮玻璃卡片，默认采用 `AppRadius.card` 圆角与 16px 内边距。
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

  /// 卡片承载内容。
  final Widget child;

  /// 自定义圆角半径，缺省使用 `AppRadius.card`。
  final double? radius;

  /// 卡片内边距。
  final EdgeInsetsGeometry? padding;

  /// 是否开启点击按压微膨与追光反馈。
  final bool interactive;

  /// 点击回调（需配合 `interactive: true` 生效）。
  final VoidCallback? onTap;

  /// 局部覆盖全局玻璃渲染强度。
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

/// 紧凑胶囊玻璃状态徽章（固定 78×24）：支持单次/循环横向跑马灯微动效，点击非循环徽章可重播；
/// 减动效模式下自动退化为静态居中单行文本。
class LiquidGlassBadge extends StatefulWidget {
  const LiquidGlassBadge({
    super.key,
    required this.label,
    this.dotColor,
    this.continuous = false,
    this.duration = const Duration(milliseconds: 2600),
    this.intensityOverride,
  });

  /// 徽章展示短文案。
  final String label;

  /// 跑马灯重复段之间的圆点分隔符颜色，缺省使用 `colorScheme.onPrimary`。
  final Color? dotColor;

  /// 为 `true` 时无限循环滚动；为 `false` 时首次挂载播放一遍并支持点击重播。
  final bool continuous;

  /// 单周期滚动时长。
  final Duration duration;

  /// 局部覆盖全局玻璃渲染强度。
  final LiquidGlassIntensity? intensityOverride;

  @override
  State<LiquidGlassBadge> createState() => _LiquidGlassBadgeState();
}

/// 管理 `LiquidGlassBadge` 的跑马灯动画周期与减动效同步状态。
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

  /// 根据减动效偏好与 `continuous` 配置同步动画运行态：减动效归零停止，循环态调用 `repeat`，单次态从头播放一次。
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

    // 减动效直接静态居中显示；常规模式在圆角裁切区内置 3 份重复标签，随 `_controller` 横向平移 48px 形成柔和滚动。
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
      // 非循环模式下点击可重新触发一次跑马灯滑动；减动效关闭点击响应。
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

/// 防误触滑动确认条：用户需向右拖拽玻璃滑块超过阈值（默认 82%）或直抵终点（96%）触发 `onConfirm`，
/// 未达标时以物理弹簧回弹；确认后展示成功态并在 `resetAfter` 后自动复位，减动效模式支持单击直接确认以兼顾无障碍操作。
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

  /// 未确认时的引导文案。
  final String label;

  /// 确认完成后的成功反馈文案。
  final String successLabel;

  /// 滑动确认达成时触发的业务回调。
  final VoidCallback? onConfirm;

  /// 是否允许滑动交互；禁用时降不透明度至 0.45。
  final bool enabled;

  /// 轨道整体高度，滑块直径自动取 `height - 8`。
  final double height;

  /// 松手判定确认的归一化行程阈值（0.0 ~ 1.0）。
  final double confirmThreshold;

  /// 确认态持续多久后自动回弹复位至初始态。
  final Duration resetAfter;

  /// 局部覆盖全局玻璃渲染强度。
  final LiquidGlassIntensity? intensityOverride;

  @override
  State<LiquidGlassSlideToConfirm> createState() =>
      _LiquidGlassSlideToConfirmState();
}

/// 管理 `LiquidGlassSlideToConfirm` 的拖拽进度、确认幂等锁、自动复位定时器与弹簧回弹状态。
class _LiquidGlassSlideToConfirmState extends State<LiquidGlassSlideToConfirm>
    with SingleTickerProviderStateMixin {
  // 无界进度控制器（有效视觉范围 `0.0 ~ 1.0`），用于承载自由拖拽与弹簧回弹动画。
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

  /// 幂等锁定确认完成态：置满进度、触发中等触觉反馈、回调业务并启动自动复位倒计时。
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

  /// 倒计时结束后解除确认态，并将滑块直接归零（减动效）或经 `liquidSnapSpring` 弹性回位。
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

  /// 手指抬起或拖拽被取消时的结算：越过 `confirmThreshold` 则完成确认，否则弹回起点。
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
            // 无界宽约束下兜底为 260px，确保可计算有效的滑块最大行程 `maxTravel`（下限 1.0 防除零）。
            final maxWidth = constraints.maxWidth.isFinite
                ? constraints.maxWidth
                : 260.0;
            final maxTravel = (maxWidth - thumbSize - pad * 2).clamp(
              1.0,
              double.infinity,
            );

            return GestureDetector(
              behavior: HitTestBehavior.opaque,
              // 减动效/无障碍导航模式下允许直接点击触发确认，免除精细水平拖拽障碍。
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
                      // 拖至 96% 及以上时不等松手即刻完成确认，提升到底瞬间的爽快反馈。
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
                        // 中央引导/成功文案左右各预留滑块宽度 + 8px 安全区，避免被起始或终点态滑块遮挡。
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
                        // 玻璃圆形滑块：按归一化 `progress * maxTravel` 平移，确认后切换为绿色对勾状态。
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
