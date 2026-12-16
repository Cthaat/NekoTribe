// 全屏媒体灯箱预览模块：提供 `MediaLightboxItem` 数据模型与 `showMediaLightbox` 路由入口。
// 支持多图横向滑动切换、双指捏合与双击聚焦弹簧缩放、未放大态下拉关闭与回弹、键盘 Esc/方向键控制，
// 并严格维护手势互斥不变量：缩放倍率 > 1.05 时禁用翻页与下拉关闭，切页时重置当前缩放状态。

import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/physics.dart';
import 'package:flutter/services.dart';

import '../i18n/app_localizations.dart';
import '../theme/tokens.dart';
import 'app_avatar.dart';

/// 灯箱单张媒体条目描述，携带资源地址、说明文案（优先 `description` 其次 `altText`）及可选 `heroTag`。
class MediaLightboxItem {
  const MediaLightboxItem({required this.url, this.altText, this.description, this.heroTag});

  final Object? heroTag;
  final String url;
  final String? altText;
  final String? description;
}

/// 以非不透明淡入路由弹出全屏媒体灯箱，支持多图浏览与 `initialIndex` 越界钳位。
/// 若 `items` 为空则直接返回已完成 Future；减弱动效模式下转场时长归零。
Future<void> showMediaLightbox({
  required BuildContext context,
  required List<MediaLightboxItem> items,
  int initialIndex = 0,
}) {
  if (items.isEmpty) return Future.value();
  final reduced = AppMotion.reduced(context);
  final duration = reduced ? Duration.zero : const Duration(milliseconds: 280);
  return Navigator.of(context).push(PageRouteBuilder<void>(
    opaque: false,
    barrierDismissible: true,
    barrierLabel: MaterialLocalizations.of(context).modalBarrierDismissLabel,
    transitionDuration: duration,
    reverseTransitionDuration: duration,
    pageBuilder: (_, _, _) => _MediaLightboxOverlay(
      items: items,
      initialIndex: initialIndex.clamp(0, items.length - 1),
    ),
    transitionsBuilder: (_, animation, _, child) => FadeTransition(opacity: animation, child: child),
  ));
}

/// 灯箱全屏浮层主体，负责协调分页控制器、单页缩放矩阵、拖拽关闭动画与键盘快捷键。
class _MediaLightboxOverlay extends StatefulWidget {
  const _MediaLightboxOverlay({
    required this.items,
    required this.initialIndex,
  });

  final List<MediaLightboxItem> items;
  final int initialIndex;

  @override
  State<_MediaLightboxOverlay> createState() => _MediaLightboxOverlayState();
}

class _MediaLightboxOverlayState extends State<_MediaLightboxOverlay>
    with TickerProviderStateMixin {
  late int _index = widget.initialIndex;
  late final PageController _pageController = PageController(
    initialPage: widget.initialIndex,
  );
  final Map<int, TransformationController> _zoomControllers = {};
  late final AnimationController _dragResetController;
  late final AnimationController _zoomSpring;

  @override
  void initState() {
    super.initState();
    _dragResetController = AnimationController.unbounded(vsync: this)
      ..addListener(() => setState(() => _dragY = _dragResetController.value));
    _zoomSpring = AnimationController.unbounded(vsync: this)..addListener(_applyZoom);
  }
  Matrix4Tween? _zoomTween;
  Offset _zoomFocus = Offset.zero;
  double _dragY = 0;
  double _currentScale = 1;

  @override
  void dispose() {
    _pageController.dispose();
    _zoomSpring.dispose();
    _dragResetController.dispose();
    for (final controller in _zoomControllers.values) {
      controller.dispose();
    }
    super.dispose();
  }

  /// 为每个页面索引懒创建并缓存独立的 `TransformationController`，保留各页缩放矩阵句柄以便统一释放。
  TransformationController _controllerFor(int index) {
    return _zoomControllers.putIfAbsent(index, TransformationController.new);
  }

  /// 停止弹簧动画并将当前页缩放矩阵复位为单位矩阵，避免切页后残留放大状态锁死手势。
  void _resetCurrentZoom() {
    _zoomSpring.stop();
    _zoomControllers[_index]?.value = Matrix4.identity();
    if (_currentScale != 1.0) {
      setState(() => _currentScale = 1.0);
    }
  }

  /// 按步进 `delta`（如 -1/+1）切换上下张媒体，先重置缩放再根据动效设置选择跳页或平滑滚动。
  void _move(int delta) {
    final next = (_index + delta).clamp(0, widget.items.length - 1);
    if (next == _index) return;
    _resetCurrentZoom();
    if (_pageController.hasClients && AppMotion.reduced(context)) {
      _pageController.jumpToPage(next);
    } else if (_pageController.hasClients) {
      _pageController.animateToPage(
        next,
        duration: AppMotion.resolve(context, AppMotion.base),
        curve: AppMotion.glideCurve,
      );
    } else {
      setState(() => _index = next);
    }
  }

  /// 双击切换 1.0x 与 2.2x 缩放：放大时围绕最近一次双击坐标 `_zoomFocus` 进行平移对齐，
  /// 并使用 `AppMotion.liquidLensSpring` 驱动平滑弹簧插值。
  void _toggleDoubleTapZoom(int index) {
    final controller = _controllerFor(index);
    final target = controller.value.getMaxScaleOnAxis() > 1.05
        ? Matrix4.identity()
        : (Matrix4.diagonal3Values(2.2, 2.2, 1)
            ..setTranslationRaw(-1.2 * _zoomFocus.dx, -1.2 * _zoomFocus.dy, 0));
    _zoomTween = Matrix4Tween(begin: controller.value.clone(), end: target);
    if (AppMotion.reduced(context)) {
      _zoomSpring.value = 1;
    } else {
      _zoomSpring.animateWith(SpringSimulation(AppMotion.liquidLensSpring, 0, 1, 0, snapToEnd: true));
    }
  }

  /// 弹簧每帧回调：按当前插值进度更新缩放矩阵并同步 `_currentScale` 以切换手势开关。
  void _applyZoom() {
    final matrix = _zoomTween?.lerp(_zoomSpring.value);
    if (matrix == null) return;
    _controllerFor(_index).value = matrix;
    setState(() => _currentScale = matrix.getMaxScaleOnAxis());
  }

  /// 下拉距离与速度未达关闭阈值时，通过弹簧动画将媒体回弹至原位。
  void _animateDragBack() {
    if (AppMotion.reduced(context)) {
      setState(() => _dragY = 0);
    } else {
      _dragResetController.animateWith(SpringSimulation(AppMotion.liquidSnapSpring, _dragY, 0, 0, snapToEnd: true));
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final item = widget.items[_index];
    final hasMultiple = widget.items.length > 1;
    final hasPrevious = _index > 0;
    final hasNext = _index < widget.items.length - 1;
    // 根据纵向拖拽偏移量线性联动背景蒙层不透明度与内容缩小比例，提供拖拽关闭的视觉反馈
    final dragProgress = (_dragY.abs() / 360).clamp(0.0, 1.0);
    final backdropAlpha = (0.92 * (1 - dragProgress * 0.72)).clamp(0.24, 0.92);
    final dragScale = _dragY == 0
        ? 1.0
        : math.max(0.84, 1.0 - _dragY.abs() / 900.0);
    final caption = item.description ?? item.altText ?? '';

    // 绑定桌面端键盘快捷键：Esc 关闭灯箱，左右方向键切换媒体
    return CallbackShortcuts(
      bindings: <ShortcutActivator, VoidCallback>{
        const SingleActivator(LogicalKeyboardKey.escape): () =>
            Navigator.of(context).pop(),
        const SingleActivator(LogicalKeyboardKey.arrowLeft): () => _move(-1),
        const SingleActivator(LogicalKeyboardKey.arrowRight): () => _move(1),
      },
      child: Focus(
        autofocus: true,
        child: Material(
          type: MaterialType.transparency,
          child: Stack(
            fit: StackFit.expand,
            children: [
              GestureDetector(
                onTap: () => Navigator.of(context).pop(),
                child: ColoredBox(
                  color: Colors.black.withValues(alpha: backdropAlpha),
                ),
              ),
              Transform.translate(
                offset: Offset(0, _dragY),
                child: Transform.scale(
                  scale: dragScale,
                  child: GestureDetector(
                    behavior: HitTestBehavior.translucent,
                    // 仅在未放大（<= 1.05x）时允许纵向拖拽关闭，避免与放大后的自由平移手势冲突
                    onVerticalDragStart: _currentScale > 1.05 ? null : (_) => _dragResetController.stop(),
                    onVerticalDragUpdate: _currentScale > 1.05
                        ? null
                        : (details) {
                            setState(() => _dragY += details.delta.dy);
                          },
                    onVerticalDragEnd: _currentScale > 1.05
                        ? null
                        : (details) {
                            final velocity =
                                details.velocity.pixelsPerSecond.dy.abs();
                            // 位移超过 110px 或甩动速度超过 700px/s 即触发关闭，否则回弹归位
                            if (_dragY.abs() > 110 || velocity > 700) {
                              Navigator.of(context).pop();
                            } else {
                              _animateDragBack();
                            }
                          },
                    child: PageView.builder(
                      controller: _pageController,
                      // 放大态禁止左右翻页，让手势完全交由 InteractiveViewer 拖动图片局部区域
                      physics: _currentScale > 1.05
                          ? const NeverScrollableScrollPhysics()
                          : const BouncingScrollPhysics(),
                      itemCount: widget.items.length,
                      onPageChanged: (page) {
                        _resetCurrentZoom();
                        setState(() => _index = page);
                      },
                      itemBuilder: (context, index) {
                        final entry = widget.items[index];
                        final controller = _controllerFor(index);
                        return Center(
                          child: Padding(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 16,
                              vertical: 72,
                            ),
                            child: GestureDetector(
                              onDoubleTapDown: (tap) => _zoomFocus = tap.localPosition,
                              onDoubleTap: () => _toggleDoubleTapZoom(index),
                              child: InteractiveViewer(
                                transformationController: controller,
                                minScale: 1,
                                maxScale: 3.5,
                                panEnabled: _currentScale > 1.05,
                                onInteractionStart: (_) => _zoomSpring.stop(),
                                // 交互结束时同步最新缩放比，微小浮点抖动（<= 0.01）忽略以减少无谓重建
                                onInteractionEnd: (_) {
                                  final scale = controller.value
                                      .getMaxScaleOnAxis();
                                  if ((scale - _currentScale).abs() > 0.01) {
                                    setState(() => _currentScale = scale);
                                  }
                                },
                                child: ClipRRect(
                                  borderRadius: BorderRadius.circular(18),
                                  child: AppMediaImage(
                                    heroTag: entry.heroTag,
                                    url: entry.url,
                                    fit: BoxFit.contain,
                                    borderRadius: BorderRadius.zero,
                                  ),
                                ),
                              ),
                            ),
                          ),
                        );
                      },
                    ),
                  ),
                ),
              ),
              SafeArea(
                child: Align(
                  alignment: Alignment.topCenter,
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(16, 12, 16, 0),
                    child: Row(
                      children: [
                        _LightboxGlassPill(
                          child: Text(
                            hasMultiple
                                ? '${_index + 1} / ${widget.items.length}'
                                : l10n.t('media.lightbox_title'),
                            style: theme.textTheme.labelMedium?.copyWith(
                              color: Colors.white,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ),
                        const Spacer(),
                        _LightboxGlassIconButton(
                          tooltip: l10n.t('common.close'),
                          icon: const Icon(
                            Icons.close,
                            size: 20,
                            color: Colors.white,
                          ),
                          onPressed: () => Navigator.of(context).pop(),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
              if (hasPrevious)
                Align(
                  alignment: Alignment.centerLeft,
                  child: Padding(
                    padding: const EdgeInsets.only(left: 16),
                    child: _LightboxGlassIconButton(
                      tooltip: l10n.t('common.previous'),
                      icon: const Icon(
                        Icons.chevron_left,
                        size: 24,
                        color: Colors.white,
                      ),
                      onPressed: () => _move(-1),
                    ),
                  ),
                ),
              if (hasNext)
                Align(
                  alignment: Alignment.centerRight,
                  child: Padding(
                    padding: const EdgeInsets.only(right: 16),
                    child: _LightboxGlassIconButton(
                      tooltip: l10n.t('common.next'),
                      icon: const Icon(
                        Icons.chevron_right,
                        size: 24,
                        color: Colors.white,
                      ),
                      onPressed: () => _move(1),
                    ),
                  ),
                ),
              if (caption.isNotEmpty || hasMultiple)
                SafeArea(
                  child: Align(
                    alignment: Alignment.bottomCenter,
                    child: Padding(
                      padding: const EdgeInsets.fromLTRB(20, 0, 20, 16),
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          if (caption.isNotEmpty)
                            _LightboxGlassPill(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 14,
                                vertical: 8,
                              ),
                              child: ConstrainedBox(
                                constraints: const BoxConstraints(
                                  maxWidth: 560,
                                ),
                                child: Text(
                                  caption,
                                  textAlign: TextAlign.center,
                                  maxLines: 3,
                                  overflow: TextOverflow.ellipsis,
                                  style: theme.textTheme.bodySmall?.copyWith(
                                    color: Colors.white,
                                  ),
                                ),
                              ),
                            ),
                          if (hasMultiple) ...[
                            const SizedBox(height: 10),
                            _LightboxGlassPill(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 10,
                                vertical: 8,
                              ),
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  // 底部页码圆点最多渲染 8 个，防止超多图集时指示条溢出屏幕宽度
                                  for (
                                    var i = 0;
                                    i < math.min(widget.items.length, 8);
                                    i++
                                  )
                                    Padding(
                                      padding: const EdgeInsets.symmetric(
                                        horizontal: 3,
                                      ),
                                      child: AnimatedContainer(
                                        duration: AppMotion.resolve(
                                          context,
                                          AppMotion.fast,
                                        ),
                                        width: i == _index ? 18 : 7,
                                        height: 7,
                                        decoration: BoxDecoration(
                                          color: i == _index
                                              ? Colors.white
                                              : Colors.white.withValues(
                                                  alpha: 0.4,
                                                ),
                                          borderRadius: BorderRadius.circular(
                                            AppRadius.pill,
                                          ),
                                        ),
                                      ),
                                    ),
                                ],
                              ),
                            ),
                          ],
                        ],
                      ),
                    ),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 灯箱顶部计数器、底部图注与分页指示条共用的半透明暗色胶囊容器。
class _LightboxGlassPill extends StatelessWidget {
  const _LightboxGlassPill({
    required this.child,
    this.padding = const EdgeInsets.symmetric(horizontal: 14, vertical: 7),
  });

  final Widget child;
  final EdgeInsetsGeometry padding;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: padding,
      decoration: BoxDecoration(
        color: Colors.black.withValues(alpha: 0.5),
        borderRadius: BorderRadius.circular(AppRadius.pill),
        border: Border.all(color: Colors.white.withValues(alpha: 0.18)),
      ),
      child: child,
    );
  }
}

/// 灯箱关闭与左右翻页按钮共用的圆形半透明暗色图标按钮，支持可选 `Tooltip` 提示。
class _LightboxGlassIconButton extends StatelessWidget {
  const _LightboxGlassIconButton({
    required this.icon,
    required this.onPressed,
    this.tooltip,
  });

  final Widget icon;
  final VoidCallback onPressed;
  final String? tooltip;

  @override
  Widget build(BuildContext context) {
    final button = Material(
      color: Colors.black.withValues(alpha: 0.5),
      shape: const StadiumBorder(),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: onPressed,
        child: Container(
          width: 40,
          height: 40,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            shape: BoxShape.circle,
            border: Border.all(color: Colors.white.withValues(alpha: 0.18)),
          ),
          child: icon,
        ),
      ),
    );
    return tooltip == null ? button : Tooltip(message: tooltip!, child: button);
  }
}
