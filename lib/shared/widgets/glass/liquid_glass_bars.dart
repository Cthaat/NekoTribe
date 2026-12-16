// Liquid Glass 导航栏与分段条组件集：提供透明吸顶应用栏（`LiquidGlassAppBar` / `ScrollingGlassHeader`）、
// 圆形玻璃图标按钮（`LiquidGlassIconButton`）、带液态透镜拖拽弹簧物理与速度挤压形变的底部悬浮导航坞
// （`LiquidGlassNavDock` / `_LiquidLensPainter`）、与 `TabController` 双向联动的分段控制器
// （`LiquidGlassSegmentedControl`）以及浮层高度测量辅助函数（`measureGlassOverlay`）。

import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/physics.dart';
import 'package:flutter/services.dart';

import '../../motion/animated_count.dart';
import '../../theme/tokens.dart';
import '../safe_back_button.dart';
import 'liquid_glass_surface.dart';
import 'liquid_glass_tokens.dart';

/// 透明 Liquid Glass 顶部应用栏：关闭原生 `AppBar` 底色与阴影，将背景交由 `ScrollingGlassHeader` 随滚动渐显，
/// 默认自动挂载安全返回按钮 `SafeBackButton`。
class LiquidGlassAppBar extends StatelessWidget implements PreferredSizeWidget {
  const LiquidGlassAppBar({
    super.key,
    this.title,
    this.leading,
    this.actions,
    this.bottom,
    this.automaticallyImplyLeading = true,
  });

  /// 顶栏标题组件。
  final Widget? title;

  /// 自定义左侧操作位；为 `null` 且 `automaticallyImplyLeading` 为真时回退至 `SafeBackButton`。
  final Widget? leading;

  /// 右侧操作按钮列表。
  final List<Widget>? actions;

  /// 顶栏底部附加栏（如 TabBar 或搜索条），高度计入 `preferredSize`。
  final PreferredSizeWidget? bottom;

  /// 是否在未显式传入 `leading` 时自动注入返回按钮。
  final bool automaticallyImplyLeading;

  @override
  Size get preferredSize =>
      Size.fromHeight(kToolbarHeight + (bottom?.preferredSize.height ?? 0));

  @override
  Widget build(BuildContext context) => AppBar(
    toolbarHeight: kToolbarHeight,
    title: title,
    leading:
        leading ?? (automaticallyImplyLeading ? const SafeBackButton() : null),
    // 禁用 `AppBar` 默认返回按钮生成逻辑，统一由上方 `SafeBackButton` 控制导航回退安全性。
    automaticallyImplyLeading: false,
    actions: actions,
    bottom: bottom,
    backgroundColor: Colors.transparent,
    surfaceTintColor: Colors.transparent,
    elevation: 0,
    scrolledUnderElevation: 0,
    forceMaterialTransparency: true,
    flexibleSpace: const ScrollingGlassHeader(),
  );
}

/// Observe the body through Scaffold, since the toolbar is its sibling.
/// 滚动驱动的吸顶玻璃背板：通过 `Scaffold` 提供的 `ScrollNotificationObserver` 跨兄弟子树监听纵向滚动，
/// 在前 48px 滚动行程内将玻璃层与底部 1 物理像素高光分割线从透明平滑显现。
class ScrollingGlassHeader extends StatefulWidget {
  const ScrollingGlassHeader({super.key});
  @override
  State<ScrollingGlassHeader> createState() => _ScrollingGlassHeaderState();
}

/// 维护 `ScrollingGlassHeader` 对 `ScrollNotificationObserver` 的订阅生命周期与渐显不透明度。
class _ScrollingGlassHeaderState extends State<ScrollingGlassHeader> {
  ScrollNotificationObserverState? _observer;
  double _opacity = 0;

  /// 响应纵向滚动通知并换算 0..48px 内的归一化显现进度，同时过滤离屏非活跃分支的滚动事件。
  void _scrolled(ScrollNotification event) {
    if (event is! ScrollUpdateNotification || event.metrics.axis != Axis.vertical) return;
    // 跳过 `TickerMode` 关闭的隐藏标签页/路由通知，避免后台滚动造成当前顶栏闪烁。
    if (event.context != null && !TickerMode.valuesOf(event.context!).enabled) return;
    final metrics = event.metrics;
    // 反向滚动列表（`AxisDirection.up`）以 `extentAfter` 表示内容已滑过顶部的距离。
    final offset = metrics.axisDirection == AxisDirection.up ? metrics.extentAfter : metrics.extentBefore;
    final next = (offset / 48).clamp(0.0, 1.0);
    if (next != _opacity) setState(() => _opacity = next);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final observer = ScrollNotificationObserver.maybeOf(context);
    if (observer == _observer) return;
    _observer?.removeListener(_scrolled);
    _observer = observer?..addListener(_scrolled);
  }

  @override
  void dispose() {
    _observer?.removeListener(_scrolled);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Opacity(
    key: const ValueKey('header-glass-opacity'),
    opacity: _opacity,
    child: LiquidGlassSurface(
      preset: LiquidGlassPreset.stickyHeader,
      borderRadius: BorderRadius.zero,
      child: Align(
        alignment: Alignment.bottomCenter,
        child: Container(
          // 绘制精确 1 物理像素的底部高光分割线，高对比度模式下切换为高不透明度前景色。
          height: 1 / MediaQuery.devicePixelRatioOf(context),
          color: MediaQuery.highContrastOf(context)
              ? Theme.of(context).colorScheme.onSurface.withValues(alpha: .42)
              : Colors.white.withValues(alpha: Theme.of(context).brightness == Brightness.dark ? .18 : .76),
        ),
      ),
    ),
  );
}

/// 圆形 Liquid Glass 图标按钮：基于 `LiquidGlassPreset.iconButton`，内置透明 `InkWell` 圆形波纹、禁用态 0.38 透明度与去重语义标签。
class LiquidGlassIconButton extends StatelessWidget {
  const LiquidGlassIconButton({
    super.key,
    required this.icon,
    required this.onPressed,
    this.tooltip,
    this.size = 36,
    this.iconSize = 19,
    this.foregroundColor,
  });

  /// 中心图标组件。
  final Widget icon;

  /// 点击回调；为 `null` 时禁用交互并将图标降为 38% 透明度。
  final VoidCallback? onPressed;

  /// 可选长按提示与无障碍语义标签。
  final String? tooltip;

  /// 圆形按钮外框边长（默认 36px）。
  final double size;

  /// 合并给内部图标的尺寸（默认 19px）。
  final double iconSize;

  /// 自定义图标前景色，缺省使用 `colorScheme.onSurface`。
  final Color? foregroundColor;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final enabled = onPressed != null;
    final fg = foregroundColor ?? scheme.onSurface;

    Widget control = LiquidGlassSurface(
      preset: LiquidGlassPreset.iconButton,
      borderRadius: BorderRadius.circular(AppRadius.pill),
      interactive: enabled,
      child: SizedBox.square(
        dimension: size,
        child: Material(
          type: MaterialType.transparency,
          child: InkWell(
            customBorder: const CircleBorder(),
            onTap: onPressed,
            child: Center(
              child: IconTheme.merge(
                data: IconThemeData(
                  size: iconSize,
                  color: enabled ? fg : fg.withValues(alpha: 0.38),
                ),
                child: icon,
              ),
            ),
          ),
        ),
      ),
    );

    // 仅在提供非空 `tooltip` 时挂载提示，同时排除其自身语义交由最外层 `Semantics` 统一暴露。
    if (tooltip != null && tooltip!.isNotEmpty) {
      control = Tooltip(
        message: tooltip!,
        excludeFromSemantics: true,
        child: control,
      );
    }

    return Semantics(
      button: true,
      enabled: enabled,
      label: tooltip,
      child: control,
    );
  }
}

/// `LiquidGlassNavDock` 单个导航项的不可变配置描述（未选中/选中图标、文案与未读角标数）。
@immutable
class LiquidGlassNavItem {
  const LiquidGlassNavItem({
    required this.icon,
    required this.selectedIcon,
    required this.label,
    this.badgeCount = 0,
  });

  /// 未选中态图标。
  final IconData icon;

  /// 液态透镜覆盖权重 >= 0.5 时切换展示的选中态图标。
  final IconData selectedIcon;

  /// 导航项短文案及无障碍标签。
  final String label;

  /// 未读徽标计数，> 0 时以 `AnimatedCount` 展示（超过 99 显示 `99+`）。
  final int badgeCount;
}

/// 底部悬浮 Liquid Glass 导航坞（高度 62px）：支持点击、长按拖滑与横向拖滑三种交互方式，
/// 内部药丸透镜由位置、抬升与瞬时速度三路物理弹簧/控制器驱动，呈现边界橡皮筋阻尼、速度挤压拉伸与临近图标连续权重插值。
class LiquidGlassNavDock extends StatefulWidget {
  const LiquidGlassNavDock({
    super.key,
    required this.items,
    required this.selectedIndex,
    required this.onSelected,
  });

  /// 导航项列表；为空时渲染为空占位。
  final List<LiquidGlassNavItem> items;

  /// 外部受控的当前选中索引。
  final int selectedIndex;

  /// 用户点击或拖拽落位后的选中切换回调。
  final ValueChanged<int> onSelected;

  @override
  State<LiquidGlassNavDock> createState() => _LiquidGlassNavDockState();
}

/// 管理 `LiquidGlassNavDock` 的三路物理动效控制器、拖拽测速与键盘焦点状态。
class _LiquidGlassNavDockState extends State<LiquidGlassNavDock> with TickerProviderStateMixin {
  int get _selected => widget.selectedIndex.clamp(0, math.max(0, widget.items.length - 1));
  late int _target = _selected;
  // `_position` 为透镜连续槽位索引（可越界产生橡皮筋过冲）；`_lift` 为按压/拖拽抬升度（0..1）；`_speed` 为拖拽瞬时槽位速度。
  late final _position = AnimationController.unbounded(vsync: this, value: _target.toDouble());
  late final _lift = AnimationController.unbounded(vsync: this);
  late final _speed = AnimationController.unbounded(vsync: this);
  late final _motion = Listenable.merge([_position, _lift, _speed]);
  int? _hover, _focus;
  bool _reduced = false;
  Duration _lastMove = Duration.zero;
  // 记录底层指针时间戳，补足 `onLongPressMoveUpdate` 回调不携带 `sourceTimeStamp` 的测速缺口。
  Duration _pointerTime = Duration.zero;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _reduced = AppMotion.reduced(context);
    if (_reduced) {
      _lift.value = 0;
      _speed.value = 0;
      if (_hover == null) _position.value = _target.toDouble();
    }
  }

  @override
  void didUpdateWidget(covariant LiquidGlassNavDock oldWidget) {
    super.didUpdateWidget(oldWidget);
    // 当条目数量变化或外部程序化切换 `selectedIndex` 且与本地 `_target` 不一致时，中断悬停态并弹性对齐新索引。
    if (oldWidget.items.length != widget.items.length ||
        (oldWidget.selectedIndex != widget.selectedIndex && _target != _selected)) {
      _hover = null;
      _spring(_lift, AppMotion.liquidLensSpring, 0);
      _snap(_selected);
    }
  }

  @override
  void dispose() {
    _position.dispose();
    _lift.dispose();
    _speed.dispose();
    super.dispose();
  }

  /// 使用指定物理弹簧驱动无界控制器至 `end`；减动效模式或已静止在目标点时直接赋值跳过模拟。
  void _spring(
    AnimationController controller,
    SpringDescription spring,
    double end, [
    double velocity = 0,
  ]) {
    if (_reduced || (controller.value == end && velocity == 0)) {
      controller.value = end;
    } else {
      controller.animateWith(
        SpringSimulation(spring, controller.value, end, velocity, snapToEnd: true),
      );
    }
  }

  /// 更新目标索引并以限制在 `[-12, 12]` 槽/秒的初速度驱动透镜吸附，防止极速甩动导致过度震荡。
  void _snap(int index, [double velocity = 0]) {
    _target = index;
    _spring(_position, AppMotion.liquidSnapSpring, index.toDouble(), velocity.clamp(-12, 12));
  }

  /// 处理点击或键盘激活：轻触觉反馈、启动吸附弹簧并通知外部切换索引。
  void _tap(int index) {
    HapticFeedback.lightImpact();
    _snap(index);
    widget.onSelected(index);
  }

  /// 对原始槽位坐标 `x` 施加两端渐近指数橡皮筋阻尼（越界最大延伸 0.22 个槽位）；减动效模式下硬截断。
  double _track(double x) {
    final edge = x.clamp(0.0, widget.items.length - 1.0);
    final excess = x - edge;
    return _reduced ? edge : edge + excess.sign * 0.22 * (1 - math.exp(-excess.abs() / 0.22));
  }

  /// 处理长按/横拖启动与移动：抬升透镜、基于帧时间戳采样拖拽速度并安排 100ms 速度衰减，跨槽时触发轻震反馈。
  void _move(double raw, {bool start = false, Duration? timeStamp}) {
    if (!start && _hover == null) return;
    final x = _track(raw);
    final index = x.round().clamp(0, widget.items.length - 1);
    final now = timeStamp ?? _pointerTime;
    if (start) {
      _spring(_lift, AppMotion.liquidLensSpring, _reduced ? 0 : 1);
      _speed.value = 0;
    } else if (!_reduced && now > _lastMove) {
      final seconds = (now - _lastMove).inMicroseconds / Duration.microsecondsPerSecond;
      _speed.value = ((x - _position.value) / seconds).clamp(-12, 12);
      // 手指停顿后 100ms 内将速度归零，使被拉伸的液态透镜自然回缩为正圆胶囊。
      _speed.animateTo(0, duration: const Duration(milliseconds: 100));
    }
    if (start || index != _hover) HapticFeedback.selectionClick();
    _lastMove = now;
    _hover = index;
    _position.value = x;
  }

  /// 结束或取消拖拽：非取消时按 80ms 惯性前瞻投影目标槽位，降下透镜并携初速度吸附落位。
  void _end(double velocity, {bool cancel = false}) {
    if (_hover == null) return;
    final next = cancel
        ? _selected
        : (_position.value + velocity * 0.08).round().clamp(0, widget.items.length - 1);
    _hover = null;
    _speed.value = 0;
    _spring(_lift, AppMotion.liquidLensSpring, 0);
    _snap(next, velocity);
    if (!cancel) widget.onSelected(next);
  }

  @override
  Widget build(BuildContext context) {
    if (widget.items.isEmpty) return const SizedBox.shrink();
    final rtl = Directionality.of(context) == TextDirection.rtl;
    return SizedBox(
      height: 62,
      child: Stack(
        fit: StackFit.expand,
        clipBehavior: Clip.none,
        children: [
          // 外层悬浮导航坞玻璃底座（承担整条底栏的折射模糊与双层外阴影）。
          const LiquidGlassSurface(
            preset: LiquidGlassPreset.navDock,
            borderRadius: BorderRadius.all(Radius.circular(31)),
            child: SizedBox.expand(),
          ),
          Padding(
            padding: const EdgeInsets.all(4),
            child: LayoutBuilder(
              builder: (context, constraints) {
                final width = constraints.maxWidth / widget.items.length;
                if (width <= 0) return const SizedBox.shrink();
                // 将局部像素坐标与速度按 RTL 方向换算为居中对齐的连续槽位坐标与槽/秒速度。
                double slot(double dx) => (rtl ? constraints.maxWidth - dx : dx) / width - 0.5;
                double velocity(double dx) => (rtl ? -dx : dx) / width;
                return Listener(
                  onPointerDown: (e) => _pointerTime = e.timeStamp,
                  onPointerMove: (e) => _pointerTime = e.timeStamp,
                  onPointerCancel: (_) => _end(0, cancel: true),
                  child: GestureDetector(
                    behavior: HitTestBehavior.opaque,
                    // 语义树交由内部各 `_NavDockItemButton` 分别声明，避免外层手势探测拦截独立焦点节点。
                    excludeFromSemantics: true,
                    onTapUp: (e) =>
                        _tap(slot(e.localPosition.dx).round().clamp(0, widget.items.length - 1)),
                    onLongPressStart: (e) => _move(slot(e.localPosition.dx), start: true),
                    onLongPressMoveUpdate: (e) => _move(slot(e.localPosition.dx)),
                    onLongPressEnd: (e) => _end(velocity(e.velocity.pixelsPerSecond.dx)),
                    onHorizontalDragStart: (e) =>
                        _move(slot(e.localPosition.dx), start: true, timeStamp: e.sourceTimeStamp),
                    onHorizontalDragUpdate: (e) =>
                        _move(slot(e.localPosition.dx), timeStamp: e.sourceTimeStamp),
                    onHorizontalDragEnd: (e) => _end(velocity(e.primaryVelocity ?? 0)),
                    child: AnimatedBuilder(
                      animation: _motion,
                      builder: (context, _) => _buildTrack(context, width, rtl),
                    ),
                  ),
                );
              },
            ),
          ),
        ],
      ),
    );
  }

  /// 构建轨道内部两层：底层的速度形变液态透镜指示器，以及顶层随透镜距离连续插值颜色与缩放的导航按钮行。
  Widget _buildTrack(BuildContext context, double width, bool rtl) {
    final theme = Theme.of(context);
    // 拖拽中采用采样瞬时速度 `_speed`，自由滑动/吸附阶段采用弹簧控制器导出的物理速度 `_position.velocity`。
    final vx = _reduced ? 0.0 : (_hover == null ? _position.velocity : _speed.value);
    // 基于速度模长产生最高 16% 的横向拉伸，配合纵向 `1 / sqrt(1 + stretch)` 近似保持液滴面积守恒。
    final stretch = (vx.abs() * 0.022).clamp(0.0, 0.16);
    final lensScale = 1 + 0.10 * _lift.value;
    final progress = _lift.value.clamp(0.0, 1.0);
    return Stack(
      clipBehavior: Clip.none,
      fit: StackFit.expand,
      children: [
        PositionedDirectional(
          start: _position.value * width,
          top: 0,
          bottom: 0,
          width: width,
          child: Transform.scale(
            scaleX: (1 + stretch) * lensScale,
            scaleY: lensScale / math.sqrt(1 + stretch),
            child: CustomPaint(
              foregroundPainter: _LiquidLensPainter(
                progress,
                // 将运动方向速度折算为顶部高光弧的水平偏倾量（RTL 取反以匹配屏幕真实运动方向）。
                ((rtl ? -vx : vx) * 0.04).clamp(-0.35, 0.35),
                MediaQuery.highContrastOf(context),
              ),
              child: LiquidGlassSurface(
                preset: LiquidGlassPreset.pillIndicator,
                borderRadius: const BorderRadius.all(Radius.circular(27)),
                // 底座已做整条背板折射模糊，嵌套药丸关闭 `blurEnabled` 避免二次离屏采样开销。
                blurEnabled: false,
                lensProgress: progress,
                child: const SizedBox.expand(),
              ),
            ),
          ),
        ),
        Row(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            for (var i = 0; i < widget.items.length; i++)
              Expanded(
                child: _NavDockItemButton(
                  item: widget.items[i],
                  selected: i == _selected,
                  theme: theme,
                  scheme: theme.colorScheme,
                  // 计算当前槽位与透镜中心的接近度权重（0..1），实现透镜扫过时的平滑变色与图标微放大。
                  weight: (1 - (_position.value - i).abs()).clamp(0.0, 1.0),
                  iconGrowth: _reduced ? 0 : (_hover == null ? 0.05 : 0.14),
                  focused: _focus == i,
                  onFocus: (show) => setState(() {
                    if (show || _focus == i) _focus = show ? i : null;
                  }),
                  onTap: () => _tap(i),
                ),
              ),
          ],
        ),
      ],
    );
  }
}

/// 液态药丸透镜前景光学画笔：绘制内凹斜角高光描边、随速度偏倾的顶部镜面高光弧，
/// 并在抬升态（`progress > 0`）追加底部紫白焦散弧与外溢蓝色柔光晕。
class _LiquidLensPainter extends CustomPainter {
  const _LiquidLensPainter(this.progress, this.shift, this.highContrast);

  /// 透镜抬升进度 `progress`（0..1）及高光弧水平速度偏倾量 `shift`（-0.35..0.35）。
  final double progress, shift;

  /// 是否处于高对比度无障碍模式（放大描边宽度与不透明度增益）。
  final bool highContrast;

  @override
  void paint(Canvas canvas, Size size) {
    final bounds = Offset.zero & size;
    final rim = RRect.fromRectAndRadius(bounds.deflate(1.3), const Radius.circular(27));
    final gain = highContrast ? 1.45 : 1 + 0.35 * progress;
    final stroke = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = highContrast ? 2 : 1.3;
    // The inset bevel follows the capsule, with a dark lip and a cool lower reflection.
    // 沿胶囊内缩 1.3px 绘制竖向渐变斜角：中下部深色压边衔接底缘冰蓝环境反光。
    stroke.shader = LinearGradient(
      begin: Alignment.topCenter,
      end: Alignment.bottomCenter,
      colors: [
        Colors.transparent,
        const Color(0x26091426),
        const Color(0xffb4dcff).withValues(alpha: 0.54 * gain),
      ],
      stops: const [0.25, 0.87, 1],
    ).createShader(bounds);
    canvas.drawRRect(rim, stroke);
    stroke.shader = null;
    stroke.color = Colors.white.withValues(alpha: 0.64 * gain);
    stroke.strokeCap = StrokeCap.round;
    // 顶部细长白色高光弧随运动方向 `shift` 左右滑动，模拟曲面玻璃移动时的环境光追随。
    final center = size.width * (0.44 + shift * 0.25);
    final half = size.width * 0.13;
    canvas.drawPath(
      Path()
        ..moveTo(center - half, 3.4)
        ..quadraticBezierTo(center, 1.3, center + half, 2.7),
      stroke,
    );
    // 抬升拖拽态追加右下方次级淡紫焦散高光与胶囊底下的蓝色微散射光晕。
    if (progress > 0) {
      stroke.color = const Color(0xffe5d9ff).withValues(alpha: 0.45 * progress);
      canvas.drawPath(
        Path()
          ..moveTo(size.width * 0.58, size.height - 3.0)
          ..quadraticBezierTo(
            size.width * 0.67,
            size.height - 2,
            size.width * 0.74,
            size.height - 4,
          ),
        stroke,
      );
      final halo = Paint()
        ..color = const Color(0xff92caff).withValues(alpha: 0.30 * progress)
        ..maskFilter = const MaskFilter.blur(BlurStyle.normal, 3);
      canvas.drawOval(
        Rect.fromCenter(
          center: Offset(size.width / 2, size.height + 2),
          width: size.width * 0.60,
          height: 3,
        ),
        halo,
      );
    }
  }

  @override
  bool shouldRepaint(_LiquidLensPainter old) =>
      old.progress != progress || old.shift != shift || old.highContrast != highContrast;
}

/// 导航坞单个槽位视图：依据透镜接近权重 `weight` 连续插值图标/文字色与放大倍率，
/// 同时承载未读徽标、键盘焦点高亮环与独立无障碍 `Semantics` 节点。
class _NavDockItemButton extends StatelessWidget {
  const _NavDockItemButton({
    required this.item,
    required this.selected,
    required this.weight,
    required this.iconGrowth,
    required this.focused,
    required this.onFocus,
    required this.theme,
    required this.scheme,
    required this.onTap,
  });

  final LiquidGlassNavItem item;
  final bool selected;
  final double weight, iconGrowth;
  final bool focused;
  final ValueChanged<bool> onFocus;
  final ThemeData theme;
  final ColorScheme scheme;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final fg = Color.lerp(scheme.onSurfaceVariant, scheme.primary, weight)!;
    // 当透镜覆盖过半（`weight >= 0.5`）即提前切换为实心选中图标，使拖拽扫过过程更顺滑。
    final iconData = weight >= 0.5 ? item.selectedIcon : item.icon;
    Widget iconWidget = Transform.scale(
      scale: 1 + iconGrowth * weight,
      child: Icon(iconData, size: 21, color: fg),
    );

    if (item.badgeCount > 0) {
      iconWidget = Badge(
        backgroundColor: scheme.primary,
        textColor: scheme.onPrimary,
        label: AnimatedCount(
          count: item.badgeCount,
          format: (n) => n > 99 ? '99+' : '$n',
        ),
        child: iconWidget,
      );
    }

    // 绑定 `FocusableActionDetector` 支持桌面端 Tab 聚焦与回车/空格激活，内部文本用 `ExcludeSemantics` 防止重复播报。
    return Semantics(
      button: true,
      selected: selected,
      label: item.label,
      value: item.badgeCount > 0 ? '${item.badgeCount}' : null,
      onTap: onTap,
      child: FocusableActionDetector(
        mouseCursor: SystemMouseCursors.click,
        onShowFocusHighlight: onFocus,
        actions: {
          ActivateIntent: CallbackAction<ActivateIntent>(
            onInvoke: (_) {
              onTap();
              return null;
            },
          ),
        },
        child: DecoratedBox(
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(27),
            border: focused ? Border.all(color: scheme.primary, width: 2) : null,
          ),
          child: ExcludeSemantics(
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 4),
              child: Column(
                mainAxisAlignment: MainAxisAlignment.center,
                mainAxisSize: MainAxisSize.min,
                children: [
                  iconWidget,
                  const SizedBox(height: 2),
                  Text(
                    item.label,
                    maxLines: 1,
                    softWrap: false,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.labelMedium?.copyWith(
                      fontSize: 11,
                      height: 1.15,
                      fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
                      color: fg,
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// Owned by the TabController, which drops its listeners when disposed.
/// 为 `TabController` 挂接页签切换触觉反馈：仅在稳定索引 `controller.index` 真实改变时触发一次 `selectionClick`，
/// 监听器生命周期随 `TabController.dispose` 自动释放。
void enableTabHaptics(TabController controller) {
  var last = controller.index;
  controller.addListener(() {
    if (controller.index == last) return;
    last = controller.index;
    HapticFeedback.selectionClick();
  });
}

/// 泛型 Liquid Glass 分段选择器：具备与 `LiquidGlassNavDock` 同源的液态透镜拖拽、橡皮筋阻尼与速度拉伸物理，
/// 并可选绑定 `tabController` 实时跟随 `TabBarView` 横向手势滑页同步透镜位置与越界轻震反馈。
class LiquidGlassSegmentedControl<T> extends StatefulWidget {
  const LiquidGlassSegmentedControl({
    super.key,
    required this.options,
    required this.selected,
    required this.onSelect,
    this.height = 40,
    this.tabController,
  });

  /// 选项列表，每项为 `(业务枚举/键值, 展示文案)` 记录。
  final List<(T, String)> options;

  /// 当前受控选中键值。
  final T selected;

  /// 点击或拖选落位后的选中变更回调。
  final ValueChanged<T> onSelect;

  /// 控件总高度（默认 40px），外框与内层滑块圆角自动按高度折半生成胶囊形。
  final double height;

  /// 可选外部 `TabController`，传入后支持在手势左右滑动 `TabBarView` 时实时驱动透镜跟手位移。
  final TabController? tabController;

  @override
  State<LiquidGlassSegmentedControl<T>> createState() => _SegmentState<T>();
}

/// 管理 `LiquidGlassSegmentedControl` 的液态透镜物理控制器、手势拖选及 `TabController` 联动监听。
class _SegmentState<T> extends State<LiquidGlassSegmentedControl<T>> with TickerProviderStateMixin {
  int get _selected => math.max(0, widget.options.indexWhere((o) => o.$1 == widget.selected));
  late final _position = AnimationController.unbounded(vsync: this, value: _selected.toDouble());
  late final _lift = AnimationController.unbounded(vsync: this);
  late final _speed = AnimationController.unbounded(vsync: this);
  late final _motion = Listenable.merge([_position, _lift, _speed]);
  int? _dragIndex;
  Duration? _lastSample;
  bool _reduced = false;

  @override
  void initState() {
    super.initState();
    widget.tabController?.animation?.addListener(_pageMoved);
  }

  // 标记当前是否正处于跟随 `TabBarView` 交互滑页周期中，用于滑回静止 `offset == 0` 时收尾最后一次位置同步。
  bool _followingPage = false;
  int? _pageIndex;

  /// 监听 `tabController.animation` 同步滑页进度：
  /// 屏蔽分段栏自身拖拽及程序化跳转（`indexIsChanging`），仅在交互滑页偏移非零期间逐帧驱动 `_position` 并在跨过页中点时触发触觉轻震。
  void _pageMoved() {
    final tabs = widget.tabController!;
    if (_dragIndex != null || tabs.indexIsChanging) return;
    if (tabs.offset == 0 && !_followingPage) return;
    final position = tabs.animation!.value;
    final index = position.round();
    if (index != (_pageIndex ?? _selected)) HapticFeedback.selectionClick();
    _pageIndex = tabs.offset == 0 ? null : index;
    _followingPage = tabs.offset != 0;
    _position.value = position;
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _reduced = AppMotion.reduced(context);
    if (_reduced) {
      _speed.value = _lift.value = 0;
      _position.value = _selected.toDouble();
    }
  }

  @override
  void didUpdateWidget(covariant LiquidGlassSegmentedControl<T> oldWidget) {
    super.didUpdateWidget(oldWidget);
    // `TabController` 实例替换时及时解绑旧监听并重绑新实例。
    if (oldWidget.tabController != widget.tabController) {
      oldWidget.tabController?.animation?.removeListener(_pageMoved);
      widget.tabController?.animation?.addListener(_pageMoved);
    }
    // 外部选中值或选项集合变动时，终止拖拽并以当前速度连续衔接弹簧过渡到新索引。
    if (oldWidget.selected != widget.selected || oldWidget.options.length != widget.options.length ||
        oldWidget.options.indexWhere((o) => o.$1 == oldWidget.selected) != _selected) {
      _dragIndex = null;
      _spring(_lift, 0, AppMotion.liquidLensSpring);
      _spring(_position, _selected.toDouble(), AppMotion.liquidSnapSpring, _position.velocity);
    }
  }

  @override
  void dispose() {
    widget.tabController?.animation?.removeListener(_pageMoved);
    _position.dispose();
    _lift.dispose();
    _speed.dispose();
    super.dispose();
  }

  /// 使用物理弹簧过渡无界控制器至 `target`；减动效模式或无须运动时直接赋值。
  void _spring(AnimationController c, double target, SpringDescription spring, [double velocity = 0]) {
    if (_reduced || (c.value == target && velocity == 0)) {
      c.value = target;
    } else {
      c.animateWith(SpringSimulation(spring, c.value, target, velocity, snapToEnd: true));
    }
  }

  /// 处理分段条横向拖滑：施加 0.22 槽位上限的指数橡皮筋阻尼、采样瞬时速度并在 `AppMotion.micro` 内衰减归零。
  void _track(double raw, Duration? stamp) {
    final last = widget.options.length - 1;
    final edge = raw.clamp(0.0, last.toDouble());
    final extra = raw - edge;
    final next = _reduced ? edge : edge + extra.sign * .22 * (1 - math.exp(-extra.abs() / .22));
    final index = next.round().clamp(0, last);
    if (index != (_dragIndex ?? _selected)) HapticFeedback.selectionClick();
    if (!_reduced && stamp != null && _lastSample != null && stamp > _lastSample!) {
      final seconds = (stamp - _lastSample!).inMicroseconds / Duration.microsecondsPerSecond;
      _speed.value = ((next - _position.value) / seconds).clamp(-12, 12);
      _speed.animateTo(0, duration: AppMotion.micro);
    }
    _lastSample = stamp;
    _dragIndex = index;
    _position.value = next;
  }

  /// 拖拽释放/取消结算：按 80ms 甩动惯性预测目标槽位，降下透镜、弹性落位并在非取消时回传选中值。
  void _release([double velocity = 0, bool cancel = false]) {
    if (_dragIndex == null) return;
    final next = cancel ? _selected :
        (_position.value + .08 * velocity).round().clamp(0, widget.options.length - 1);
    if (!cancel && next != _dragIndex) HapticFeedback.selectionClick();
    _dragIndex = null;
    _lastSample = null;
    _speed.value = 0;
    _spring(_lift, 0, AppMotion.liquidLensSpring);
    _spring(_position, next.toDouble(), AppMotion.liquidSnapSpring, velocity.clamp(-12, 12));
    if (!cancel) widget.onSelect(widget.options[next].$1);
  }

  @override
  Widget build(BuildContext context) {
    if (widget.options.isEmpty) return const SizedBox.shrink();
    final scheme = Theme.of(context).colorScheme;
    final radius = BorderRadius.circular(widget.height / 2);
    return Container(
      height: widget.height, padding: const EdgeInsets.all(3),
      decoration: BoxDecoration(color: SocialColors.of(context).surfaceSubtle, borderRadius: radius),
      child: LayoutBuilder(builder: (context, bounds) {
        final width = bounds.maxWidth / widget.options.length;
        final rtl = Directionality.of(context) == TextDirection.rtl;
        double slot(double dx) => (rtl ? bounds.maxWidth - dx : dx) / width - .5;
        if (width <= 0) return const SizedBox.shrink();
        // 外层 `Listener` 在指针按下瞬间即刻抬升透镜，内部 `GestureDetector` 接管横向拖拽，`TextButton` 保留无障碍点击与焦点语义。
        return Listener(
          onPointerDown: (_) => _spring(_lift, _reduced ? 0 : 1, AppMotion.liquidLensSpring),
          onPointerUp: (_) => _spring(_lift, 0, AppMotion.liquidLensSpring),
          onPointerCancel: (_) => _spring(_lift, 0, AppMotion.liquidLensSpring),
          child: GestureDetector(
          excludeFromSemantics: true,
          onHorizontalDragStart: (e) => _track(slot(e.localPosition.dx), e.sourceTimeStamp),
          onHorizontalDragUpdate: (e) => _track(slot(e.localPosition.dx), e.sourceTimeStamp),
          onHorizontalDragEnd: (e) => _release((rtl ? -1 : 1) * (e.primaryVelocity ?? 0) / width),
          onHorizontalDragCancel: () => _release(0, true),
          child: AnimatedBuilder(animation: _motion, builder: (context, _) {
            final speed = _dragIndex == null ? _position.velocity : _speed.value;
            final stretch = _reduced ? 1.0 : 1 + (.022 * speed.abs()).clamp(0, .16);
            final lift = 1 + .06 * _lift.value;
            final progress = _lift.value.clamp(0.0, 1.0);
            return Stack(clipBehavior: Clip.none, fit: StackFit.expand, children: [
              // 移动药丸透镜：按 `lift * stretch` / `lift / stretch` 进行保面积挤压拉伸并叠加前景镜面反光。
              PositionedDirectional(start: width * _position.value, top: 0, bottom: 0, width: width,
                child: Transform.scale(key: const ValueKey('segment-lens'), scaleX: lift * stretch,
                  scaleY: lift / stretch, child: CustomPaint(
                    foregroundPainter: _LiquidLensPainter(progress, (speed * .04 * (rtl ? -1 : 1)).clamp(-.35, .35),
                      MediaQuery.highContrastOf(context)),
                    child: LiquidGlassSurface(preset: LiquidGlassPreset.pillIndicator, blurEnabled: false,
                      lensProgress: progress, borderRadius: BorderRadius.circular((widget.height - 6) / 2),
                      child: const SizedBox.expand()),
                  )),
              ),
              Row(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                for (final (i, option) in widget.options.indexed)
                  Expanded(child: Semantics(selected: i == _selected, child: TextButton(
                    style: TextButton.styleFrom(padding: const EdgeInsets.symmetric(horizontal: 4),
                      minimumSize: Size.zero, shape: const StadiumBorder(), splashFactory: NoSplash.splashFactory,
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap),
                    onPressed: () {
                      if (i != _selected) HapticFeedback.selectionClick();
                      widget.onSelect(option.$1);
                    },
                    child: Text(option.$2, maxLines: 1, overflow: TextOverflow.ellipsis,
                      style: Theme.of(context).textTheme.labelLarge?.copyWith(
                        // 文案颜色按当前槽位与透镜中心的距离连续插值，实现滑动时的无跳变高亮过渡。
                        color: Color.lerp(scheme.onSurfaceVariant, scheme.primary,
                          (1 - (_position.value - i).abs()).clamp(0, 1)),
                      )),
                  ))),
              ]),
            ]);
          }),
        ));
      }),
    );
  }
}

/// Reports the laid-out overlay height so only the end of the list reserves space.
/// 测量悬浮玻璃条（如底部导航坞或浮层操作条）的实际布局高度并在帧末回调上报：
/// 借助 `SizeChangedLayoutNotifier` 监听字号缩放或窗口旋转引发的尺寸变化，便于兄弟滚动列表仅在尾部精准预留防遮挡留白。
Widget measureGlassOverlay(
  Widget child,
  ValueChanged<double> onHeightChanged,
) => Builder(
  builder: (context) {
    // 延迟至 `addPostFrameCallback` 读取 `context.size`，避免在 build 阶段触发布局断言并校验 `context.mounted`。
    void report() {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (context.mounted) onHeightChanged(context.size!.height);
      });
    }

    report();
    return NotificationListener<SizeChangedLayoutNotification>(
      onNotification: (_) {
        report();
        return true;
      },
      child: SizeChangedLayoutNotifier(child: child),
    );
  },
);
