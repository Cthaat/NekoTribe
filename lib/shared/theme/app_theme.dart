// 全局主题系统与偏好状态管理：定义种子色、字号缩放、玻璃强度与紧凑模式等配置模型，
// 通过 Riverpod `ThemeController` 与 `SharedPreferences` 持久化用户外观偏好，
// 并由 `AppTheme` 统一派生亮/暗 Material 3 `ThemeData` 与社交语义色扩展（`SocialColors`）。

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../core/constants/storage_keys.dart';
import '../widgets/glass/liquid_glass_tokens.dart';
import 'tokens.dart';

/// 主题种子色候选项，用于在外观设置色板中绑定色值与国际化标签键。
class ThemeSeedOption {
  const ThemeSeedOption({required this.color, required this.labelKey});

  /// 作为 Material 3 动态调色起点的种子颜色。
  final Color color;

  /// 对应多语言词典中的颜色名称键（如 `theme.color.blue`）。
  final String labelKey;
}

/// 应用全局字号缩放档位，通过 `scale` 驱动顶层 `MediaQuery` 文字缩放比例。
enum AppFontSize {
  small(0.92),
  normal(1.0),
  large(1.12);

  const AppFontSize(this.scale);

  /// 相对于系统基准字号的倍率因子。
  final double scale;
}

/// 不可变的用户主题偏好快照，汇总明暗模式、品牌种子色、字号、玻璃强度与界面密度。
class AppThemePreference {
  const AppThemePreference({
    required this.mode,
    required this.seedColor,
    this.fontSize = AppFontSize.normal,
    this.glassIntensity = LiquidGlassIntensity.standard,
    this.compactMode = false,
  });

  /// 明暗模式策略（跟随系统 / 浅色 / 深色）。
  final ThemeMode mode;

  /// 归一化后的主题种子色（保证 Alpha 通道有效）。
  final Color seedColor;

  /// 当前字号缩放档位。
  final AppFontSize fontSize;

  /// Liquid Glass 材质渲染强度（标准折射或柔和轻量模式）。
  final LiquidGlassIntensity glassIntensity;

  /// 是否启用紧凑视觉密度以提升信息展示密度。
  final bool compactMode;

  /// 返回仅覆写指定偏好字段的新快照，未传入字段沿用当前值。
  AppThemePreference copyWith({
    ThemeMode? mode,
    Color? seedColor,
    AppFontSize? fontSize,
    LiquidGlassIntensity? glassIntensity,
    bool? compactMode,
  }) {
    return AppThemePreference(
      mode: mode ?? this.mode,
      seedColor: seedColor ?? this.seedColor,
      fontSize: fontSize ?? this.fontSize,
      glassIntensity: glassIntensity ?? this.glassIntensity,
      compactMode: compactMode ?? this.compactMode,
    );
  }
}

/// 全局主题偏好状态控制器：构造时自动从 `SharedPreferences` 异步水合历史配置，
/// 对外提供明暗模式、种子色、字号、玻璃强度与紧凑模式的修改与落盘能力。
class ThemeController extends StateNotifier<AppThemePreference> {
  ThemeController() : super(AppTheme.defaultPreference) {
    loaded = _load();
  }

  /// 首次本地配置水合的完成信号，供敏感写操作等待初始化结束以避免状态竞态覆盖。
  late final Future<void> loaded;

  // 启动水合：一次性读取本地持久化配置，在 `mounted` 守卫下整体替换状态。
  Future<void> _load() async {
    final prefs = await SharedPreferences.getInstance();
    final mode = _parseMode(prefs.getString(StorageKeys.themeMode));
    final seedColor = _parseSeedColor(prefs.getInt(StorageKeys.themeSeedColor));
    final fontSize = _parseFontSize(prefs.getString(StorageKeys.fontSize));
    // 仅当持久化值明确为 `subtle` 时启用柔和模式，其余未知值均兜底为标准模式。
    final glassIntensity =
        prefs.getString(StorageKeys.liquidGlassIntensity) ==
            LiquidGlassIntensity.subtle.name
        ? LiquidGlassIntensity.subtle
        : LiquidGlassIntensity.standard;
    if (!mounted) return;
    state = AppThemePreference(
      mode: mode,
      seedColor: seedColor,
      fontSize: fontSize,
      glassIntensity: glassIntensity,
      compactMode: prefs.getBool(StorageKeys.compactMode) ?? false,
    );
  }

  // 根据枚举名解析字号档位，遇到非法或缺失键值时安全回退到 `AppFontSize.normal`。
  AppFontSize _parseFontSize(String? raw) {
    return AppFontSize.values.firstWhere(
      (e) => e.name == raw,
      orElse: () => AppFontSize.normal,
    );
  }

  /// 切换明暗模式并立即更新内存状态与本地存储。
  Future<void> setMode(ThemeMode mode) async {
    state = state.copyWith(mode: mode);
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(StorageKeys.themeMode, mode.name);
  }

  /// 切换全局字号缩放档位并持久化到 `SharedPreferences`。
  Future<void> setFontSize(AppFontSize fontSize) async {
    state = state.copyWith(fontSize: fontSize);
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(StorageKeys.fontSize, fontSize.name);
  }

  /// 切换 Liquid Glass 强度模式；先等待初始水合完成，防止启动期间并发写被 `_load` 回滚。
  Future<void> setGlassIntensity(LiquidGlassIntensity intensity) async {
    await loaded;
    if (!mounted) return;
    state = state.copyWith(glassIntensity: intensity);
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(StorageKeys.liquidGlassIntensity, intensity.name);
  }

  /// 切换紧凑界面模式；同样等待初始水合完成后再提交更新与持久化。
  Future<void> setCompactMode(bool value) async {
    await loaded;
    if (!mounted) return;
    state = state.copyWith(compactMode: value);
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(StorageKeys.compactMode, value);
  }

  /// 设置自定义或预设种子色，先做 Alpha 归一化再以 32 位 ARGB 整型落盘。
  Future<void> setSeedColor(Color color) async {
    final normalized = _normalizeSeedColor(color);
    state = state.copyWith(seedColor: normalized);
    final prefs = await SharedPreferences.getInstance();
    await prefs.setInt(StorageKeys.themeSeedColor, normalized.toARGB32());
  }

  // 解析主题模式字符串，未知值默认回退为跟随系统。
  static ThemeMode _parseMode(String? raw) {
    switch (raw) {
      case 'light':
        return ThemeMode.light;
      case 'dark':
        return ThemeMode.dark;
      default:
        return ThemeMode.system;
    }
  }

  // 解析存储的 32 位 ARGB 整数，越界或为空时回退至默认品牌蓝。
  static Color _parseSeedColor(int? raw) {
    if (raw == null || raw < 0 || raw > 0xFFFFFFFF) {
      return AppTheme.defaultSeedColor;
    }
    return _normalizeSeedColor(Color(raw));
  }

  // 归一化种子色：校验 ARGB 范围，并将全透明色（常见于仅含 RGB 的 24 位值）补齐不透明通道。
  static Color _normalizeSeedColor(Color color) {
    final argb = color.toARGB32();
    if (argb < 0 || argb > 0xFFFFFFFF) {
      return AppTheme.defaultSeedColor;
    }
    if ((argb & 0xFF000000) == 0) {
      return Color(argb | 0xFF000000);
    }
    return color;
  }
}

/// 全局主题状态 Riverpod Provider，供 `MaterialApp` 根节点与外观设置页订阅和修改。
final themeProvider =
    StateNotifierProvider<ThemeController, AppThemePreference>(
      (ref) => ThemeController(),
    );

/// 静态主题构建工厂，将用户偏好、种子色与 `SocialColors` 令牌编译为完整的 Material 3 `ThemeData`。
class AppTheme {
  AppTheme._();

  /// 默认品牌主色（Apple 系统蓝）。
  static const Color defaultSeedColor = Color(0xFF007AFF);

  // 历史版本使用的旧版默认蓝，用于新老数据迁移时保持一致的主色映射策略。
  static const Color _legacyBlueSeedColor = Color(0xFF2563EB);

  // 跨平台 CJK 字体回退链，确保 Windows/macOS/Linux/Web 下的中文字形清晰统一。
  static const List<String> _cjkFontFallback = [
    'Microsoft YaHei UI',
    'Microsoft YaHei',
    'PingFang SC',
    'Hiragino Sans GB',
    'Noto Sans SC',
    'Noto Sans CJK SC',
    'SimHei',
    'Arial Unicode MS',
    'sans-serif',
  ];

  /// 首次启动且尚无本地持久化记录时使用的默认主题偏好。
  static const AppThemePreference defaultPreference = AppThemePreference(
    mode: ThemeMode.system,
    seedColor: defaultSeedColor,
    glassIntensity: LiquidGlassIntensity.standard,
  );

  /// 外观设置页提供的内置预设种子色列表。
  static const List<ThemeSeedOption> seedOptions = [
    ThemeSeedOption(color: Color(0xFF007AFF), labelKey: 'theme.color.blue'),
    ThemeSeedOption(color: Color(0xFFEC4899), labelKey: 'theme.color.pink'),
    ThemeSeedOption(color: Color(0xFF16A34A), labelKey: 'theme.color.green'),
    ThemeSeedOption(color: Color(0xFFF59E0B), labelKey: 'theme.color.amber'),
    ThemeSeedOption(color: Color(0xFF7C3AED), labelKey: 'theme.color.violet'),
    ThemeSeedOption(color: Color(0xFF0F766E), labelKey: 'theme.color.teal'),
  ];

  /// 构建浅色模式 `ThemeData`。
  static ThemeData light([
    Color seedColor = defaultSeedColor,
    LiquidGlassIntensity glassIntensity = LiquidGlassIntensity.standard,
    bool compact = false,
  ]) {
    return _theme(
      Brightness.light,
      seedColor,
      glassIntensity,
      compact: compact,
    );
  }

  /// 构建深色模式 `ThemeData`。
  static ThemeData dark([
    Color seedColor = defaultSeedColor,
    LiquidGlassIntensity glassIntensity = LiquidGlassIntensity.standard,
    bool compact = false,
  ]) {
    return _theme(Brightness.dark, seedColor, glassIntensity, compact: compact);
  }

  // 判断种子色是否属于当前默认蓝或旧版默认蓝，以便应用定制高对比蓝映射。
  static bool _isDefaultBlue(Color seedColor) {
    final argb = seedColor.toARGB32();
    return argb == defaultSeedColor.toARGB32() ||
        argb == _legacyBlueSeedColor.toARGB32();
  }

  // 根据明暗模式校准主色：浅色直接使用种子色；深色下默认蓝采用高可读冰蓝，
  // 其余自定义种子色通过 HSL 钳制亮度 `[0.64, 0.72]` 与饱和度 `[0.75, 0.95]` 防止暗底对比不足或过曝。
  static Color _resolvePrimary(Color seedColor, bool isDark) {
    final defaultBlue = _isDefaultBlue(seedColor);
    if (!isDark) {
      return defaultBlue ? defaultSeedColor : seedColor;
    }
    if (defaultBlue) {
      return const Color(0xFF8CC8FF);
    }
    final hsl = HSLColor.fromColor(seedColor);
    return hsl
        .withLightness(hsl.lightness.clamp(0.64, 0.72))
        .withSaturation(hsl.saturation.clamp(0.75, 0.95))
        .toColor();
  }

  // 组装完整的 Material 3 主题：以 `fidelity` 方案起步，再手工覆写 Quiet Tonal Bento
  // 中性表面层阶、组件圆角形态与交互态覆盖色。
  static ThemeData _theme(
    Brightness brightness,
    Color seedColor,
    LiquidGlassIntensity glassIntensity, {
    bool compact = false,
  }) {
    final isDark = brightness == Brightness.dark;
    final resolvedPrimary = _resolvePrimary(seedColor, isDark);
    final rawScheme = ColorScheme.fromSeed(
      seedColor: _isDefaultBlue(seedColor) ? defaultSeedColor : seedColor,
      brightness: brightness,
      dynamicSchemeVariant: DynamicSchemeVariant.fidelity,
    );
    // 手工锁定中性灰阶容器（`surface` 至 `surfaceContainerHighest`）与描边色，
    // 防止种子色动态染色污染卡片背景，保持高克制的灰阶层级对比。
    final scheme = rawScheme.copyWith(
      primary: resolvedPrimary,
      onPrimary: isDark ? const Color(0xFF081829) : Colors.white,
      primaryContainer: resolvedPrimary.withValues(alpha: isDark ? 0.16 : 0.10),
      onPrimaryContainer: isDark
          ? resolvedPrimary
          : HSLColor.fromColor(resolvedPrimary).withLightness(0.28).toColor(),
      secondaryContainer: isDark
          ? const Color(0xFF20232A)
          : const Color(0xFFEEF1F6),
      onSecondaryContainer: isDark
          ? const Color(0xFFECEDEF)
          : const Color(0xFF111418),
      surface: isDark ? const Color(0xFF090A0D) : const Color(0xFFF2F4F7),
      surfaceContainerLowest: isDark
          ? const Color(0xFF16181D)
          : const Color(0xFFFFFFFF),
      surfaceContainerLow: isDark
          ? const Color(0xFF16181D)
          : const Color(0xFFFFFFFF),
      surfaceContainer: isDark
          ? const Color(0xFF20232A)
          : const Color(0xFFEEF1F6),
      surfaceContainerHigh: isDark
          ? const Color(0xFF2A2E37)
          : const Color(0xFFE3E8F0),
      surfaceContainerHighest: isDark
          ? const Color(0xFF333843)
          : const Color(0xFFD8DFEA),
      onSurface: isDark ? const Color(0xFFECEDEF) : const Color(0xFF111418),
      onSurfaceVariant: isDark
          ? const Color(0xFF949BA4)
          : const Color(0xFF5E6670),
      outline: isDark ? const Color(0xFF2E333E) : const Color(0xFFD6DCE5),
      outlineVariant: isDark
          ? const Color(0xFF22262F)
          : const Color(0xFFE6E9EF),
    );
    // 派生并注入社交业务语义色与玻璃强度扩展，供下游所有卡片与玻璃组件读取。
    final social = SocialColors.fromScheme(
      scheme,
      isDark: isDark,
      glassIntensity: glassIntensity,
    );
    final textTheme = _textTheme(scheme, isDark);
    // 统一按钮与交互控件的态叠层透明度：禁用全透、按压 20%、聚焦 15%、悬停 7%。
    final buttonHover = scheme.onSurface.withValues(alpha: 0.07);
    final buttonFocus = scheme.onSurface.withValues(alpha: 0.15);
    final buttonPress = scheme.onSurface.withValues(alpha: 0.20);
    final buttonOverlay = WidgetStateProperty.resolveWith<Color?>((states) {
      if (states.contains(WidgetState.disabled)) return Colors.transparent;
      if (states.contains(WidgetState.pressed)) return buttonPress;
      if (states.contains(WidgetState.focused)) return buttonFocus;
      if (states.contains(WidgetState.hovered)) return buttonHover;
      return null;
    });

    return ThemeData(
      useMaterial3: true,
      brightness: brightness,
      colorScheme: scheme,
      scaffoldBackgroundColor: social.surfaceBase,
      canvasColor: social.surfaceBase,
      visualDensity: compact ? VisualDensity.compact : VisualDensity.standard,
      // Web 端显式指定微软雅黑主字体以改善 Windows 浏览器下的中文抗锯齿表现。
      fontFamily: kIsWeb ? 'Microsoft YaHei UI' : null,
      fontFamilyFallback: _cjkFontFallback,
      textTheme: textTheme,
      primaryTextTheme: textTheme,
      splashFactory: InkRipple.splashFactory,
      hoverColor: buttonHover,
      focusColor: buttonFocus,
      highlightColor: buttonPress,
      extensions: [social],
      // Apple 平台沿用 Cupertino 侧滑转场，其余桌面与移动端统一采用前向渐隐转场。
      pageTransitionsTheme: const PageTransitionsTheme(
        builders: {
          TargetPlatform.iOS: CupertinoPageTransitionsBuilder(),
          TargetPlatform.macOS: CupertinoPageTransitionsBuilder(),
          TargetPlatform.android: FadeForwardsPageTransitionsBuilder(),
          TargetPlatform.windows: FadeForwardsPageTransitionsBuilder(),
          TargetPlatform.linux: FadeForwardsPageTransitionsBuilder(),
          TargetPlatform.fuchsia: FadeForwardsPageTransitionsBuilder(),
        },
      ),
      dividerTheme: DividerThemeData(
        color: social.divider,
        thickness: 1,
        space: 1,
      ),
      appBarTheme: AppBarTheme(
        centerTitle: false,
        elevation: 0,
        scrolledUnderElevation: 0,
        backgroundColor: social.surfaceBase,
        surfaceTintColor: Colors.transparent,
        foregroundColor: scheme.onSurface,
        titleTextStyle: textTheme.titleLarge?.copyWith(
          fontWeight: FontWeight.w600,
          letterSpacing: -0.2,
        ),
        toolbarHeight: 54,
        iconTheme: IconThemeData(color: scheme.onSurface, size: 22),
      ),
      // 卡片/输入框/浮层统一取消默认阴影与 M3 surfaceTint，改用色阶差与超椭圆圆角区分层次。
      cardTheme: CardThemeData(
        elevation: 0,
        margin: EdgeInsets.zero,
        color: social.surfaceCard,
        surfaceTintColor: Colors.transparent,
        shape: RoundedSuperellipseBorder(
          borderRadius: BorderRadius.circular(AppRadius.card),
        ),
      ),
      inputDecorationTheme: InputDecorationTheme(
        filled: true,
        fillColor: social.surfaceSubtle,
        isDense: true,
        contentPadding: const EdgeInsets.symmetric(
          horizontal: AppGap.lg,
          vertical: 14,
        ),
        hintStyle: textTheme.bodyMedium?.copyWith(
          color: scheme.onSurfaceVariant,
        ),
        labelStyle: textTheme.bodyMedium?.copyWith(
          color: scheme.onSurfaceVariant,
        ),
        floatingLabelStyle: textTheme.bodyMedium?.copyWith(
          color: scheme.primary,
          fontWeight: FontWeight.w500,
        ),
        border: OutlineInputBorder(
          borderRadius: BorderRadius.circular(AppRadius.md),
          borderSide: BorderSide.none,
        ),
        enabledBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(AppRadius.md),
          borderSide: BorderSide.none,
        ),
        focusedBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(AppRadius.md),
          borderSide: BorderSide(color: scheme.primary, width: 2),
        ),
        errorBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(AppRadius.md),
          borderSide: BorderSide(color: scheme.error),
        ),
        focusedErrorBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(AppRadius.md),
          borderSide: BorderSide(color: scheme.error, width: 2),
        ),
      ),
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(
          minimumSize: const Size(0, 44),
          padding: const EdgeInsets.symmetric(horizontal: 22, vertical: 12),
          shape: const StadiumBorder(),
          animationDuration: AppMotion.micro,
          textStyle: textTheme.labelLarge?.copyWith(
            fontWeight: FontWeight.w600,
            letterSpacing: 0.1,
          ),
        ).copyWith(overlayColor: buttonOverlay),
      ),
      elevatedButtonTheme: ElevatedButtonThemeData(
        style: ElevatedButton.styleFrom(
          minimumSize: const Size(0, 44),
          padding: const EdgeInsets.symmetric(horizontal: 22, vertical: 12),
          backgroundColor: social.surfaceSubtle,
          foregroundColor: scheme.onSurface,
          elevation: 0,
          shape: const StadiumBorder(),
          animationDuration: AppMotion.micro,
          textStyle: textTheme.labelLarge?.copyWith(
            fontWeight: FontWeight.w600,
            letterSpacing: 0.1,
          ),
        ).copyWith(overlayColor: buttonOverlay),
      ),
      outlinedButtonTheme: OutlinedButtonThemeData(
        style: OutlinedButton.styleFrom(
          minimumSize: const Size(0, 44),
          padding: const EdgeInsets.symmetric(horizontal: 22, vertical: 12),
          side: BorderSide(color: scheme.outlineVariant),
          shape: const StadiumBorder(),
          animationDuration: AppMotion.micro,
          textStyle: textTheme.labelLarge?.copyWith(
            fontWeight: FontWeight.w600,
            letterSpacing: 0.1,
          ),
        ).copyWith(overlayColor: buttonOverlay),
      ),
      textButtonTheme: TextButtonThemeData(
        style: TextButton.styleFrom(
          padding: const EdgeInsets.symmetric(
            horizontal: AppGap.md,
            vertical: AppGap.sm,
          ),
          shape: const StadiumBorder(),
          animationDuration: AppMotion.micro,
          textStyle: textTheme.labelLarge?.copyWith(
            fontWeight: FontWeight.w500,
            letterSpacing: 0.1,
          ),
        ).copyWith(overlayColor: buttonOverlay),
      ),
      iconButtonTheme: IconButtonThemeData(
        style: const ButtonStyle(
          shape: WidgetStatePropertyAll(StadiumBorder()),
          animationDuration: AppMotion.micro,
        ).copyWith(overlayColor: buttonOverlay),
      ),
      tabBarTheme: TabBarThemeData(
        labelColor: scheme.onSurface,
        unselectedLabelColor: scheme.onSurfaceVariant,
        labelStyle: textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600),
        unselectedLabelStyle: textTheme.titleSmall?.copyWith(
          fontWeight: FontWeight.w500,
        ),
        indicatorSize: TabBarIndicatorSize.tab,
        splashFactory: NoSplash.splashFactory,
        indicator: ShapeDecoration(color: social.surfaceCard, shape: const StadiumBorder()),
        dividerColor: Colors.transparent,
        overlayColor: buttonOverlay,
      ),
      chipTheme: ChipThemeData(
        shape: const StadiumBorder(),
        side: BorderSide.none,
        padding: const EdgeInsets.symmetric(horizontal: AppGap.md, vertical: 6),
        labelStyle: textTheme.labelMedium,
        backgroundColor: social.surfaceSubtle,
        selectedColor: social.primarySoft,
        showCheckmark: false,
      ),
      dialogTheme: DialogThemeData(
        backgroundColor: scheme.surfaceContainerHigh,
        surfaceTintColor: Colors.transparent,
        elevation: 0,
        shape: RoundedSuperellipseBorder(
          borderRadius: BorderRadius.circular(AppRadius.canvas),
        ),
        titleTextStyle: textTheme.titleLarge?.copyWith(
          fontWeight: FontWeight.w600,
        ),
        contentTextStyle: textTheme.bodyMedium,
      ),
      bottomSheetTheme: BottomSheetThemeData(
        dragHandleSize: const Size(36, 4),
        backgroundColor: scheme.surfaceContainerHigh,
        surfaceTintColor: Colors.transparent,
        elevation: 0,
        shape: const RoundedSuperellipseBorder(
          borderRadius: BorderRadius.vertical(
            top: Radius.circular(AppRadius.canvas),
          ),
        ),
        showDragHandle: true,
      ),
      snackBarTheme: SnackBarThemeData(
        behavior: SnackBarBehavior.floating,
        backgroundColor: scheme.inverseSurface,
        contentTextStyle: textTheme.bodyMedium?.copyWith(
          color: scheme.onInverseSurface,
        ),
        shape: RoundedSuperellipseBorder(
          borderRadius: BorderRadius.circular(AppRadius.tile),
        ),
        elevation: 0,
      ),
      listTileTheme: ListTileThemeData(
        iconColor: scheme.onSurfaceVariant,
        titleTextStyle: textTheme.bodyLarge?.copyWith(
          fontWeight: FontWeight.w600,
        ),
        subtitleTextStyle: textTheme.bodyMedium?.copyWith(
          color: scheme.onSurfaceVariant,
        ),
        shape: RoundedSuperellipseBorder(
          borderRadius: BorderRadius.circular(AppRadius.sm),
        ),
        contentPadding: const EdgeInsets.symmetric(
          horizontal: AppGap.lg,
          vertical: AppGap.xs,
        ),
      ),
      navigationBarTheme: NavigationBarThemeData(
        backgroundColor: Colors.transparent,
        surfaceTintColor: Colors.transparent,
        indicatorColor: social.primarySoft,
        indicatorShape: const StadiumBorder(),
        overlayColor: buttonOverlay,
        iconTheme: WidgetStateProperty.resolveWith((states) {
          final selected = states.contains(WidgetState.selected);
          return IconThemeData(
            size: 22,
            color: selected ? scheme.primary : scheme.onSurfaceVariant,
          );
        }),
        labelTextStyle: WidgetStateProperty.resolveWith((states) {
          final selected = states.contains(WidgetState.selected);
          return textTheme.labelMedium?.copyWith(
            fontSize: 11,
            fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
            color: selected ? scheme.primary : scheme.onSurfaceVariant,
          );
        }),
        height: 60,
      ),
      navigationRailTheme: NavigationRailThemeData(
        backgroundColor: social.shellFrame,
        indicatorColor: social.primarySoft,
        indicatorShape: const StadiumBorder(),
        selectedIconTheme: IconThemeData(color: scheme.primary, size: 22),
        unselectedIconTheme: IconThemeData(
          color: scheme.onSurfaceVariant,
          size: 22,
        ),
        selectedLabelTextStyle: textTheme.labelLarge?.copyWith(
          fontWeight: FontWeight.w600,
          color: scheme.onSurface,
        ),
        unselectedLabelTextStyle: textTheme.labelLarge?.copyWith(
          color: scheme.onSurfaceVariant,
        ),
        useIndicator: true,
      ),
      floatingActionButtonTheme: FloatingActionButtonThemeData(
        elevation: 0,
        focusElevation: 0,
        hoverElevation: 0,
        highlightElevation: 0,
        backgroundColor: scheme.primary,
        foregroundColor: scheme.onPrimary,
        hoverColor: buttonHover,
        focusColor: buttonFocus,
        splashColor: buttonPress,
        shape: const CircleBorder(),
      ),
      progressIndicatorTheme: ProgressIndicatorThemeData(
        color: scheme.primary,
        linearTrackColor: social.surfaceHover,
        circularTrackColor: Colors.transparent,
      ),
      tooltipTheme: TooltipThemeData(
        decoration: BoxDecoration(
          color: scheme.inverseSurface,
          borderRadius: BorderRadius.circular(AppRadius.xs),
        ),
        textStyle: textTheme.bodySmall?.copyWith(
          color: scheme.onInverseSurface,
        ),
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
      ),
      popupMenuTheme: PopupMenuThemeData(
        color: scheme.surfaceContainerHigh,
        shadowColor: scheme.shadow.withValues(alpha: 0.18),
        surfaceTintColor: Colors.transparent,
        elevation: isDark ? 0 : 4,
        shape: RoundedSuperellipseBorder(
          borderRadius: BorderRadius.circular(AppRadius.tile),
        ),
        textStyle: textTheme.bodyMedium,
      ),
      segmentedButtonTheme: SegmentedButtonThemeData(
        style: ButtonStyle(
          overlayColor: buttonOverlay,
          animationDuration: AppMotion.micro,
          padding: const WidgetStatePropertyAll(
            EdgeInsets.symmetric(horizontal: 16, vertical: 8),
          ),
          textStyle: WidgetStatePropertyAll(
            textTheme.labelLarge?.copyWith(fontWeight: FontWeight.w500),
          ),
          shape: WidgetStatePropertyAll(
            RoundedSuperellipseBorder(
              borderRadius: BorderRadius.circular(AppRadius.sm),
            ),
          ),
        ),
      ),
      // 开关控件采用无描边 iOS 风格绿色激活轨道，禁用态叠加 45% 透明度弱化。
      switchTheme: SwitchThemeData(
        thumbColor: WidgetStateProperty.resolveWith((states) {
          if (states.contains(WidgetState.disabled)) {
            return Colors.white.withValues(alpha: 0.65);
          }
          return Colors.white;
        }),
        trackColor: WidgetStateProperty.resolveWith((states) {
          final selected = states.contains(WidgetState.selected);
          if (states.contains(WidgetState.disabled)) {
            return (selected
                    ? const Color(0xFF34C759)
                    : social.surfaceHover)
                .withValues(alpha: 0.45);
          }
          return selected
              ? (isDark ? const Color(0xFF30D158) : const Color(0xFF34C759))
              : (isDark ? const Color(0xFF393B40) : const Color(0xFFE0E2E7));
        }),
        trackOutlineColor: const WidgetStatePropertyAll(Colors.transparent),
        trackOutlineWidth: const WidgetStatePropertyAll(0),
        thumbIcon: const WidgetStatePropertyAll(Icon(null)),
      ),
      checkboxTheme: CheckboxThemeData(
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(5)),
      ),
    );
  }

  // 构建排版体系：统一校准标题负字距、正文宽松行高（1.62/1.56 利于中英混排阅读）与次要文案弱化色，
  // 并在末段应用平台 CJK 字体回退链。
  static TextTheme _textTheme(ColorScheme scheme, bool isDark) {
    final defaultColor = scheme.onSurface;
    final softColor = scheme.onSurfaceVariant;
    final base = isDark
        ? ThemeData.dark().textTheme
        : ThemeData.light().textTheme;
    final theme = TextTheme(
      displayLarge: base.displayLarge?.copyWith(
        fontWeight: FontWeight.w600,
        height: 1.15,
        color: defaultColor,
        letterSpacing: -0.5,
      ),
      displayMedium: base.displayMedium?.copyWith(
        fontWeight: FontWeight.w600,
        height: 1.2,
        color: defaultColor,
        letterSpacing: -0.4,
      ),
      displaySmall: base.displaySmall?.copyWith(
        fontWeight: FontWeight.w600,
        height: 1.25,
        color: defaultColor,
        letterSpacing: -0.3,
      ),
      headlineLarge: base.headlineLarge?.copyWith(
        fontWeight: FontWeight.w600,
        height: 1.25,
        color: defaultColor,
        letterSpacing: -0.2,
      ),
      headlineMedium: base.headlineMedium?.copyWith(
        fontWeight: FontWeight.w600,
        height: 1.3,
        color: defaultColor,
        letterSpacing: -0.2,
      ),
      headlineSmall: base.headlineSmall?.copyWith(
        fontWeight: FontWeight.w600,
        height: 1.3,
        color: defaultColor,
        letterSpacing: -0.1,
      ),
      titleLarge: base.titleLarge?.copyWith(
        fontWeight: FontWeight.w600,
        height: 1.35,
        color: defaultColor,
        letterSpacing: -0.1,
      ),
      titleMedium: base.titleMedium?.copyWith(
        fontWeight: FontWeight.w600,
        height: 1.4,
        color: defaultColor,
        letterSpacing: 0,
      ),
      titleSmall: base.titleSmall?.copyWith(
        fontWeight: FontWeight.w600,
        height: 1.4,
        color: defaultColor,
        letterSpacing: 0,
      ),
      bodyLarge: base.bodyLarge?.copyWith(
        fontWeight: FontWeight.w400,
        height: 1.62,
        color: defaultColor,
        letterSpacing: 0,
      ),
      bodyMedium: base.bodyMedium?.copyWith(
        fontWeight: FontWeight.w400,
        height: 1.56,
        color: defaultColor,
        letterSpacing: 0,
      ),
      bodySmall: base.bodySmall?.copyWith(
        fontWeight: FontWeight.w400,
        height: 1.45,
        color: softColor,
        letterSpacing: 0,
      ),
      labelLarge: base.labelLarge?.copyWith(
        fontWeight: FontWeight.w500,
        height: 1.3,
        color: defaultColor,
        letterSpacing: 0.1,
      ),
      labelMedium: base.labelMedium?.copyWith(
        fontWeight: FontWeight.w500,
        height: 1.3,
        color: defaultColor,
        letterSpacing: 0.1,
      ),
      labelSmall: base.labelSmall?.copyWith(
        fontWeight: FontWeight.w500,
        height: 1.3,
        color: softColor,
        letterSpacing: 0.1,
      ),
    );
    return theme.apply(
      fontFamily: kIsWeb ? 'Microsoft YaHei UI' : null,
      fontFamilyFallback: _cjkFontFallback,
    );
  }
}
