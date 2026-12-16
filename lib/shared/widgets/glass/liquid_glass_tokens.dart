// Liquid Glass 光学材质令牌层：定义全局强度档位、六类组件语义预设与不可变光学参数快照（`LiquidGlassSpec`），
// 并提供与 `shaders/liquid_glass.frag` 数学一致的 Rec.709 饱和度颜色矩阵，支撑着色器与模糊降级双管线。

import 'package:flutter/material.dart';

/// Liquid Glass 渲染强度档位：`standard` 开启边缘弯月面折射与高饱和增色，`subtle` 禁用着色器折射以降低视觉噪声与 GPU 开销。
enum LiquidGlassIntensity { standard, subtle }

/// Liquid Glass 组件语义预设，决定底色通透度、模糊半径、边缘折射幅度与投影策略。
enum LiquidGlassPreset {
  /// 底部悬浮导航坞（高折射、低模糊以保留折射层次，配双层外投影）。
  navDock,

  /// 滚动吸顶顶栏（无顶光和四周边框，避免与屏幕边缘产生割裂感）。
  stickyHeader,

  /// 通用悬浮卡片与主按钮。
  floatingIsland,

  /// 圆形玻璃图标按钮与 FAB。
  iconButton,

  /// 弹窗、底部弹层与 SnackBar 浮层（更高底色不透明度保障正文可读性）。
  popover,

  /// 导航坞/分段栏内部的选中药丸指示器（无折射无阴影，避免嵌套玻璃开销）。
  pillIndicator,
}

/// 解析完成后的不可变玻璃光学规格，被 `LiquidGlassSurface` 与 `_GlassBackdrop` 消费。
@immutable
class LiquidGlassSpec {
  const LiquidGlassSpec._({
    required this.blurSigma,
    required this.saturation,
    required this.tintColor,
    required this.topSheenAlpha,
    required this.rimTopAlpha,
    required this.rimBottomAlpha,
    required this.rimStrokeWidth,
    required this.bezelWidth,
    required this.refractionPx,
    required this.aberrationPx,
    required this.enableShadow,
    required this.enableRefraction,
  });

  /// 依据预设类型、当前 `ColorScheme` 明暗度及全局玻璃强度计算完整光学参数。
  factory LiquidGlassSpec.resolve(
    LiquidGlassPreset preset,
    ColorScheme scheme,
    LiquidGlassIntensity intensity,
  ) {
    final isDark = scheme.brightness == Brightness.dark;
    final subtle = intensity == LiquidGlassIntensity.subtle;
    // 按预设查表：依次为 (浅色底透明度, 深色底透明度, 折射倒角宽度, 折射偏移像素, 色散像素, 是否启用外阴影)。
    final (
      lightAlpha,
      darkAlpha,
      bezel,
      refraction,
      aberration,
      shadow,
    ) = switch (preset) {
      LiquidGlassPreset.navDock => (0.43, 0.32, 16.0, 12.0, 1.5, true),
      LiquidGlassPreset.stickyHeader => (0.64, 0.46, 8.0, 4.0, 0.5, false),
      LiquidGlassPreset.floatingIsland => (0.56, 0.38, 12.0, 7.0, 0.8, true),
      LiquidGlassPreset.iconButton => (0.58, 0.40, 8.0, 5.0, 0.6, true),
      LiquidGlassPreset.popover => (0.66, 0.56, 10.0, 6.0, 0.7, true),
      LiquidGlassPreset.pillIndicator => (0.16, 0.58, 0.0, 0.0, 0.0, false),
    };
    final pill = preset == LiquidGlassPreset.pillIndicator;
    final sticky = preset == LiquidGlassPreset.stickyHeader;
    // 药丸指示器直接以主题主色着色（暗色下混入深蓝底收敛亮度）；
    // 其余玻璃表面在冷白/深石板灰底色中仅混入 2%~3.5% 主色，保持清透中性且与主题呼应。
    final tint = pill
        ? (isDark
              ? Color.lerp(const Color(0xFF0E263E), scheme.primary, 0.24)!
              : scheme.primary)
        : Color.lerp(
            isDark ? const Color(0xFF141820) : const Color(0xFFFAFCFF),
            scheme.primary,
            isDark ? 0.035 : 0.02,
          )!;
    return LiquidGlassSpec._(
      // 导航坞在标准模式下仅施加 3px 轻模糊以突出折射边缘纹理，降级到柔和模式时提高至 8px 维持磨砂观感。
      blurSigma: preset == LiquidGlassPreset.navDock
          ? (subtle ? 8 : 3)
          : sticky
          ? 20
          : subtle
          ? 16
          : 22,
      saturation: subtle
          ? 1.25
          : isDark
          ? 1.72
          : 1.62,
      tintColor: tint.withValues(alpha: isDark ? darkAlpha : lightAlpha),
      // 吸顶顶栏关闭表面顶光与四周描边，由 `ScrollingGlassHeader` 单独绘制底部 1px 分割高光线。
      topSheenAlpha: sticky
          ? 0.0
          : pill
          ? (isDark ? 0.14 : 0.48)
          : isDark
          ? 0.11
          : 0.42,
      rimTopAlpha: sticky ? 0.0 : (isDark ? 0.34 : 0.88),
      rimBottomAlpha: sticky ? 0.0 : (isDark ? 0.18 : 0.52),
      rimStrokeWidth: sticky ? 0.0 : 1.1,
      bezelWidth: bezel,
      refractionPx: refraction,
      aberrationPx: aberration,
      enableShadow: shadow,
      // 柔和模式与嵌套药丸指示器不走着色器折射管线，避免多余离屏采样。
      enableRefraction: !subtle && !pill,
    );
  }

  /// 背板高斯模糊标准差（逻辑像素）。
  final double blurSigma;

  /// 背板色彩饱和度增幅系数（1.0 为原色，> 1.0 增强色彩通透感）。
  final double saturation;

  /// 已包含目标 Alpha 的表面半透明着色。
  final Color tintColor;

  /// 表面顶部斜向高光层最大不透明度。
  final double topSheenAlpha;

  /// 外缘镜面描边顶部高光不透明度。
  final double rimTopAlpha;

  /// 外缘镜面描边底部反光不透明度。
  final double rimBottomAlpha;

  /// 外缘镜面描边线宽（为 0 时跳过绘制）。
  final double rimStrokeWidth;

  /// GLSL 弯月面折射边缘带宽度（逻辑 dp），中心平坦区保持零形变以保证文字锐利。
  final double bezelWidth;

  /// GLSL 边缘法向折射最大采样偏移量（物理像素）。
  final double refractionPx;

  /// GLSL 红/蓝通道色散分离偏移量（物理像素）。
  final double aberrationPx;

  /// 是否在玻璃容器外侧绘制环境悬浮阴影。
  final bool enableShadow;

  /// 是否允许在支持平台上挂载 GLSL 折射着色器滤镜。
  final bool enableRefraction;
}

/// 构造 4x5 RGBA 饱和度增强颜色矩阵，按 ITU-R BT.709 亮度权重在灰度与原色间插值。
/// 供不支持 GLSL 着色器或柔和模式下的 `ColorFilter.matrix` 降级路径复用，与片段着色器 `saturateColor` 保持一致。
List<double> saturationColorMatrix(double saturation) {
  final inverse = 1 - saturation;
  final r = inverse * 0.2126;
  final g = inverse * 0.7152;
  final b = inverse * 0.0722;
  return [
    r + saturation,
    g,
    b,
    0,
    0,
    r,
    g + saturation,
    b,
    0,
    0,
    r,
    g,
    b + saturation,
    0,
    0,
    0,
    0,
    0,
    1,
    0,
  ];
}
