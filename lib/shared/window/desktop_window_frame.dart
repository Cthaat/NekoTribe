// Windows 桌面端自定义无边框窗口框架模块：提供顶部拖拽标题栏与最小化/最大化/关闭控制按钮。
// 通过 `WindowControls` 接口抽象 `window_manager` 原生调用，便于单元测试替换模拟实现并在非 Windows/Web 环境安全降级。

import 'dart:io' show Platform;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:window_manager/window_manager.dart';

import '../i18n/app_localizations.dart';
import '../theme/tokens.dart';

/// 窗口拖拽区与三枚控制按钮的稳定测试 Key，供组件测试精准定位交互节点。
const desktopWindowDragAreaKey = ValueKey('desktop-window-drag-area');
const desktopWindowMinimizeButtonKey = ValueKey(
  'desktop-window-minimize-button',
);
const desktopWindowMaximizeButtonKey = ValueKey(
  'desktop-window-maximize-button',
);
const desktopWindowCloseButtonKey = ValueKey('desktop-window-close-button');

/// 判断当前运行平台是否启用自定义桌面标题栏（仅非 Web 且为 Windows 桌面端返回 `true`）。
bool get isDesktopWindowFrameSupported {
  if (kIsWeb) return false;
  try {
    return Platform.isWindows;
  } catch (_) {
    // 兜底捕获不支持 dart:io Platform 查询的受限运行环境
    return false;
  }
}

/// 桌面窗口控制操作抽象接口，解耦标题栏 UI 与底层 `window_manager` 插件，便于测试注入假实现。
abstract interface class WindowControls {
  Future<void> startDragging();
  Future<void> minimize();
  Future<bool> isMaximized();
  Future<void> maximize();
  Future<void> unmaximize();
  Future<void> close();
}

/// 基于 `window_manager` 单例的默认窗口控制实现。
class WindowManagerControls implements WindowControls {
  const WindowManagerControls();

  @override
  Future<void> startDragging() => windowManager.startDragging();

  @override
  Future<void> minimize() => windowManager.minimize();

  @override
  Future<bool> isMaximized() => windowManager.isMaximized();

  @override
  Future<void> maximize() => windowManager.maximize();

  @override
  Future<void> unmaximize() => windowManager.unmaximize();

  @override
  Future<void> close() => windowManager.close();
}

/// 桌面窗口外框包装器：`enabled` 为 `true` 时在应用内容顶部挂载 36px 自定义标题栏，否则直通渲染 `child`。
class DesktopWindowFrame extends StatelessWidget {
  const DesktopWindowFrame({
    super.key,
    required this.child,
    this.enabled = true,
    this.controls = const WindowManagerControls(),
  });

  final Widget child;
  final bool enabled;
  final WindowControls controls;

  @override
  Widget build(BuildContext context) {
    if (!enabled) return child;

    return Column(
      children: [
        _DesktopWindowTitleBar(controls: controls),
        Expanded(child: child),
      ],
    );
  }
}

/// 自定义桌面标题栏组件：左侧承载应用标识与拖拽/双击最大化热区，右侧依次排列最小化、最大化/还原、关闭按钮。
class _DesktopWindowTitleBar extends StatefulWidget {
  const _DesktopWindowTitleBar({required this.controls});

  final WindowControls controls;

  @override
  State<_DesktopWindowTitleBar> createState() => _DesktopWindowTitleBarState();
}

class _DesktopWindowTitleBarState extends State<_DesktopWindowTitleBar> {
  bool _isMaximized = false;

  @override
  void initState() {
    super.initState();
    _refreshMaximized();
  }

  /// 查询底层窗口当前最大化状态并同步按钮图标与提示文案，异步返回前先检查 `mounted`。
  Future<void> _refreshMaximized() async {
    final maximized = await widget.controls.isMaximized();
    if (!mounted) return;
    setState(() => _isMaximized = maximized);
  }

  /// 切换窗口最大化/还原状态：操作前重新读取系统真实状态，避免与外部快捷键变更不同步。
  Future<void> _toggleMaximized() async {
    final maximized = await widget.controls.isMaximized();
    if (maximized) {
      await widget.controls.unmaximize();
    } else {
      await widget.controls.maximize();
    }
    await _refreshMaximized();
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final colors = theme.colorScheme;

    return Material(
      color: SocialColors.of(context).shellFrame,
      child: SizedBox(
        height: 36,
        child: Row(
          children: [
            // 标题栏左侧空白与标题区域：支持按下拖动移动窗口以及双击切换最大化
            Expanded(
              child: GestureDetector(
                key: desktopWindowDragAreaKey,
                behavior: HitTestBehavior.opaque,
                onPanStart: (_) => widget.controls.startDragging(),
                onDoubleTap: _toggleMaximized,
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 12),
                  child: Row(
                    children: [
                      Icon(Icons.pets, size: 16, color: colors.onSurfaceVariant),
                      const SizedBox(width: 8),
                      Text(
                        l10n.t('app.title'),
                        overflow: TextOverflow.ellipsis,
                        style: theme.textTheme.labelLarge,
                      ),
                    ],
                  ),
                ),
              ),
            ),
            _WindowControlButton(
              key: desktopWindowMinimizeButtonKey,
              tooltip: l10n.t('window.minimize'),
              icon: Icons.minimize,
              onPressed: widget.controls.minimize,
            ),
            _WindowControlButton(
              key: desktopWindowMaximizeButtonKey,
              tooltip: _isMaximized
                  ? l10n.t('window.restore')
                  : l10n.t('window.maximize'),
              icon: _isMaximized
                  ? Icons.filter_none_outlined
                  : Icons.crop_square,
              onPressed: _toggleMaximized,
            ),
            _WindowControlButton(
              key: desktopWindowCloseButtonKey,
              tooltip: l10n.t('window.close'),
              icon: Icons.close,
              isClose: true,
              onPressed: widget.controls.close,
            ),
          ],
        ),
      ),
    );
  }
}

/// 单个 Windows 风格标题栏窗口控制按钮（46x36），关闭按钮悬停时切换为破坏性错误红底白字。
class _WindowControlButton extends StatefulWidget {
  const _WindowControlButton({
    super.key,
    required this.tooltip,
    required this.icon,
    required this.onPressed,
    this.isClose = false,
  });

  final String tooltip;
  final IconData icon;
  final Future<void> Function() onPressed;
  final bool isClose;

  @override
  State<_WindowControlButton> createState() => _WindowControlButtonState();
}

class _WindowControlButtonState extends State<_WindowControlButton> {
  bool _hovered = false;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    // 关闭按钮悬停高亮为 error 警示色，普通按钮悬停使用柔和容器背景色
    final closeHover = widget.isClose && _hovered;
    final foreground = closeHover ? colors.onError : colors.onSurface;
    final background = closeHover
        ? colors.error
        : _hovered
        ? colors.surfaceContainerHighest
        : Colors.transparent;
    final button = Semantics(
      label: widget.tooltip,
      button: true,
      child: SizedBox(
        width: 46,
        height: 36,
        child: TextButton(
          style: TextButton.styleFrom(
            foregroundColor: foreground,
            backgroundColor: background,
            shape: const RoundedRectangleBorder(),
            padding: EdgeInsets.zero,
          ),
          onPressed: widget.onPressed,
          child: Icon(widget.icon, size: 16),
        ),
      ),
    );
    // 仅在存在根 Overlay 时外包 Tooltip，避免孤立组件测试未挂载 MaterialApp/Overlay 时触发断言错误
    final overlay = Overlay.maybeOf(context, rootOverlay: true);

    return MouseRegion(
      onEnter: (_) => setState(() => _hovered = true),
      onExit: (_) => setState(() => _hovered = false),
      child: overlay == null
          ? button
          : Tooltip(message: widget.tooltip, child: button),
    );
  }
}
