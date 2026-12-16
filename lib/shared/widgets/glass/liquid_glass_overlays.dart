// Liquid Glass 浮层与模态组件集合：基于 `LiquidGlassSurface` 提供悬浮按钮（`LiquidGlassFab`）、
// 弹簧入场模态弹窗（`showLiquidGlassDialog` / `LiquidGlassAlertContent`）、可下拉阻尼关闭的底部弹层
// （`showLiquidGlassBottomSheet`）以及悬浮玻璃 `liquidGlassSnackBar`，并统一透传主题与高对比度降级策略。

import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/physics.dart';

import '../../motion/pressable.dart';
import '../../theme/tokens.dart';
import 'liquid_glass_surface.dart';
import 'liquid_glass_tokens.dart';

/// 圆形 Liquid Glass 悬浮操作按钮（56×56），内置按压缩放物理反馈与语义/提示去重包装。
class LiquidGlassFab extends StatelessWidget {
  const LiquidGlassFab({super.key, required this.icon, required this.label, required this.onPressed});

  /// 中心图标。
  final IconData icon;

  /// 无障碍标签与长按提示文案。
  final String label;

  /// 点击回调。
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) => Tooltip(
    message: label,
    // 提示文本由外层 `Semantics` 统一播报，关闭 `Tooltip` 语义避免读屏重复朗读。
    excludeFromSemantics: true,
    child: Semantics(
      label: label, button: true,
      child: Pressable(
        onTap: onPressed, scale: 0.94,
        child: LiquidGlassSurface(
          preset: LiquidGlassPreset.iconButton,
          borderRadius: BorderRadius.circular(28),
          child: SizedBox.square(dimension: 56, child: Icon(icon, color: Theme.of(context).colorScheme.onSurface)),
        ),
      ),
    ),
  );
}

/// 将 `AppMotion.liquidSnapSpring` 物理弹簧采样到 `0..0.52s` 窗口内，封装为路由过渡可用的 `Curve`。
class _SpringCurve extends Curve {
  const _SpringCurve();
  static final _spring = SpringSimulation(AppMotion.liquidSnapSpring, 0, 1, 0);

  /// 将归一化动画进度 `t` 映射到 520ms 弹簧位移（欠阻尼特性带来轻微过冲弹性）。
  @override
  double transformInternal(double t) => _spring.x(t * 0.52);
}

/// 在根导航器上弹出 Liquid Glass 模态对话框，叠加柔和背景模糊与弹簧缩放/淡入过渡。
/// 主动捕获当前上下文到 `rootNavigator` 的 `InheritedTheme`，确保嵌套主题扩展（如 `SocialColors`）不丢失。
Future<T?> showLiquidGlassDialog<T>({
  required BuildContext context, required WidgetBuilder builder, bool barrierDismissible = true,
}) {
  final navigator = Navigator.of(context, rootNavigator: true);
  // 捕获跨导航边界的主题快照，避免弹窗挂入根 Overlay 后丢失局部主题配置。
  final themes = InheritedTheme.capture(from: context, to: navigator.context);
  return navigator.push(RawDialogRoute<T>(
    barrierLabel: MaterialLocalizations.of(context).modalBarrierDismissLabel,
    barrierDismissible: barrierDismissible,
    traversalEdgeBehavior: TraversalEdgeBehavior.closedLoop,
    barrierColor: Colors.black38,
    transitionDuration: AppMotion.resolve(context, const Duration(milliseconds: 360)),
    pageBuilder: (_, _, _) => themes.wrap(SafeArea(child: Dialog(
      backgroundColor: Colors.transparent,
      child: LiquidGlassSurface(
        preset: LiquidGlassPreset.popover,
        borderRadius: BorderRadius.circular(AppRadius.canvas),
        child: Builder(builder: builder),
      ),
    ))),
    transitionBuilder: (context, animation, _, child) {
      // 对话框主体从 0.94 倍经欠阻尼弹簧缩放到 1.0，并与全屏非拦截式柔焦蒙层同步推进。
      final scale = Tween(begin: 0.94, end: 1.0).chain(CurveTween(curve: const _SpringCurve()));
      return Stack(children: [
        Positioned.fill(child: IgnorePointer(child: _SoftBackdrop(progress: animation.value))),
        FadeTransition(opacity: animation, child: ScaleTransition(scale: animation.drive(scale), child: child)),
      ]);
    },
  ));
}

/// 弹窗与底部弹层背后的轻度高斯模糊蒙层（最大 sigma = 4）；高对比度模式下主动关闭模糊以保障视觉锐度。
class _SoftBackdrop extends StatelessWidget {
  const _SoftBackdrop({required this.progress});

  /// 路由过渡进度（0.0 ~ 1.0），线性调制背景模糊半径。
  final double progress;

  @override
  Widget build(BuildContext context) => MediaQuery.highContrastOf(context)
      ? const SizedBox.shrink()
      : BackdropFilter(filter: ui.ImageFilter.blur(sigmaX: 4 * progress, sigmaY: 4 * progress), child: const SizedBox.expand());
}

/// Dialog content owns its scroll view so the actions stay reachable above the keyboard.
/// Liquid Glass 对话框标准内容骨架（最大宽度 560px）：固定顶部标题与底部 `OverflowBar` 操作区，中间正文独立可滚以防软键盘遮挡按钮。
class LiquidGlassAlertContent extends StatelessWidget {
  const LiquidGlassAlertContent({super.key, required this.title, required this.content, this.actions = const []});

  /// 对话框标题与正文内容组件。
  final Widget title, content;

  /// 底部右对齐的操作按钮列表，窄屏下由 `OverflowBar` 自动纵向折行。
  final List<Widget> actions;

  @override
  Widget build(BuildContext context) => ConstrainedBox(
    constraints: const BoxConstraints(maxWidth: 560),
    child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Padding(padding: const EdgeInsets.fromLTRB(24, 24, 24, 12), child: Semantics(header: true, namesRoute: true,
        child: DefaultTextStyle(style: Theme.of(context).textTheme.titleLarge!, child: title))),
      Flexible(child: SingleChildScrollView(padding: const EdgeInsets.symmetric(horizontal: 24), child: content)),
      Padding(padding: const EdgeInsets.all(12), child: OverflowBar(alignment: MainAxisAlignment.end, children: actions)),
    ]),
  );
}

/// 弹出贴底悬浮的 Liquid Glass 底部弹层（最大宽度 640px），支持下滑阻尼拖拽关闭与柔焦背景联动。
Future<T?> showLiquidGlassBottomSheet<T>({required BuildContext context, required WidgetBuilder builder}) {
  final navigator = Navigator.of(context);
  // 捕获当前分支的 `InheritedTheme`，确保弹层内消费的动态色板与玻璃强度和触发页一致。
  final themes = InheritedTheme.capture(from: context, to: navigator.context);
  return navigator.push(RawDialogRoute<T>(
    barrierLabel: MaterialLocalizations.of(context).modalBarrierDismissLabel,
    transitionDuration: AppMotion.resolve(context, const Duration(milliseconds: 300)),
    traversalEdgeBehavior: TraversalEdgeBehavior.closedLoop,
    pageBuilder: (context, _, _) => themes.wrap(SafeArea(
      // 允许底部玻璃材质延伸至系统 Home Indicator 区域，避免底部出现硬切缝隙。
      bottom: false,
      child: Align(alignment: Alignment.bottomCenter,
        child: ConstrainedBox(constraints: const BoxConstraints(maxWidth: 640),
          child: _DraggableSheet(builder: builder))),
    )),
    transitionBuilder: (context, animation, _, child) => Stack(children: [
      Positioned.fill(child: IgnorePointer(child: _SoftBackdrop(progress: animation.value))),
      child,
    ]),
  ));
}

/// 底部弹层拖拽容器：叠加路由进出场位移动画与手势下拉阻尼偏移，未达关闭阈值时以物理弹簧回弹复位。
class _DraggableSheet extends StatefulWidget {
  const _DraggableSheet({required this.builder});

  /// 弹层主体内容构建器。
  final WidgetBuilder builder;

  @override
  State<_DraggableSheet> createState() => _DraggableSheetState();
}

/// 管理 `_DraggableSheet` 的纵向拖拽位移与弹簧复位逻辑。
class _DraggableSheetState extends State<_DraggableSheet> with SingleTickerProviderStateMixin {
  // 无界位移控制器（单位：逻辑像素，仅允许 >= 0 向下偏移）。
  late final _offset = AnimationController.unbounded(vsync: this);

  /// 路由入场先快后缓曲线（等效 `AppMotion.glideCurve`）。
  static const curve = Cubic(0.22, 1, 0.36, 1);

  @override
  void dispose() {
    _offset.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final route = ModalRoute.of(context)!;
    return SlideTransition(
      position: route.animation!.drive(Tween(begin: const Offset(0, 1), end: Offset.zero)
          .chain(CurveTween(curve: curve))),
      child: AnimatedBuilder(animation: _offset,
        builder: (_, child) => Transform.translate(offset: Offset(0, _offset.value), child: child),
        child: GestureDetector(
          onVerticalDragStart: (_) => _offset.stop(),
          // 施加 0.72 阻尼系数并禁止向上过拉（下界钳制为 0），提供沉稳的下拉手感。
          onVerticalDragUpdate: (drag) => _offset.value = (_offset.value + drag.delta.dy * 0.72).clamp(0, double.infinity),
          onVerticalDragEnd: (drag) {
            // 下拉超过自身高度 32% 或向下甩动速度超过 750 px/s 即关闭弹层，否则弹性回位。
            if (_offset.value > context.size!.height * 0.32 || drag.velocity.pixelsPerSecond.dy > 750) {
              Navigator.pop(context);
            } else {
              _restore();
            }
          },
          onVerticalDragCancel: _restore,
          child: Material(type: MaterialType.transparency, child: LiquidGlassSurface(
            preset: LiquidGlassPreset.popover,
            borderRadius: const BorderRadius.vertical(top: Radius.circular(AppRadius.canvas)),
            child: Column(mainAxisSize: MainAxisSize.min, children: [
              // 顶部拖拽指示胶囊（36×4）。
              Container(width: 36, height: 4, margin: const EdgeInsets.symmetric(vertical: 12),
                decoration: BoxDecoration(color: Theme.of(context).colorScheme.onSurfaceVariant, borderRadius: BorderRadius.circular(2))),
              Flexible(child: Builder(builder: widget.builder)),
            ]),
          )),
        ),
      ),
    );
  }

  /// 将未触发关闭的弹层平滑复位到贴底基准位；减动效模式下直接归零。
  void _restore() {
    if (AppMotion.reduced(context)) {
      _offset.value = 0;
    } else {
      _offset.animateWith(SpringSimulation(AppMotion.liquidSnapSpring, _offset.value, 0, 0, snapToEnd: true));
    }
  }
}

/// 构建悬浮式 Liquid Glass `SnackBar`：清空原生背景与阴影，在玻璃层内叠一层 64% 不透明 `surface` 底色以保障复杂背景下的文字可读性。
SnackBar liquidGlassSnackBar(BuildContext context, String message) {
  final scheme = Theme.of(context).colorScheme;
  return SnackBar(backgroundColor: Colors.transparent, elevation: 0, padding: EdgeInsets.zero,
    behavior: SnackBarBehavior.floating,
    content: LiquidGlassSurface(
      preset: LiquidGlassPreset.popover, borderRadius: BorderRadius.circular(AppRadius.tile),
      child: ColoredBox(color: scheme.surface.withValues(alpha: 0.64),
        child: Padding(padding: const EdgeInsets.symmetric(vertical: 14, horizontal: 18),
          child: Text(message, style: TextStyle(color: scheme.onSurface)))),
    ),
  );
}
