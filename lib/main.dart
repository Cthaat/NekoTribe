// NekoTribe Flutter 客户端应用启动入口与根组件定义。
// 负责顺序完成绑定初始化、桌面无边框窗口选项准备、初始端点配置加载与 Riverpod 注入，
// 并在 `NekoTribeApp` 中组合路由、主题动效、多语言、字号缩放、桌面窗口框架及全局通话悬浮层。

import 'dart:io' show Platform;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:window_manager/window_manager.dart';

import 'core/config/app_config.dart';
import 'features/calls/presentation/call_widgets.dart';
import 'features/notifications/data/unread_summary.dart';
import 'features/notifications/presentation/unread_summary_controller.dart';
import 'shared/i18n/app_localizations.dart';
import 'shared/providers/providers.dart';
import 'shared/routing/app_router.dart';
import 'shared/theme/app_theme.dart';
import 'shared/theme/tokens.dart';
import 'shared/window/desktop_window_frame.dart';

/// 应用主入口：先同步加载默认与持久化端点配置再挂载 `ProviderScope`，最后唤醒桌面窗口。
Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  // 在首帧构建前初始化窗口选项与配置包，确保同步 Provider 立即可读且窗口不闪现系统默认标题栏。
  final windowOptions = await _desktopWindowOptions();
  final bundle = await AppConfigLoader.loadBundle();
  final initial = await AppConfigLoader.initialConfig(bundle);
  runApp(
    ProviderScope(
      overrides: [
        appConfigBundleProvider.overrideWithValue(bundle),
        appConfigInitialProvider.overrideWithValue(initial),
      ],
      child: const NekoTribeApp(),
    ),
  );
  await _showDesktopWindow(windowOptions);
}

/// 初始化原生桌面端（Windows / Linux / macOS）窗口管理器并返回启动窗口配置。
///
/// Web 与移动端直接返回 `null`；支持自定义标题栏框架的桌面平台会隐藏原生标题栏与系统按钮。
Future<WindowOptions?> _desktopWindowOptions() async {
  if (kIsWeb) return null;
  if (!Platform.isWindows && !Platform.isLinux && !Platform.isMacOS) {
    return null;
  }

  await windowManager.ensureInitialized();
  if (!isDesktopWindowFrameSupported) {
    return const WindowOptions(title: 'NekoTribe');
  }

  return const WindowOptions(
    title: 'NekoTribe',
    titleBarStyle: TitleBarStyle.hidden,
    windowButtonVisibility: false,
  );
}

/// 等待桌面端首帧与窗口属性就绪后再展示并聚焦窗口，避免启动初期出现白屏或边框闪烁。
Future<void> _showDesktopWindow(WindowOptions? options) async {
  if (options == null) return;
  await windowManager.waitUntilReadyToShow(options, () async {
    await windowManager.show();
    await windowManager.focus();
  });
}

/// 应用根组件，响应主题、语言、路由与未读汇总状态变化并包裹全局界面壳层。
class NekoTribeApp extends ConsumerWidget {
  const NekoTribeApp({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    // 启用未读汇总时在根组件激活其控制器监听，确保各页面角标与实时通知同步更新。
    if (unreadSummaryEnabled) ref.watch(unreadSummaryProvider.notifier);
    final router = ref.watch(routerProvider);
    final theme = ref.watch(themeProvider);
    final locale = ref.watch(localeProvider);
    return MaterialApp.router(
      title: 'NekoTribe',
      debugShowCheckedModeBanner: false,
      theme: AppTheme.light(
        theme.seedColor,
        theme.glassIntensity,
        theme.compactMode,
      ),
      darkTheme: AppTheme.dark(
        theme.seedColor,
        theme.glassIntensity,
        theme.compactMode,
      ),
      themeMode: theme.mode,
      themeAnimationDuration: AppMotion.base,
      themeAnimationCurve: AppMotion.emphasizedDecelerate,
      locale: locale,
      supportedLocales: AppLocalizations.supported,
      localizationsDelegates: const [
        AppLocalizationsDelegate(),
        GlobalMaterialLocalizations.delegate,
        GlobalWidgetsLocalizations.delegate,
        GlobalCupertinoLocalizations.delegate,
      ],
      // 在路由视图外统一套用用户字号缩放、桌面端自定义窗口标题栏以及常驻音视频通话浮层。
      builder: (context, child) {
        final mq = MediaQuery.of(context);
        return MediaQuery(
          data: mq.copyWith(
            textScaler: TextScaler.linear(theme.fontSize.scale),
          ),
          child: DesktopWindowFrame(
            enabled: isDesktopWindowFrameSupported,
            child: CallOverlay(child: child ?? const SizedBox.shrink()),
          ),
        );
      },
      routerConfig: router,
    );
  }
}
