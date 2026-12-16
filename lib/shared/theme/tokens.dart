// 设计系统核心令牌定义：集中管理同心圆角阶梯（`AppRadius`）、网格间距标尺（`AppGap`）、
// 物理弹簧与缓动动效规范（`AppMotion`），以及通过 `ThemeExtension` 注入全树的社交语义调色板（`SocialColors`）。

import 'package:flutter/material.dart';

import '../widgets/glass/liquid_glass_tokens.dart';

/// Five-level concentric corner radii (`28 -> 26 -> 18 -> 14 / 999`).
/// 五级同心圆角令牌，保证嵌套容器由外到内保持视觉同心曲率。
abstract final class AppRadius {
  /// 外层画布、弹窗与底部弹层圆角（28px）。
  static const double canvas = 28.0;

  /// 主内容卡片圆角（26px）。
  static const double card = 26.0;

  /// 磁贴、浮窗菜单与 SnackBar 圆角（18px）。
  static const double tile = 18.0;

  /// 输入框、分段控件与列表项等内部元素圆角（14px）。
  static const double inner = 14.0;

  /// 芯片与胶囊全圆角（999px）。
  static const double chip = 999.0;
  static const double pill = 999.0;

  // 通用尺寸别名，便于旧组件与紧凑元素按 T-shirt 尺码引用。
  static const double xs = 8.0;
  static const double sm = inner;
  static const double md = inner;
  static const double lg = card;
  static const double xl = canvas;
}

/// Spacing scale tailored for Quiet Tonal Bento grids and cards.
/// 基于 4px 基准步进的五级间距标尺，用于卡片内边距与 Bento 栅格间隙。
abstract final class AppGap {
  static const double xs = 4.0;
  static const double sm = 8.0;
  static const double md = 12.0;
  static const double lg = 16.0;
  static const double xl = 24.0;
}

/// Critical-damping / glide motion tokens (`zeta ~= 0.88`, minimal overshoot).
/// 动效时长、缓动曲线与物理弹簧令牌，提供减动效模式检测及安全时长折算。
abstract final class AppMotion {
  /// 按钮态反馈与微交互时长（120ms）。
  static const Duration micro = Duration(milliseconds: 120);

  /// 轻量状态切换与选中高亮时长（160ms）。
  static const Duration fast = Duration(milliseconds: 160);

  /// 标准过渡时长（220ms）。
  static const Duration base = Duration(milliseconds: 220);

  /// 滑移过渡时长（220ms）。
  static const Duration glide = Duration(milliseconds: 220);

  /// 底部弹层展开/收起时长（280ms）。
  static const Duration sheet = Duration(milliseconds: 280);

  /// 点赞爆发微动效时长（260ms）。
  static const Duration likeBurst = Duration(milliseconds: 260);

  /// 列表错峰入场每项间隔（24ms）及最大错峰条目上限，防止长列表尾部等待过久。
  static const Duration staggerStep = Duration(milliseconds: 24);
  static const int staggerMaxItems = 8;

  /// 丝滑减速曲线，用于卡片与浮层平滑位移。
  static const Curve glideCurve = Cubic(0.22, 1.0, 0.36, 1.0);

  /// 底部弹层专用先快后缓曲线。
  static const Curve sheetCurve = Cubic(0.32, 0.72, 0.0, 1.0);
  static const Curve curve = Curves.easeOutCubic;
  static const Curve standardCurve = Curves.easeOutCubic;
  static const Curve emphasizedDecelerate = Curves.easeOutCubic;

  /// 临界阻尼弹簧（接近无过冲），用于按钮按压与通用位置复位。
  static const SpringDescription dampedSpring = SpringDescription(
    mass: 1,
    stiffness: 420,
    damping: 36,
  );

  /// Liquid Glass 指示器吸附与弹层回位弹簧（轻微弹性余韵）。
  static const liquidSnapSpring = SpringDescription(mass: 1, stiffness: 360, damping: 22);

  /// Liquid Glass 透镜按压抬升弹簧（更高刚度以保证跟手响应）。
  static const liquidLensSpring = SpringDescription(mass: 1, stiffness: 460, damping: 24);

  static const SpringDescription springSnappy = dampedSpring;

  /// 柔和低刚度弹簧，适用于大面积或慢速缓动回弹。
  static const SpringDescription springGentle = SpringDescription(
    mass: 1,
    stiffness: 280,
    damping: 30,
  );

  /// 判断当前上下文是否应启用减动效模式（系统关闭动画或开启无障碍导航时为真）。
  static bool reduced(BuildContext context) {
    final mq = MediaQuery.maybeOf(context);
    return (mq?.disableAnimations ?? false) ||
        (mq?.accessibleNavigation ?? false);
  }

  /// 将目标动效时长按减动效偏好折算：减动效开启时直接折叠为 `Duration.zero`。
  static Duration resolve(BuildContext context, Duration duration) =>
      reduced(context) ? Duration.zero : duration;
}

/// Quiet Tonal Bento palette extension (`L0 -> L1 -> L2 -> L3` + semantics).
/// 社交场景扩展色板：补充五级中性表面层级、互动行为语义色及全局 `glassIntensity` 透传通道。
@immutable
class SocialColors extends ThemeExtension<SocialColors> {
  const SocialColors({
    required this.shellFrame,
    required this.surfaceBase,
    required this.surfaceCard,
    required this.surfaceSubtle,
    required this.surfaceHover,
    required this.primarySoft,
    required this.inkTertiary,
    required this.gridLine,
    required this.like,
    required this.repost,
    required this.bookmark,
    required this.hover,
    required this.divider,
    required this.glassSurface,
    this.statusOnlineBg = const Color(0x2934C759),
    this.statusOnlineFg = const Color(0xFF34C759),
    this.glassIntensity = LiquidGlassIntensity.standard,
  });

  /// L0 外壳框架底色（如桌面端侧边导航轨）。
  final Color shellFrame;

  /// L1 页面基础画布底色（`Scaffold` 背景）。
  final Color surfaceBase;

  /// L2 内容卡片主表面底色。
  final Color surfaceCard;

  /// L3 柔和嵌套底色（输入框、标签、分段槽底）。
  final Color surfaceSubtle;

  /// 悬停态表面底色。
  final Color surfaceHover;

  /// 基于主题主色派生的低透明度柔和底色（选中胶囊、指示器背景）。
  final Color primarySoft;

  /// 三级弱化文字色（时间戳、辅助元信息）。
  final Color inkTertiary;

  /// 背景参考网格微弱线条色。
  final Color gridLine;

  /// 点赞语义色。
  final Color like;

  /// 转发语义色。
  final Color repost;

  /// 收藏语义色（动态对齐当前主题主色）。
  final Color bookmark;

  /// 通用悬停填充色。
  final Color hover;

  /// 极轻分割线色。
  final Color divider;

  /// 非着色器场景下的半透明玻璃基础覆盖色。
  final Color glassSurface;

  /// 在线/确认成功语义背景色。
  final Color statusOnlineBg;

  /// 在线/确认成功语义前景色。
  final Color statusOnlineFg;

  /// 随主题向下游 Liquid Glass 组件传递的全局玻璃渲染强度。
  final LiquidGlassIntensity glassIntensity;

  /// 默认浅色静态基准色板。
  static const SocialColors light = SocialColors(
    shellFrame: Color(0xFFE8ECF2),
    surfaceBase: Color(0xFFF2F4F7),
    surfaceCard: Color(0xFFFFFFFF),
    surfaceSubtle: Color(0xFFEEF1F6),
    surfaceHover: Color(0xFFE3E8F0),
    primarySoft: Color(0x1A007AFF),
    inkTertiary: Color(0xFF8E96A0),
    gridLine: Color(0x090F172A),
    like: Color(0xFFE5486D),
    repost: Color(0xFF10B981),
    bookmark: Color(0xFF007AFF),
    hover: Color(0xFFE3E8F0),
    divider: Color(0x0D0F172A),
    glassSurface: Color(0x99FFFFFF),
    statusOnlineBg: Color(0x2934C759),
    statusOnlineFg: Color(0xFF34C759),
  );

  /// 默认深色静态基准色板。
  static const SocialColors dark = SocialColors(
    shellFrame: Color(0xFF060709),
    surfaceBase: Color(0xFF090A0D),
    surfaceCard: Color(0xFF16181D),
    surfaceSubtle: Color(0xFF20232A),
    surfaceHover: Color(0xFF2A2E37),
    primarySoft: Color(0x268CC8FF),
    inkTertiary: Color(0xFF606770),
    gridLine: Color(0x09FFFFFF),
    like: Color(0xFFFB7185),
    repost: Color(0xFF34D399),
    bookmark: Color(0xFF8CC8FF),
    hover: Color(0xFF2A2E37),
    divider: Color(0x0DFFFFFF),
    glassSurface: Color(0x9916181D),
    statusOnlineBg: Color(0x2934C759),
    statusOnlineFg: Color(0xFF34C759),
  );

  /// 基于动态 `ColorScheme` 派生色板：保持中性表面不变，仅同步品牌主色派生项与玻璃强度。
  static SocialColors fromScheme(
    ColorScheme scheme, {
    required bool isDark,
    required LiquidGlassIntensity glassIntensity,
  }) {
    final base = isDark ? dark : light;
    return base.copyWith(
      primarySoft: scheme.primary.withValues(alpha: isDark ? 0.15 : 0.10),
      bookmark: scheme.primary,
      glassIntensity: glassIntensity,
    );
  }

  /// 从 `BuildContext` 安全获取 `SocialColors`；若主题未挂载该扩展则按亮度回退至默认常量。
  static SocialColors of(BuildContext context) {
    final theme = Theme.of(context);
    return theme.extension<SocialColors>() ??
        (theme.brightness == Brightness.dark ? dark : light);
  }

  /// 生成仅替换指定字段的色板副本。
  @override
  SocialColors copyWith({
    Color? shellFrame,
    Color? surfaceBase,
    Color? surfaceCard,
    Color? surfaceSubtle,
    Color? surfaceHover,
    Color? primarySoft,
    Color? inkTertiary,
    Color? gridLine,
    Color? like,
    Color? repost,
    Color? bookmark,
    Color? hover,
    Color? divider,
    Color? glassSurface,
    Color? statusOnlineBg,
    Color? statusOnlineFg,
    LiquidGlassIntensity? glassIntensity,
  }) {
    return SocialColors(
      shellFrame: shellFrame ?? this.shellFrame,
      surfaceBase: surfaceBase ?? this.surfaceBase,
      surfaceCard: surfaceCard ?? this.surfaceCard,
      surfaceSubtle: surfaceSubtle ?? this.surfaceSubtle,
      surfaceHover: surfaceHover ?? this.surfaceHover,
      primarySoft: primarySoft ?? this.primarySoft,
      inkTertiary: inkTertiary ?? this.inkTertiary,
      gridLine: gridLine ?? this.gridLine,
      like: like ?? this.like,
      repost: repost ?? this.repost,
      bookmark: bookmark ?? this.bookmark,
      hover: hover ?? this.hover,
      divider: divider ?? this.divider,
      glassSurface: glassSurface ?? this.glassSurface,
      statusOnlineBg: statusOnlineBg ?? this.statusOnlineBg,
      statusOnlineFg: statusOnlineFg ?? this.statusOnlineFg,
      glassIntensity: glassIntensity ?? this.glassIntensity,
    );
  }

  /// 主题动画过渡插值：所有颜色执行线性插值，离散枚举 `glassIntensity` 在中点 `t = 0.5` 切换。
  @override
  SocialColors lerp(covariant ThemeExtension<SocialColors>? other, double t) {
    if (other is! SocialColors) return this;
    return SocialColors(
      shellFrame: Color.lerp(shellFrame, other.shellFrame, t) ?? shellFrame,
      surfaceBase: Color.lerp(surfaceBase, other.surfaceBase, t) ?? surfaceBase,
      surfaceCard: Color.lerp(surfaceCard, other.surfaceCard, t) ?? surfaceCard,
      surfaceSubtle:
          Color.lerp(surfaceSubtle, other.surfaceSubtle, t) ?? surfaceSubtle,
      surfaceHover:
          Color.lerp(surfaceHover, other.surfaceHover, t) ?? surfaceHover,
      primarySoft: Color.lerp(primarySoft, other.primarySoft, t) ?? primarySoft,
      inkTertiary: Color.lerp(inkTertiary, other.inkTertiary, t) ?? inkTertiary,
      gridLine: Color.lerp(gridLine, other.gridLine, t) ?? gridLine,
      like: Color.lerp(like, other.like, t) ?? like,
      repost: Color.lerp(repost, other.repost, t) ?? repost,
      bookmark: Color.lerp(bookmark, other.bookmark, t) ?? bookmark,
      hover: Color.lerp(hover, other.hover, t) ?? hover,
      divider: Color.lerp(divider, other.divider, t) ?? divider,
      glassSurface:
          Color.lerp(glassSurface, other.glassSurface, t) ?? glassSurface,
      statusOnlineBg:
          Color.lerp(statusOnlineBg, other.statusOnlineBg, t) ?? statusOnlineBg,
      statusOnlineFg:
          Color.lerp(statusOnlineFg, other.statusOnlineFg, t) ?? statusOnlineFg,
      glassIntensity: t < 0.5 ? glassIntensity : other.glassIntensity,
    );
  }
}
