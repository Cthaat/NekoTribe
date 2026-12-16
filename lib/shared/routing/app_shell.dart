// 应用主壳层组件（`AppShell`），为 `ShellRoute` 内所有页面提供自适应全局导航框架与实时推送会话协调。
// 宽屏模式（`>= AppBreakpoints.medium`）呈现可展开/收起的左侧导航栏与圆角内容画布；
// 窄屏模式呈现随纵向滚动自动微收起的底部液态玻璃导航栏（`LiquidGlassNavDock`），并在非主标签页自动隐藏底栏。
// 关键不变量：实时连接与未读刷新严格绑定登录态与 `tokenStoreProvider.revision`，会话变更期间自动取消陈旧刷新并清零未读以防跨账号污染。

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/physics.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../features/notifications/data/unread_summary.dart';
import '../../features/notifications/domain/notification_models.dart';
import '../../features/notifications/presentation/unread_summary_controller.dart';
import '../../features/realtime/data/realtime_service.dart';
import '../i18n/app_localizations.dart';
import '../motion/animated_count.dart';
import '../providers/providers.dart';
import '../theme/tokens.dart';
import '../widgets/glass/liquid_glass_bars.dart';
import '../widgets/glass/liquid_glass_surface.dart';
import '../widgets/glass/liquid_glass_tokens.dart';
import '../widgets/app_avatar.dart';
import '../widgets/responsive.dart';
import 'tab_transition.dart';

/// 包裹 `ShellRoute` 子视图的持久化应用外壳，管理桌面侧栏/移动底栏布局及已登录实时通知连接。
class AppShell extends ConsumerStatefulWidget {
  const AppShell({super.key, required this.child, this.tabTracker});

  /// 当前路由渲染的子页面内容。
  final Widget child;

  /// 可选标签切换方向追踪器；移动端点击底栏时提前调用 `prepare` 写入方向。
  final TabTransitionTracker? tabTracker;

  // 宽屏侧栏主导航列表（相较移动端多出 `/discover`，个人中心固定于侧栏底部胶囊）。
  static const _desktopPrimaryTabs = [
    ('/feed', Icons.home_outlined, Icons.home_rounded, 'tab.home'),
    (
      '/discover',
      Icons.explore_outlined,
      Icons.explore_rounded,
      'tab.discover',
    ),
    (
      '/notifications',
      Icons.notifications_outlined,
      Icons.notifications_rounded,
      'tab.notifications',
    ),
    (
      '/chat',
      Icons.chat_bubble_outline_rounded,
      Icons.chat_bubble_rounded,
      'tab.messages',
    ),
    ('/groups', Icons.groups_outlined, Icons.groups_rounded, 'group.title'),
  ];

  // 宽屏侧栏“更多”弹出菜单中的次级功能入口，三元组为 `(路由路径, 图标, 国际化文案键)`。
  static const _moreRoutes = [
    ('/moderation', Icons.shield_outlined, 'moderation.title'),
    ('/ai/knowledge', Icons.psychology_outlined, 'ai.knowledge.title'),
    ('/ai/writing', Icons.edit_note_outlined, 'ai.writing.title'),
    ('/settings', Icons.settings_outlined, 'common.settings'),
  ];

  @override
  ConsumerState<AppShell> createState() => _AppShellState();
}

class _AppShellState extends ConsumerState<AppShell> {
  // 标记当前已登录会话是否已调度过实时连接启动，登出后复位以便重新登录时再次接入。
  var _didStartRealtime = false;
  // 控制移动端底部液态玻璃导航栏的展开/微收起状态。
  bool _dockExpanded = true;
  String _lastMobileLocation = '';
  RealtimeService? _realtime;
  RealtimeListener? _onRealtimeEvent;
  StreamSubscription<int>? _recovery;
  Timer? _unreadRefresh;
  late final VoidCallback _stopSession;

  @override
  void initState() {
    super.initState();
    // 监听令牌存储的会话版本号与切换态：账号切换瞬间清零旧未读并中止挂起刷新，待切换稳定后再拉取新会话未读数。
    final store = ref.read(tokenStoreProvider);
    var revision = store.revision;
    var changing = store.isSessionChanging;
    _stopSession = store.listenSessionChanges(() {
      final service = _realtime;
      if (service != null && revision != store.revision) {
        _unreadRefresh?.cancel();
        _unreadRefresh = null;
        ref.read(notificationsUnreadProvider.notifier).set(0);
      }
      final changed =
          revision != store.revision || changing != store.isSessionChanging;
      revision = store.revision;
      changing = store.isSessionChanging;
      if (service != null && changed && !changing) _queueUnreadRefresh(service);
    });
  }

  @override
  void dispose() {
    _stopSession();
    _unbindRealtime();
    super.dispose();
  }

  // 清理当前绑定的实时服务监听、重连恢复订阅与未读防抖定时器，不负责主动断开底层连接。
  void _unbindRealtime() {
    _unreadRefresh?.cancel();
    _unreadRefresh = null;
    final listener = _onRealtimeEvent;
    if (listener != null) _realtime?.removeListener(listener);
    _onRealtimeEvent = null;
    _realtime = null;
    unawaited(_recovery?.cancel());
    _recovery = null;
  }

  // 为单通道未读数安排 120ms 防抖刷新（启用 `unreadSummaryEnabled` 时由汇总控制器接管，此处直接跳过）。
  void _queueUnreadRefresh(RealtimeService service) {
    if (unreadSummaryEnabled) return;
    if (!mounted || !identical(_realtime, service) || _unreadRefresh != null) {
      return;
    }
    final store = ref.read(tokenStoreProvider);
    if (store.isSessionChanging) return;
    final revision = store.revision;
    _unreadRefresh = Timer(const Duration(milliseconds: 120), () {
      _unreadRefresh = null;
      // 定时器触发时二次校验挂载状态、服务实例一致性、会话版本号及登录态，阻断过期回调写脏数据。
      if (!mounted ||
          !identical(_realtime, service) ||
          store.revision != revision ||
          store.isSessionChanging ||
          !ref.read(authSessionProvider).isAuthenticated) {
        return;
      }
      unawaited(ref.read(notificationsUnreadProvider.notifier).refresh());
    });
  }

  // 幂等绑定实时服务实例：订阅通知类实时事件与断线重连恢复信号；若为切换端点导致的实例替换，先重置未读再同步。
  void _bindRealtime(RealtimeService service) {
    if (identical(_realtime, service)) return;
    final replacing = _realtime != null;
    _unbindRealtime();
    _realtime = service;
    void onEvent(Map<String, dynamic> event) {
      if (isNotificationRealtimeEvent(event['type'])) {
        _queueUnreadRefresh(service);
      }
    }

    _onRealtimeEvent = onEvent;
    service.addListener(onEvent);
    _recovery = service.recovery.listen((_) => _queueUnreadRefresh(service));
    if (replacing) {
      ref.read(notificationsUnreadProvider.notifier).set(0);
      _queueUnreadRefresh(service);
    }
    unawaited(service.connect());
  }

  // 采用最长路径前缀匹配定位当前 `location` 对应的导航项索引，防止短前缀误吞更具体的子路由。
  int _indexFor(
    String location,
    List<(String, IconData, IconData, String)> tabs, {
    int fallback = 0,
  }) {
    var best = -1;
    var bestLen = -1;
    for (var i = 0; i < tabs.length; i++) {
      final path = tabs[i].$1;
      final hit = location == path || location.startsWith('$path/');
      if (hit && path.length > bestLen) {
        best = i;
        bestLen = path.length;
      }
    }
    return best < 0 ? fallback : best;
  }

  // 检查当前路由是否归属侧栏“更多”弹出菜单中的任一入口及其子路径。
  bool _isMoreLocation(String location) {
    for (final item in AppShell._moreRoutes) {
      if (location == item.$1 || location.startsWith('${item.$1}/')) {
        return true;
      }
    }
    return false;
  }

  // 在已登录且尚未启动时，延后至当前帧绘制完成后绑定实时推送与触发首次未读刷新，避免 `build` 期间修改 Provider。
  void _maybeStartRealtime(bool isAuthenticated) {
    if (!isAuthenticated || _didStartRealtime) return;
    _didStartRealtime = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !ref.read(authSessionProvider).isAuthenticated) return;
      _bindRealtime(ref.read(realtimeServiceProvider));
      if (!unreadSummaryEnabled) {
        unawaited(ref.read(notificationsUnreadProvider.notifier).refresh());
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final location = GoRouterState.of(context).matchedLocation;
    final width = MediaQuery.sizeOf(context).width;
    final isWide = width >= AppBreakpoints.medium;
    final isExpanded = width >= AppBreakpoints.expanded;
    final social = SocialColors.of(context);
    // 按特性开关选择多维度未读汇总或旧版通知未读计数作为角标来源。
    final unread = unreadSummaryEnabled
        ? ref.watch(summaryNotificationCount) ?? 0
        : ref.watch(notificationsUnreadProvider);
    final isAuthenticated = ref.watch(
      authSessionProvider.select((s) => s.isAuthenticated),
    );

    // 后端端点变更等场景会重建 `realtimeServiceProvider`，已登录时自动热切换到新实例。
    ref.listen(realtimeServiceProvider, (_, next) {
      if (ref.read(authSessionProvider).isAuthenticated) {
        _bindRealtime(next);
      }
    });

    // 响应登录态翻转：退出时立即解绑、断连并清零未读；由未登录变为已登录时启动实时推送。
    ref.listen(authSessionProvider, (prev, next) {
      if (!next.isAuthenticated) {
        _didStartRealtime = false;
        _unbindRealtime();
        unawaited(ref.read(realtimeServiceProvider).disconnect());
        ref.read(notificationsUnreadProvider.notifier).set(0);
      } else if (prev?.isAuthenticated != true) {
        _maybeStartRealtime(true);
      }
    });

    _maybeStartRealtime(isAuthenticated);

    // 宽屏布局（平板/桌面）：左侧常驻导航栏 + 右侧圆角超椭圆主内容容器。
    if (isWide) {
      // 个人中心、账户管理与设置页高亮侧栏底部胶囊；当底部胶囊或“更多”菜单高亮时主导航区取消选中（`-1`）。
      final isProfileSelected =
          location == '/me' ||
          location.startsWith('/me/') ||
          location == '/account' ||
          location.startsWith('/account/') ||
          location == '/settings' ||
          location.startsWith('/settings/');
      final isMoreSelected = _isMoreLocation(location);
      final selectedPrimaryIndex = isProfileSelected || isMoreSelected
          ? -1
          : _indexFor(location, AppShell._desktopPrimaryTabs, fallback: -1);

      return Scaffold(
        backgroundColor: social.shellFrame,
        body: Row(
          children: [
            _SideNav(
              extended: isExpanded,
              currentIndex: selectedPrimaryIndex,
              profileSelected: isProfileSelected,
              moreSelected: isMoreSelected,
              tabs: AppShell._desktopPrimaryTabs,
              moreRoutes: AppShell._moreRoutes,
              labelFor: l10n.t,
              notificationsUnread: unread,
            ),
            Expanded(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(0, 8, 8, 8),
                child: ClipRSuperellipse(
                  borderRadius: BorderRadius.circular(AppRadius.canvas),
                  child: ColoredBox(
                    color: social.surfaceBase,
                    child: widget.child,
                  ),
                ),
              ),
            ),
          ],
        ),
      );
    }

    // 窄屏布局（移动端）：非主标签页自动隐藏底栏，切换路由时恢复底栏展开态。
    final currentIndex = mobilePrimaryTabIndexOf(location);
    final hideBottomNav = currentIndex == null;
    final reduced = AppMotion.reduced(context);
    if (_lastMobileLocation != location) {
      _lastMobileLocation = location;
      _dockExpanded = true;
    }

    // 监听顶层（`depth == 0`）纵向滚动以微调底栏缩放与下沉：近顶/近底或上滑展开，滚离顶部超 48px 且下滑时轻微收起。
    final bodyContent = NotificationListener<ScrollUpdateNotification>(
      onNotification: (notification) {
        final metrics = notification.metrics;
        if (hideBottomNav ||
            reduced ||
            notification.depth != 0 ||
            metrics.axis != Axis.vertical) {
          return false;
        }
        final delta = notification.scrollDelta ?? 0;
        var expanded = _dockExpanded;
        if (metrics.extentBefore <= 24 ||
            metrics.extentAfter <= 24 ||
            delta < 0) {
          expanded = true;
        } else if (metrics.extentBefore > 48 && delta > 0) {
          expanded = false;
        }
        if (expanded != _dockExpanded) {
          setState(() => _dockExpanded = expanded);
        }
        return false;
      },
      child: widget.child,
    );

    final dockExpanded = reduced || _dockExpanded;

    return Scaffold(
      backgroundColor: social.surfaceBase,
      extendBody: true,
      body: bodyContent,
      bottomNavigationBar: hideBottomNav
          ? null
          : SafeArea(
              top: false,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 4, 16, 14),
                child: AnimatedSlide(
                  offset: dockExpanded ? Offset.zero : const Offset(0, .08),
                  duration: AppMotion.resolve(context, AppMotion.glide),
                  curve: AppMotion.glideCurve,
                  child: AnimatedScale(
                    scale: dockExpanded ? 1 : .96,
                    alignment: Alignment.bottomCenter,
                    duration: AppMotion.resolve(context, AppMotion.glide),
                    curve: AppMotion.glideCurve,
                    child: LiquidGlassNavDock(
                      selectedIndex: currentIndex,
                      onSelected: (i) {
                        final path = mobilePrimaryTabs[i].$1;
                        // 先同步预置滑动方向，再触发路由切换以匹配 `buildDirectionalTabPage` 转场。
                        widget.tabTracker?.prepare(path);
                        context.go(path);
                      },
                      items: [
                        for (final t in mobilePrimaryTabs)
                          LiquidGlassNavItem(
                            icon: t.$2,
                            selectedIcon: t.$3,
                            label: l10n.t(t.$4),
                            badgeCount: t.$1 == '/notifications' ? unread : 0,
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

// 宽屏左侧导航栏：在 `72px` 图标栏与 `220px` 展开栏之间动画过渡，内置主导航、更多菜单、发帖按钮与底部个人入口。
class _SideNav extends StatelessWidget {
  const _SideNav({
    required this.extended,
    required this.currentIndex,
    required this.profileSelected,
    required this.moreSelected,
    required this.tabs,
    required this.moreRoutes,
    required this.labelFor,
    required this.notificationsUnread,
  });

  final bool extended;
  final int currentIndex;
  final bool profileSelected;
  final bool moreSelected;
  final List<(String, IconData, IconData, String)> tabs;
  final List<(String, IconData, String)> moreRoutes;
  final String Function(String) labelFor;
  final int notificationsUnread;

  // 仅当目标路径为通知且存在未读消息时返回角标数字。
  int? _badgeFor(String path) {
    if (path == '/notifications' && notificationsUnread > 0) {
      return notificationsUnread;
    }
    return null;
  }

  @override
  Widget build(BuildContext context) {
    final width = extended ? 220.0 : 72.0;

    return AnimatedContainer(
      duration: AppMotion.resolve(context, AppMotion.glide),
      curve: AppMotion.glideCurve,
      width: width,
      color: SocialColors.of(context).shellFrame,
      padding: EdgeInsets.symmetric(
        vertical: 14,
        horizontal: extended ? 12 : 8,
      ),
      // 结合实际动画后宽度阈值（`>= 148`）决定是否渲染展开态文字，避免过渡帧中发生横向溢出。
      child: LayoutBuilder(builder: (context, bounds) =>
        _buildContents(context, extended && bounds.maxWidth >= 148)),
    );
  }

  Widget _buildContents(BuildContext context, bool extended) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Expanded(
            child: SingleChildScrollView(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  _Brand(extended: extended),
                  const SizedBox(height: 14),
                  Stack(children: [
                    // 选中态弹性背景滑块：当“更多”菜单高亮时落在主列表末尾的 `tabs.length` 槽位。
                    Positioned.fill(child: _RailSelection(
                      index: moreSelected ? tabs.length : currentIndex,
                    )),
                    Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                        for (var i = 0; i < tabs.length; i++)
                          _NavItem(
                            icon: tabs[i].$2,
                            selectedIcon: tabs[i].$3,
                            label: labelFor(tabs[i].$4),
                            selected: i == currentIndex,
                            extended: extended,
                            badgeCount: _badgeFor(tabs[i].$1),
                            onTap: () => GoRouter.of(context).go(tabs[i].$1),
                          ),
                        _MoreNavMenu(
                          extended: extended,
                          selected: moreSelected,
                          routes: moreRoutes,
                          labelFor: labelFor,
                        ),
                    ]),
                  ]),
                  const SizedBox(height: 14),
                  if (extended)
                    SizedBox(
                      height: 42,
                      child: FilledButton(
                        key: const Key('app-shell-compose-button'),
                        onPressed: () => GoRouter.of(context).push('/meow'),
                        style: FilledButton.styleFrom(
                          backgroundColor: scheme.primary,
                          foregroundColor: scheme.onPrimary,
                          shape: const StadiumBorder(),
                          textStyle: theme.textTheme.labelLarge?.copyWith(
                            fontSize: 14,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                        child: Text(labelFor('common.post')),
                      ),
                    )
                  else
                    Center(
                      child: Tooltip(
                        message: labelFor('common.post'),
                        child: SizedBox(
                          width: 42,
                          height: 42,
                          child: FilledButton(
                            key: const Key('app-shell-compose-button'),
                            onPressed: () => GoRouter.of(context).push('/meow'),
                            style: FilledButton.styleFrom(
                              backgroundColor: scheme.primary,
                              foregroundColor: scheme.onPrimary,
                              padding: EdgeInsets.zero,
                              shape: const CircleBorder(),
                            ),
                            child: const Icon(Icons.edit_rounded, size: 19),
                          ),
                        ),
                      ),
                    ),
                ],
              ),
            ),
          ),
          const SizedBox(height: 8),
          _ProfileFooterPill(
            extended: extended,
            selected: profileSelected,
            label: labelFor('tab.profile'),
            settingsLabel: labelFor('common.settings'),
            onOpenMe: () => GoRouter.of(context).go('/me'),
            onOpenSettings: () => GoRouter.of(context).go('/settings'),
          ),
        ],
    );
  }
}

// 侧栏导航选中态胶囊滑块，使用无界动画控制器驱动弹簧物理模型在固定行高（`46px`）之间平滑滑动。
class _RailSelection extends StatefulWidget {
  const _RailSelection({required this.index});
  final int index;
  @override
  State<_RailSelection> createState() => _RailSelectionState();
}

class _RailSelectionState extends State<_RailSelection> with SingleTickerProviderStateMixin {
  late final _position = AnimationController.unbounded(vsync: this, value: widget.index.toDouble());

  @override
  void didUpdateWidget(covariant _RailSelection oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.index < 0 || oldWidget.index == widget.index) return;
    // 从无选中态（`< 0`）初次进入或开启减少动态模式时直接落位，其余切换沿用当前速度执行弹簧插值。
    if (oldWidget.index < 0 || AppMotion.reduced(context)) {
      _position.value = widget.index.toDouble();
    } else {
      _position.animateWith(SpringSimulation(AppMotion.liquidSnapSpring, _position.value,
        widget.index.toDouble(), _position.velocity, snapToEnd: true));
    }
  }

  @override
  void dispose() {
    _position.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (widget.index < 0) return const SizedBox.shrink();
    final reduced = AppMotion.reduced(context);
    // 单项高度 `42px` + 上下各 `2px` 间距 = `46px` 步长，首项顶部偏移 `2px` 与 `_NavItem` 精确对齐。
    return Align(alignment: Alignment.topCenter, child: AnimatedBuilder(
      animation: _position,
      builder: (context, child) => Transform.translate(
        offset: Offset(0, 2.0 + 46.0 * (reduced ? widget.index.toDouble() : _position.value)), child: child),
      child: Container(height: 42, decoration: ShapeDecoration(
        shape: const StadiumBorder(), color: SocialColors.of(context).primarySoft)),
    ));
  }
}

/// 宽屏侧栏核心可达路径的展示顺序列表，供导航一致性测试与排序逻辑引用。
const desktopAppShellPathOrder = <String>[
  '/feed',
  '/discover',
  '/notifications',
  '/chat',
  '/groups',
  '/moderation',
  '/ai/knowledge',
  '/ai/writing',
  '/me',
];

/// 宽屏侧栏核心可达路径集合，与 `desktopAppShellPathOrder` 保持同步。
const desktopAppShellPaths = <String>{
  '/feed',
  '/discover',
  '/notifications',
  '/chat',
  '/groups',
  '/moderation',
  '/ai/knowledge',
  '/ai/writing',
  '/me',
};

// 侧栏顶部品牌标识入口，点击直达首页 `/feed`；展开态展示图标与应用名。
class _Brand extends StatelessWidget {
  const _Brand({required this.extended});

  final bool extended;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    return InkWell(
      borderRadius: BorderRadius.circular(AppRadius.inner),
      hoverColor: social.surfaceHover,
      onTap: () => GoRouter.of(context).go('/feed'),
      child: Padding(
        padding: EdgeInsets.symmetric(
          horizontal: extended ? 10 : 0,
          vertical: 8,
        ),
        child: Row(
          mainAxisAlignment: extended
              ? MainAxisAlignment.start
              : MainAxisAlignment.center,
          children: [
            Container(
              width: 34,
              height: 34,
              decoration: BoxDecoration(
                color: scheme.primary,
                borderRadius: BorderRadius.circular(10),
              ),
              alignment: Alignment.center,
              child: Icon(
                Icons.pets_rounded,
                color: scheme.onPrimary,
                size: 18,
              ),
            ),
            if (extended) ...[
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  'NekoTribe',
                  style: theme.textTheme.titleMedium?.copyWith(
                    fontSize: 17,
                    fontWeight: FontWeight.w600,
                    letterSpacing: -0.2,
                    color: scheme.onSurface,
                  ),
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

// 侧栏单个主导航按钮，负责渲染选中/未选中图标过渡、超过 `99` 截断的未读数角标及紧凑模式悬停提示。
class _NavItem extends StatelessWidget {
  const _NavItem({
    required this.icon,
    required this.selectedIcon,
    required this.label,
    required this.selected,
    required this.extended,
    required this.onTap,
    this.badgeCount,
  });

  final IconData icon;
  final IconData selectedIcon;
  final String label;
  final bool selected;
  final bool extended;
  final VoidCallback onTap;
  final int? badgeCount;

  Widget _icon(BuildContext context, Color color) {
    final reduced = AppMotion.reduced(context);
    final iconWidget = reduced
        ? Icon(selected ? selectedIcon : icon, color: color, size: 20)
        : AnimatedSwitcher(
            duration: AppMotion.fast,
            child: Icon(
              selected ? selectedIcon : icon,
              key: ValueKey((selected, selectedIcon.codePoint)),
              color: color,
              size: 20,
            ),
          );
    final count = badgeCount ?? 0;
    if (count <= 0) return iconWidget;
    return Builder(
      builder: (context) {
        final scheme = Theme.of(context).colorScheme;
        final social = SocialColors.of(context);
        return Badge(
          backgroundColor: Color.alphaBlend(
            social.primarySoft,
            social.surfaceCard,
          ),
          textColor: scheme.primary,
          label: AnimatedCount(
            count: count,
            format: (n) => n > 99 ? '99+' : '$n',
          ),
          child: iconWidget,
        );
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final fg = selected ? scheme.primary : scheme.onSurfaceVariant;

    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 2),
      child: Material(
        color: Colors.transparent,
        borderRadius: BorderRadius.circular(AppRadius.pill),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: onTap,
          hoverColor: social.surfaceHover.withValues(alpha: .55),
          child: SizedBox(
            height: 42,
            child: Padding(
              padding: EdgeInsets.symmetric(horizontal: extended ? 12 : 0),
              child: extended
                  ? Row(
                      children: [
                        _icon(context, fg),
                        const SizedBox(width: 12),
                        Expanded(
                          child: Text(
                            label,
                            style: theme.textTheme.titleSmall?.copyWith(
                              fontSize: 14.5,
                              color: fg,
                              fontWeight: selected
                                  ? FontWeight.w600
                                  : FontWeight.w500,
                            ),
                            overflow: TextOverflow.ellipsis,
                            maxLines: 1,
                          ),
                        ),
                      ],
                    )
                  : Center(
                      child: Tooltip(message: label, child: _icon(context, fg)),
                    ),
            ),
          ),
        ),
      ),
    );
  }
}

// 侧栏“更多”导航项与液态玻璃弹出菜单，收纳审核、AI 工具与设置入口；
// `MenuStyle` 置透明以移除默认菜单容器背景与阴影，视觉样式完全交由 `LiquidGlassSurface` 绘制。
class _MoreNavMenu extends StatelessWidget {
  const _MoreNavMenu({
    required this.extended,
    required this.selected,
    required this.routes,
    required this.labelFor,
  });

  final bool extended;
  final bool selected;
  final List<(String, IconData, String)> routes;
  final String Function(String) labelFor;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final moreLabel = labelFor('common.more');
    final fg = selected ? scheme.primary : scheme.onSurfaceVariant;

    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 2),
      child: MenuAnchor(
        style: const MenuStyle(
          backgroundColor: WidgetStatePropertyAll(Colors.transparent),
          surfaceTintColor: WidgetStatePropertyAll(Colors.transparent),
          shadowColor: WidgetStatePropertyAll(Colors.transparent),
          elevation: WidgetStatePropertyAll(0),
          padding: WidgetStatePropertyAll(EdgeInsets.zero),
        ),
        menuChildren: [
          LiquidGlassSurface(
            preset: LiquidGlassPreset.popover,
            borderRadius: BorderRadius.circular(AppRadius.card),
            padding: const EdgeInsets.symmetric(vertical: 6),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                for (final item in routes)
                  MenuItemButton(
                    onPressed: () => GoRouter.of(context).go(item.$1),
                    leadingIcon: Icon(item.$2, size: 19),
                    child: Text(labelFor(item.$3)),
                  ),
              ],
            ),
          ),
        ],
        builder: (context, controller, child) => Tooltip(
          message: moreLabel,
          child: Material(
            color: Colors.transparent,
            borderRadius: BorderRadius.circular(AppRadius.pill),
            clipBehavior: Clip.antiAlias,
            child: InkWell(
              key: const Key('app-shell-more-button'),
              hoverColor: social.surfaceHover.withValues(alpha: .55),
              onTap: () =>
                  controller.isOpen ? controller.close() : controller.open(),
              child: Ink(
                height: 42,
                child: Padding(
                  padding: EdgeInsets.symmetric(horizontal: extended ? 12 : 0),
                  child: extended
                      ? Row(
                          children: [
                            Icon(
                              Icons.more_horiz_rounded,
                              size: 20,
                              color: selected ? scheme.primary : fg,
                            ),
                            const SizedBox(width: 12),
                            Expanded(
                              child: Text(
                                moreLabel,
                                style: theme.textTheme.titleSmall?.copyWith(
                                  fontSize: 14.5,
                                  color: selected ? scheme.primary : fg,
                                  fontWeight: selected
                                      ? FontWeight.w600
                                      : FontWeight.w500,
                                ),
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                              ),
                            ),
                          ],
                        )
                      : Center(
                          child: Icon(
                            Icons.more_horiz_rounded,
                            size: 20,
                            color: selected ? scheme.primary : fg,
                          ),
                        ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

// 侧栏底部固定个人资料胶囊：点击主体进入 `/me`，展开态在右侧额外提供直达 `/settings` 的快捷图标按钮。
class _ProfileFooterPill extends StatelessWidget {
  const _ProfileFooterPill({
    required this.extended,
    required this.selected,
    required this.label,
    required this.settingsLabel,
    required this.onOpenMe,
    required this.onOpenSettings,
  });

  final bool extended;
  final bool selected;
  final String label;
  final String settingsLabel;
  final VoidCallback onOpenMe;
  final VoidCallback onOpenSettings;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    return Material(
      color: selected ? social.primarySoft : Colors.transparent,
      borderRadius: BorderRadius.circular(AppRadius.pill),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: onOpenMe,
        hoverColor: social.surfaceHover,
        child: Padding(
          padding: EdgeInsets.symmetric(
            horizontal: extended ? 10 : 0,
            vertical: 8,
          ),
          child: extended
              ? Row(
                  children: [
                    AppAvatar(url: null, size: 32, name: label, seed: 2),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Text(
                        label,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: theme.textTheme.titleSmall?.copyWith(
                          fontSize: 13.5,
                          fontWeight: FontWeight.w600,
                          color: selected ? scheme.primary : scheme.onSurface,
                        ),
                      ),
                    ),
                    IconButton(
                      tooltip: settingsLabel,
                      visualDensity: VisualDensity.compact,
                      icon: Icon(
                        Icons.settings_outlined,
                        size: 18,
                        color: scheme.onSurfaceVariant,
                      ),
                      onPressed: onOpenSettings,
                    ),
                  ],
                )
              : Center(
                  child: Tooltip(
                    message: label,
                    child: AppAvatar(url: null, size: 32, name: label, seed: 2),
                  ),
                ),
        ),
      ),
    );
  }
}
