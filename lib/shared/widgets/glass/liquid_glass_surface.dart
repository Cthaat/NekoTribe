// Liquid Glass v3.2 核心渲染表面层：整合光学材质解析、动态触控高光追踪（`_GlassPress`）、
// 镜面外缘/内辉光绘制（`_SpecularRimPainter`）、以及基于合成层实时变换求解的 GLSL 折射背板（`_GlassBackdrop` / `_RefractionLayer`）；
// 在着色器未就绪或后端不支持时无缝降级至「高斯模糊 + Rec.709 饱和度矩阵」标准 `BackdropFilter` 管线。

import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/physics.dart';
import 'package:flutter/rendering.dart';

import '../../theme/tokens.dart';
import 'liquid_glass_shader.dart';
import 'liquid_glass_tokens.dart';

/// Liquid Glass 通用光学材质容器：按 `preset` 与主题动态组装背板模糊/折射、表面着色、顶部斜向反光、镜面描边与悬浮阴影。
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

  /// 语义预设类型，决定模糊半径、底色通透度、折射几何与阴影层级。
  final LiquidGlassPreset preset;

  /// 容器圆角，同时驱动裁剪区、镜面描边与 GLSL 圆角 SDF 半径。
  final BorderRadius borderRadius;

  /// 玻璃表面内部承载的子组件。
  final Widget child;

  /// 可选内边距，作用于着色与高光层之内。
  final EdgeInsetsGeometry? padding;

  /// 可选外边距，位于外投影与圆角裁剪之外。
  final EdgeInsetsGeometry? margin;

  /// 是否启用背板模糊/折射滤镜；嵌套在玻璃容器内部的指示器（如药丸滑块）应设为 `false` 以避免双层离屏合成开销。
  final bool blurEnabled;

  /// 是否开启触控按压微膨与光斑随指偏移交互。
  final bool interactive;

  /// 当 `interactive` 为真时的点击回调。
  final VoidCallback? onTap;

  /// 局部覆盖主题全局的 `SocialColors.glassIntensity`。
  final LiquidGlassIntensity? intensityOverride;

  /// 药丸指示器拖拽抬升进度（0.0 ~ 1.0），用于提升抬升瞬间的底色通透度。
  final double lensProgress;

  @override
  Widget build(BuildContext context) {
    // 非交互表面使用静态默认左上光源 `Alignment(-0.35, -1)` 与零按压高光，避免无谓的动画控制器开销。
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

  /// 依据当前主题、无障碍设置（高对比度/减动效）及触控高光参数构建完整多层玻璃视觉树。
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
    // 药丸指示器在拖拽抬升时按 `lensProgress` 降低至多 32% 的底色不透明度以增强「液态透镜」晶莹感；高对比度模式保持实底不稀释。
    final lensClarity =
        preset == LiquidGlassPreset.pillIndicator && !highContrast
        ? 1 - 0.32 * lensProgress.clamp(0.0, 1.0)
        : 1.0;
    // 减动效与高对比度模式依次补偿底色不透明度，确保低动态/强可读性场景下的前景对比度。
    final tintAlpha =
        (spec.tintColor.a * lensClarity +
                (AppMotion.reduced(context) ? 0.015 : 0.0) +
                (highContrast ? 0.22 : 0.0))
            .clamp(0.0, 0.92);
    final tint = spec.tintColor.withValues(alpha: tintAlpha);
    // 按压态 `highlight` 与高对比度共同抬升上下边缘高光亮度及描边粗细。
    final rimTopAlpha =
        (spec.rimTopAlpha + highlight * 0.07 + (highContrast ? 0.22 : 0.0))
            .clamp(0.0, 1.0);
    final rimBottomAlpha =
        (spec.rimBottomAlpha + highlight * 0.05 + (highContrast ? 0.18 : 0.0))
            .clamp(0.0, 1.0);
    final rimStrokeWidth = spec.rimStrokeWidth <= 0
        ? 0.0
        : (highContrast ? spec.rimStrokeWidth * 1.35 : spec.rimStrokeWidth);
    // 将顶部斜向高光的起止点按 `highlight` 权重向触点 `lightFocus` 偏移，并将终点水平镜像制造曲面追光感。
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
    // 玻璃本体片层：前景绘制外缘高光与内辉光，内部依次叠加半透明底色、顶部漫反射光斑及子组件。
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
          // 底部反光混入 32% 主题主色，模拟环境光穿过着色玻璃后的边缘二次折射。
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
    // 圆角裁剪并在 `blurEnabled` 开启时挂接背板模糊/折射层。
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
    // 外投影必须包在 `ClipRRect` 外部以防被裁切；导航坞额外叠加近距接触阴影增强悬浮层次。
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

/// 玻璃背板滤镜调度器：管理当前实例独占的 `FragmentShader` 句柄，
/// 在支持折射且着色器加载完成时走「高斯模糊 -> GLSL 弯月面折射与色散」组合管线，否则自动降级至「高斯模糊 -> Rec.709 饱和度颜色矩阵」。
class _GlassBackdrop extends StatefulWidget {
  const _GlassBackdrop({
    required this.spec,
    required this.cornerRadius,
    required this.child,
  });

  /// 当前玻璃表面的光学规格参数。
  final LiquidGlassSpec spec;

  /// 传递给着色器 SDF 的圆角半径（逻辑 dp）。
  final double cornerRadius;

  /// 叠加在背板滤镜之上的玻璃片层。
  final Widget child;

  @override
  State<_GlassBackdrop> createState() => _GlassBackdropState();
}

/// 维护 `_GlassBackdrop` 的着色器实例生命周期及几何 Uniform 缓存。
class _GlassBackdropState extends State<_GlassBackdrop> {
  // 每个背板持有独立的 `FragmentShader` 实例以隔离各自的屏幕坐标与尺寸 Uniform。
  ui.FragmentShader? _shader;

  @override
  void dispose() {
    _shader?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final spec = widget.spec;
    // 内层高斯模糊启用 `TileMode.clamp`，防止屏幕边界采样渗入黑边。
    final blur = ui.ImageFilter.blur(
      sigmaX: spec.blurSigma,
      sigmaY: spec.blurSigma,
      tileMode: TileMode.clamp,
    );
    // 降级组合滤镜：先模糊后按 Rec.709 饱和度矩阵增色，保持与着色器分支视觉一致。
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
        // 着色器仍在异步编译或运行时降级返回 `null` 时，立即回退到纯模糊增色路径保证首帧无闪烁。
        if (program == null) {
          return BackdropFilter(filter: fallback, child: widget.child);
        }
        final shader = _shader ??= program.fragmentShader();
        final view = View.of(context);
        // 在一次 build 周期内缓存上次合成时的几何四元组 `(origin, axisX, axisY, size)`，几何未变直接复用滤镜对象。
        (Offset, Offset, Offset, Size)? previous;
        late ui.ImageFilter filter;
        return _RefractionBackdrop(
          resolve: (box) {
            // 将组件局部逻辑坐标基点 `(0,0)` 与单位基向量 `(1,0)` / `(0,1)` 变换至物理像素坐标系，
            // 供片段着色器将引擎提供的整帧背板纹理坐标逆映射回组件局部 dp 空间求解 SDF。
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
            // Float 槽位 0..1 对应 `u_size`，由 Flutter 引擎在 `ImageFilter.shader` 执行时自动注入背板纹理尺寸；
            // 槽位 2..14 严格按 `shaders/liquid_glass.frag` 中的 uniform 声明顺序写入：
            // 2:u_corner_radius, 3:u_bezel_width, 4:u_refraction, 5:u_aberration,
            // 6-7:u_origin, 8-9:u_surface_size, 10-11:u_axis_x, 12-13:u_axis_y, 14:u_saturation。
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
            // 外层执行折射与色散着色器、内层先完成高斯模糊，确保折射采样到的是柔和的背景纹理。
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

/// 将动态背板滤镜求值回调桥接到自定义渲染对象 `_RenderRefractionBackdrop` 的薄包装 Widget。
class _RefractionBackdrop extends SingleChildRenderObjectWidget {
  const _RefractionBackdrop({required this.resolve, required super.child});

  /// 根据当前 `RenderBox` 的全局变换与尺寸动态生成最新 `ImageFilter` 的回调。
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

/// 强制独立合成层的代理渲染盒：在绘制阶段推入 `_RefractionLayer`，使折射几何随合成帧实时更新。
class _RenderRefractionBackdrop extends RenderProxyBox {
  _RenderRefractionBackdrop(this.resolve);

  /// 供合成层每帧调用的滤镜求值器。
  ui.ImageFilter Function(RenderBox) resolve;

  @override
  bool get alwaysNeedsCompositing => true;

  @override
  void paint(PaintingContext context, Offset offset) {
    // 复用既有 `_RefractionLayer` 实例以保留底层的 `BackdropFilterEngineLayer` 缓存句柄。
    layer ??= _RefractionLayer(() => resolve(this));
    context.pushLayer(layer!, super.paint, offset);
  }
}

// A retained subtree can move when an ancestor scrolls or animates, without
// repainting its child. Resolve the current transform while composing the scene.
/// 自定义合成层：通过 `alwaysNeedsAddToScene = true` 确保祖先滚动或位移动画期间无需重绘子树，
/// 即可在每次场景合成时实时重算着色器世界坐标变换并复用原生 `BackdropFilterEngineLayer`。
class _RefractionLayer extends ContainerLayer {
  _RefractionLayer(this.resolve);

  /// 合成阶段调用的滤镜解析闭包，返回携带最新全局坐标 Uniform 的 `ImageFilter`。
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

/// 玻璃外缘镜面高光与内侧微辉光前景画笔：在裁剪圆角内侧同心绘制双道渐变描边，塑造厚度与倒角反光。
class _SpecularRimPainter extends CustomPainter {
  const _SpecularRimPainter({
    required this.borderRadius,
    required this.begin,
    required this.end,
    required this.colors,
    required this.innerGlowColor,
    required this.strokeWidth,
  });

  /// 与容器一致的圆角定义，绘制前会调用 `scaleRadii()` 防止小尺寸下圆角重叠畸变。
  final BorderRadius borderRadius;

  /// 外缘及内辉光线性渐变的起始与终止对齐方向（随按压光源动态插值）。
  final Alignment begin;
  final Alignment end;

  /// 四段外缘高光渐变色（顶光 -> 中段微透 -> 暗过渡 -> 底部主色反光）。
  final List<Color> colors;

  /// 内层柔光描边颜色。
  final Color innerGlowColor;

  /// 外缘描边宽度（<= 0 时整层跳过绘制）。
  final double strokeWidth;

  @override
  void paint(Canvas canvas, Size size) {
    if (strokeWidth <= 0 || size.isEmpty) return;
    final bounds = Offset.zero & size;
    final baseRRect = borderRadius.toRRect(bounds).scaleRadii();
    // 内缩半个线宽使描边完整落在圆角裁剪边界之内，避免外缘半像素被 `ClipRRect` 切薄。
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
    // 内层微辉光向内再退 1.45 倍线宽；仅在容器尺寸足够容纳内缩矩形时绘制，避免退化反转圆角。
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

  /// 逐项比对几何、渐变方向与全部 4 个色标，避免 `List` 引用变化引发无效重绘。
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

/// 交互式玻璃按压物理包装器：追踪指针位置归一化为局部光源方向，并以临界阻尼弹簧驱动按压微膨（+2%）与高光增强。
class _GlassPress extends StatefulWidget {
  const _GlassPress({required this.builder, this.onTap});

  /// 子表面构建器，接收按压高光权重 `highlight`（0..1）与随指光源焦点 `lightFocus`。
  final Widget Function(
    BuildContext context,
    double highlight,
    Alignment lightFocus,
  )
  builder;

  /// 可选点击回调；为 `null` 时不挂载 `GestureDetector`，允许子组件自行接管手势（如 `InkWell`）。
  final VoidCallback? onTap;

  @override
  State<_GlassPress> createState() => _GlassPressState();
}

/// 管理 `_GlassPress` 的临界阻尼按压弹簧与局部光源坐标状态。
class _GlassPressState extends State<_GlassPress>
    with SingleTickerProviderStateMixin {
  // 无界弹簧控制器（0 = 静息态，1 = 按下态），保留按压中断时的当前速度以自然衔接回弹。
  late final _press = AnimationController.unbounded(vsync: this);
  Alignment _lightFocus = const Alignment(-0.35, -1);

  /// 以临界阻尼弹簧 `AppMotion.dampedSpring` 驱动按压进度平滑过渡至目标值。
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

  /// 将触点局部坐标归一化映射到 `[-1, 1]` 的 `Alignment` 坐标系，供高光与外缘描边实时追光。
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
    // 减动效模式下跳过指针追光与弹簧缩放，仅保留外层 `onTap` 点击语义。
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
                // 按压瞬间呈现 2% 的轻盈外膨而非传统内缩，呼应液态玻璃受力延展的物理隐喻。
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
