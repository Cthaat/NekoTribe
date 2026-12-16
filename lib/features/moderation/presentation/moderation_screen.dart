// 审核中心主界面与工作台标签页实现：统一承载概览、内容队列、举报工单、用户风控、
// 申诉审批、审核配置 6 个内置标签页，并挂载独立的 `AiOperationsTab` 作为第 7 个标签页。
// 核心不变量：内容/用户/申诉/配置页均绑定会话修订号（`sessionRevision`）与仓库实例身份，
// 一旦检测到账号切换、登出或 Provider 重建即立即熔断并清空页面敏感状态，杜绝跨会话串数据与误提交。
// 上下游：调用 `ModerationApi`、`AuthRepository`、`UsersRepository`、`UnreadSummaryNotifier`
// 及 `ModerationAdviceButton`（AI 审核建议弹窗），并通过 `GoRouter` 支持从用户卡片跳转用户主页。

import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart';

import '../../../core/network/api_exception.dart';
import '../../../core/network/api_response.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/app_avatar.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/safe_back_button.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../shared/widgets/ui/floating_context_hud.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../../ai/presentation/moderation_advice_dialog.dart';
import '../../auth/data/auth_repository.dart';
import '../../notifications/data/unread_summary.dart';
import '../../notifications/presentation/unread_summary_controller.dart';
import '../data/moderation_api.dart';
import '../domain/moderation_models.dart';
import 'ai_operations_tab.dart';

/// 将后端举报原因编码归一化并翻译为本地化文案。
///
/// 兼容历史或跨端别名（如 `harassment` -> `abuse`、`adult` -> `sexual`）；
/// 若未命中任何词条则原样回退显示服务端字符串，避免暴露裸 i18n 键名。
String _moderationReasonLabel(AppLocalizations l10n, String reason) {
  final normalized = reason.trim().toLowerCase();
  final key = switch (normalized) {
    'abuse' || 'harassment' => 'report.reason.abuse',
    'adult' || 'sexual' => 'report.reason.sexual',
    'copyright' => 'report.reason.copyright',
    'hate' => 'report.reason.hate',
    'misinformation' => 'report.reason.misinformation',
    'other' => 'report.reason.other',
    'spam' => 'report.reason.spam',
    'violence' => 'report.reason.violence',
    _ => 'report.reason.$normalized',
  };
  final translated = l10n.t(key);
  // l10n.t 未命中时会原样返回 key，此时回退原始 reason 保持可读性。
  return translated == key ? reason : translated;
}

/// 审核中心入口页面，支持通过 `initialTab` 深链或快捷入口直接定位到目标工作台标签页。
class ModerationScreen extends ConsumerStatefulWidget {
  const ModerationScreen({super.key, this.initialTab = 0});
  final int initialTab;

  @override
  ConsumerState<ModerationScreen> createState() => _ModerationScreenState();
}

/// 审核中心页面状态：协调 7 栏 `TabController` 与概览页共享的全局统计数据拉取。
class _ModerationScreenState extends ConsumerState<ModerationScreen>
    with TickerProviderStateMixin {
  late final TabController _tabController;

  V2ModerationStats? _stats;
  bool _statsLoading = true;
  Object? _statsError;

  @override
  void initState() {
    super.initState();
    // 将初始下标钳制在 0..6 合法范围内，避免外部路由参数越界导致断言异常。
    _tabController = TabController(
      length: 7,
      vsync: this,
      initialIndex: widget.initialTab.clamp(0, 6),
    );
    enableTabHaptics(_tabController);
    _loadStats();
  }

  @override
  void dispose() {
    _tabController.dispose();
    super.dispose();
  }

  /// 拉取审核概览统计，并在遭遇 HTTP 403 时联动全局未读汇总控制器感知权限变更。
  Future<void> _loadStats() async {
    // 提前捕获权限变更回调，以便审核权限被收回时立即刷新导航角标与入口可见性。
    final permissionChanged = unreadSummaryEnabled
        ? ref.read(unreadSummaryProvider.notifier).capturePermissionChange()
        : null;
    setState(() {
      _statsLoading = true;
      _statsError = null;
    });
    try {
      final s = await ref.read(moderationApiProvider).stats();
      if (!mounted) return;
      setState(() {
        _stats = s;
        _statsLoading = false;
      });
    } catch (e) {
      // 403 表示当前会话已无审核权限，通知未读汇总状态机重新校验权限边界。
      if (e is ApiException && e.isForbidden) permissionChanged?.call();
      if (!mounted) return;
      setState(() {
        _statsError = e;
        _statsLoading = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    return Scaffold(
      backgroundColor: social.surfaceBase,
      appBar: AppBar(
        leading: const SafeBackButton(),
        backgroundColor: social.glassSurface,
        elevation: 0,
        scrolledUnderElevation: 0,
        title: Text(l10n.t('moderation.title')),
        // 顶部可横向滚动的胶囊标签栏，覆盖全部 7 个审核子模块。
        bottom: PreferredSize(
          preferredSize: const Size.fromHeight(52),
          child: Align(
            alignment: Alignment.centerLeft,
            child: SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
              child: Container(
                padding: const EdgeInsets.all(4),
                decoration: BoxDecoration(
                  color: social.surfaceSubtle,
                  borderRadius: BorderRadius.circular(AppRadius.pill),
                ),
                child: TabBar(
                  controller: _tabController,
                  isScrollable: true,
                  tabAlignment: TabAlignment.start,
                  labelColor: scheme.onSurface,
                  unselectedLabelColor: scheme.onSurfaceVariant,
                  labelStyle: theme.textTheme.labelMedium?.copyWith(
                    fontWeight: FontWeight.w600,
                  ),
                  unselectedLabelStyle: theme.textTheme.labelMedium?.copyWith(
                    fontWeight: FontWeight.w500,
                  ),
                  dividerColor: Colors.transparent,
                  tabs: [
                    Tab(height: 32, text: l10n.t('moderation.tabs.overview')),
                    Tab(height: 32, text: l10n.t('moderation.tabs.content')),
                    Tab(height: 32, text: l10n.t('moderation.tabs.reports')),
                    Tab(height: 32, text: l10n.t('moderation.tabs.users')),
                    Tab(height: 32, text: l10n.t('moderation.tabs.appeals')),
                    Tab(height: 32, text: l10n.t('moderation.tabs.settings')),
                    Tab(height: 32, text: l10n.t('moderation.aiOps.title')),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
      // 桌面/宽屏下居中限宽至 960px，保持统计网格与审核卡片的阅读密度。
      body: Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(
            maxWidth: 960,
          ),
          child: TabBarView(
            controller: _tabController,
            children: [
              _OverviewTab(
                stats: _stats,
                loading: _statsLoading,
                error: _statsError,
                onRetry: _loadStats,
                onOpenTab: _tabController.animateTo,
              ),
              const _ContentTab(),
              const _ReportsTab(),
              const _UsersTab(),
              const _AppealsTab(),
              const _SettingsTab(),
              const AiOperationsTab(),
            ],
          ),
        ),
      ),
    );
  }
}

/// 审核概览标签页：以响应式指标网格展示全站审核存量与效率，并提供内容/举报队列快捷跳转。
class _OverviewTab extends StatelessWidget {
  const _OverviewTab({
    required this.stats,
    required this.loading,
    required this.error,
    required this.onRetry,
    required this.onOpenTab,
  });

  final V2ModerationStats? stats;
  final bool loading;
  final Object? error;
  final VoidCallback onRetry;
  final ValueChanged<int> onOpenTab;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    if (loading) return const LoadingView();
    if (error != null) return ErrorView(error: error!, onRetry: onRetry);
    if (stats == null) {
      return EmptyView(message: l10n.t('moderation.stats.empty'));
    }
    return RefreshIndicator(
      onRefresh: () async => onRetry(),
      child: LayoutBuilder(
        builder: (context, constraints) {
          // 宽屏（>= 720px）切换为 4 列、窄屏保持 2 列以兼顾卡片信息密度。
          final columns = constraints.maxWidth >= 720 ? 4 : 2;
          return ListView(
            padding: const EdgeInsets.fromLTRB(16, 12, 16, 32),
            children: [
              // 8 项核心运营指标网格：待审/通过/拒绝/标记/今日处理/未结举报/平均耗时/申诉通过率。
              GridView(
                shrinkWrap: true,
                physics: const NeverScrollableScrollPhysics(),
                gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
                  crossAxisCount: columns,
                  mainAxisSpacing: 10,
                  crossAxisSpacing: 10,
                  mainAxisExtent: 76,
                ),
                children: [
                  _StatCard(
                    icon: Icons.hourglass_top_outlined,
                    label: l10n.t('moderation.stats.pending'),
                    value: '${stats!.pending}',
                    color: const Color(0xFFE3A857),
                  ),
                  _StatCard(
                    icon: Icons.check_circle_outline,
                    label: l10n.t('moderation.stats.approved'),
                    value: '${stats!.approved}',
                    color: const Color(0xFF34A853),
                  ),
                  _StatCard(
                    icon: Icons.cancel_outlined,
                    label: l10n.t('moderation.stats.rejected'),
                    value: '${stats!.rejected}',
                    color: const Color(0xFFE0245E),
                  ),
                  _StatCard(
                    icon: Icons.flag_outlined,
                    label: l10n.t('moderation.stats.flagged'),
                    value: '${stats!.flagged}',
                    color: const Color(0xFFE94E77),
                  ),
                  _StatCard(
                    icon: Icons.task_alt,
                    label: l10n.t('moderation.stats.today_processed'),
                    value: '${stats!.todayProcessed}',
                  ),
                  _StatCard(
                    icon: Icons.report_problem_outlined,
                    label: l10n.t('moderation.stats.open_reports'),
                    value: '${stats!.openReports}',
                  ),
                  _StatCard(
                    icon: Icons.timer_outlined,
                    label: l10n.t('moderation.stats.avg_minutes'),
                    value: stats!.avgProcessMinutes.toStringAsFixed(1),
                  ),
                  _StatCard(
                    icon: Icons.gavel_outlined,
                    label: l10n.t('moderation.stats.appeal_success'),
                    value:
                        '${(stats!.appealSuccessRate * 100).toStringAsFixed(1)}%',
                  ),
                ],
              ),
              const SizedBox(height: 12),
              // 待办汇总快捷卡：集中展示三项积压指标，并一键跳转内容队列（1）或举报页（2）。
              SurfaceCard(
                radius: AppRadius.card,
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      l10n.t('moderation.tabs.content'),
                      style: theme.textTheme.titleSmall?.copyWith(
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 6),
                    Text(
                      '${l10n.t('moderation.stats.pending')}: ${stats!.pending} · '
                      '${l10n.t('moderation.stats.flagged')}: ${stats!.flagged} · '
                      '${l10n.t('moderation.stats.open_reports')}: ${stats!.openReports}',
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: scheme.onSurfaceVariant,
                        fontFeatures: const [FontFeature.tabularFigures()],
                      ),
                    ),
                    const SizedBox(height: 12),
                    Wrap(
                      spacing: 8,
                      runSpacing: 8,
                      children: [
                        FilledButton.tonal(
                          onPressed: () => onOpenTab(1),
                          style: FilledButton.styleFrom(
                            backgroundColor: social.primarySoft,
                            foregroundColor: scheme.primary,
                            shape: const StadiumBorder(),
                          ),
                          child: Text(l10n.t('moderation.tabs.content')),
                        ),
                        FilledButton.tonal(
                          onPressed: () => onOpenTab(2),
                          style: FilledButton.styleFrom(
                            backgroundColor: social.surfaceSubtle,
                            foregroundColor: scheme.onSurface,
                            shape: const StadiumBorder(),
                          ),
                          child: Text(l10n.t('moderation.tabs.reports')),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ],
          );
        },
      ),
    );
  }
}

/// 审核概览单个指标卡，使用等宽数字特性避免数值更新时横向抖动。
class _StatCard extends StatelessWidget {
  const _StatCard({
    required this.icon,
    required this.label,
    required this.value,
    this.color,
  });
  final IconData icon;
  final String label;
  final String value;
  final Color? color;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final tint = color ?? theme.colorScheme.primary;
    return SurfaceCard(
      radius: AppRadius.card,
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
      child: Column(
        mainAxisAlignment: MainAxisAlignment.center,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                padding: const EdgeInsets.all(5),
                decoration: BoxDecoration(
                  color: tint.withValues(alpha: 0.14),
                  borderRadius: BorderRadius.circular(8),
                ),
                child: Icon(icon, size: 14, color: tint),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  label,
                  style: theme.textTheme.labelSmall?.copyWith(
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ],
          ),
          const Spacer(),
          Text(
            value,
            style: theme.textTheme.titleLarge?.copyWith(
              fontWeight: FontWeight.w600,
              fontFeatures: const [FontFeature.tabularFigures()],
            ),
          ),
        ],
      ),
    );
  }
}

/// 内容审核队列标签页：支持多维筛选、认领/释放案件、单条处置、AI 建议及最多 100 条的批量操作。
class _ContentTab extends ConsumerStatefulWidget {
  const _ContentTab();

  @override
  ConsumerState<_ContentTab> createState() => _ContentTabState();
}

/// 内容审核队列状态：管理筛选条件、分页列表、多选集合、当前审核员身份与会话一致性防护。
class _ContentTabState extends ConsumerState<_ContentTab>
    with AutomaticKeepAliveClientMixin {
  late final AuthRepository _auth;
  late final ModerationApi _api;
  late final int _owner;
  late final void Function() _unsubscribe;
  final _searchController = TextEditingController();
  bool _expired = false;
  int _request = 0;
  String? _keyword;
  String _status = 'pending';
  String _priority = 'all';
  String _reason = 'all';
  String _dateRange = 'all';
  String _sort = 'newest';
  List<V2ModerationContentItem> _items = [];
  bool _loading = true;
  bool _loadingMore = false;
  bool _hasNext = false;
  int _page = 1;
  Object? _error;
  final _selectedPosts = <int>{};
  bool _applying = false;
  int? _reviewerId;
  bool _readingReviewer = false;
  ({String action, String note}) _bulkDraft = (action: 'flag', note: '');

  @override
  bool get wantKeepAlive => true;

  @override
  void initState() {
    super.initState();
    // 锁定初始化时的仓库实例与会话修订号，监听会话变化以在切号/登出时立即熔断。
    _auth = ref.read(authRepositoryProvider);
    _api = ref.read(moderationApiProvider);
    _owner = _auth.sessionRevision;
    _expired = _auth.isSessionChanging;
    _unsubscribe = _auth.listenSessionChanges(() {
      if (mounted &&
          (_auth.sessionRevision != _owner || _auth.isSessionChanging)) {
        _expire();
      }
    });
    _load();
  }

  @override
  void dispose() {
    _unsubscribe();
    _searchController.dispose();
    super.dispose();
  }

  /// 校验当前视图是否仍归属于初始会话与同一套仓库/API 实例，用于拦截异步竞态回写。
  bool get _current =>
      mounted &&
      !_expired &&
      identical(ref.read(authRepositoryProvider), _auth) &&
      identical(ref.read(moderationApiProvider), _api) &&
      !_auth.isSessionChanging &&
      _auth.sessionRevision == _owner;

  /// 会话失效时立即清空队列、勾选集合、审核员 ID、搜索框及批量草稿，并切入过期空态。
  void _expire() {
    if (_expired) return;
    setState(() {
      _expired = true;
      _items = [];
      _selectedPosts.clear();
      _reviewerId = null;
      _bulkDraft = (action: 'flag', note: '');
      _searchController.clear();
    });
  }

  /// 按当前全部筛选与排序参数拉取指定页的内容审核条目。
  Future<PagedResult<V2ModerationContentItem>> _readPage(int page) {
    return _api.content(
      status: _status,
      priority: _priority == 'all' ? null : _priority,
      reason: _reason == 'all' ? null : _reason,
      keyword: _keyword,
      dateRange: _dateRange,
      sort: _sort,
      page: page,
    );
  }

  /// 仅当列表中出现已认领案件时懒加载当前审核员 ID，用于判断「释放」按钮的归属权限。
  Future<void> _readReviewerIfAssigned() async {
    if (!_current ||
        _reviewerId != null ||
        _readingReviewer ||
        !_items.any((item) => item.assignedTo != null)) {
      return;
    }
    _readingReviewer = true;
    try {
      final reviewer = await ref.read(usersRepositoryProvider).getCurrentUser();
      if (_current && reviewer.userId > 0) {
        setState(() => _reviewerId = reviewer.userId);
      }
    } catch (_) {
      // 获取当前资料失败不阻塞审帖流程，后续下拉刷新或翻页可再次尝试补齐。
      // The queue can still be reviewed. A later refresh can retry the profile.
    } finally {
      _readingReviewer = false;
    }
  }

  /// 重置分页、勾选集合与批量草稿并重新加载第一页；通过递增 `_request` 丢弃过期响应。
  Future<void> _load() async {
    if (!_current) return;
    final request = ++_request;
    final keyword = _searchController.text.trim();
    _keyword = keyword.isEmpty ? null : keyword;
    setState(() {
      _loading = true;
      _error = null;
      _selectedPosts.clear();
      _bulkDraft = (action: 'flag', note: '');
      _page = 1;
      _hasNext = false;
    });
    try {
      final page = await _readPage(1);
      if (!_current || request != _request) return;
      setState(() {
        _items = page.items;
        _page = 1;
        _hasNext = page.hasNext;
        _loading = false;
        _loadingMore = false;
      });
      await _readReviewerIfAssigned();
    } catch (e) {
      if (!_current || request != _request) return;
      setState(() {
        _error = e;
        _loading = false;
        _loadingMore = false;
      });
    }
  }

  /// 触底追加下一页内容队列；若发起期间筛选被重置（`request != _request`）则直接忽略响应。
  Future<void> _loadMore() async {
    if (!_current || _loadingMore || !_hasNext || _loading) return;
    final request = _request;
    setState(() => _loadingMore = true);
    try {
      final next = _page + 1;
      final page = await _readPage(next);
      if (!_current || request != _request) return;
      setState(() {
        _items = [..._items, ...page.items];
        _page = next;
        _hasNext = page.hasNext;
        _loadingMore = false;
      });
      await _readReviewerIfAssigned();
    } catch (e) {
      if (!_current || request != _request) return;
      setState(() => _loadingMore = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  /// 弹出批量处置弹窗并提交 `bulkAction`。
  ///
  /// 备注长度按 UTF-8 字节数限制不超过 1000 字节；提交前再次核验 `_request` 与 `_applying`，
  /// 避免弹窗等待期间队列已刷新或并发提交。
  Future<void> _resolveBulk() async {
    if (!_current || _loading || _applying || _selectedPosts.isEmpty) return;
    final request = _request;
    final ids = _selectedPosts.toList();
    final l10n = AppLocalizations.of(context);
    var (action: action, note: note) = _bulkDraft;
    final decision = await showDialog<({String action, String note})>(
      context: context,
      builder: (dialogContext) => StatefulBuilder(
        builder: (context, update) {
          // 与后端字段字节长度约束对齐，按 UTF-8 编码后的字节数校验上限。
          final noteTooLong = utf8.encode(note.trim()).length > 1000;
          return AlertDialog(
            title: Text(l10n.t('moderation.bulk.title')),
            content: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Text('${l10n.t('moderation.bulk.selected')} ${ids.length}'),
                  DropdownButtonFormField<String>(
                    initialValue: action,
                    decoration: InputDecoration(
                      labelText: l10n.t('moderation.bulk.action'),
                    ),
                    items: [
                      for (final item in [
                        'approve',
                        'reject',
                        'flag',
                        'remove',
                        'restore',
                      ])
                        DropdownMenuItem(
                          value: item,
                          child: Text(l10n.t('moderation.bulk.$item')),
                        ),
                    ],
                    onChanged: (value) {
                      if (value != null) update(() => action = value);
                    },
                  ),
                  TextFormField(
                    initialValue: note,
                    maxLines: 3,
                    decoration: InputDecoration(
                      labelText: l10n.t('moderation.bulk.note'),
                      errorText: noteTooLong
                          ? l10n.t('moderation.bulk.note_too_long')
                          : null,
                    ),
                    onChanged: (value) => update(() => note = value),
                  ),
                ],
              ),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.of(dialogContext).pop(),
                child: Text(l10n.t('common.cancel')),
              ),
              FilledButton(
                onPressed: noteTooLong
                    ? null
                    : () => Navigator.of(
                        dialogContext,
                      ).pop((action: action, note: note.trim())),
                child: Text(l10n.t('common.confirm')),
              ),
            ],
          );
        },
      ),
    );
    // 若用户取消、会话失效、队列已发生重载或已有其他提交正在执行，则中止批量写操作。
    if (decision == null || !_current || request != _request || _applying) {
      return;
    }
    setState(() {
      _applying = true;
      _bulkDraft = decision;
    });
    try {
      final count = await _api.bulkAction(
        postIds: ids,
        action: decision.action,
        note: decision.note.isEmpty ? null : decision.note,
      );
      if (!_current) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text('${l10n.t('moderation.bulk.processed')} $count'),
        ),
      );
      await _load();
    } catch (e) {
      if (!_current) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (_current) setState(() => _applying = false);
    }
  }

  /// 对单条内容执行审核动作（`approve`/`reject`）或案件分配动作（`claim`/`release`）。
  ///
  /// - `claim`/`release` 仅允许用于 `pending`/`flagged` 案件，且释放需匹配当前审核员 ID；
  ///   成功或遇 HTTP 409 抢单冲突时整页重载以同步最新认领状态。
  /// - `reject` 会先弹出拒绝备注弹窗，普通审批/拒绝完成后乐观移出当前列表与勾选集。
  Future<void> _resolve(V2ModerationContentItem item, String action) async {
    if (!_current || _applying || !_items.contains(item)) return;
    final assignment = action == 'claim' || action == 'release';
    if (assignment) {
      // 端侧前置守卫：仅待审/已标记案件可认领或释放，且禁止释放他人持有的案件。
      if (item.status != 'pending' && item.status != 'flagged') return;
      if (action == 'claim' && item.assignedTo != null) return;
      if (action == 'release' &&
          (_reviewerId == null || item.assignedTo?.userId != _reviewerId)) {
        return;
      }
    }
    String? note;
    if (action == 'reject') {
      // 拒绝操作要求弹出备注输入框（允许提交空字符串，取消弹窗返回 null 则终止）。
      final l10n = AppLocalizations.of(context);
      var draft = '';
      note = await showDialog<String>(
        context: context,
        builder: (context) => AlertDialog(
          title: Text(l10n.t('moderation.users.reason_note')),
          content: TextField(
            key: const Key('moderation-rejection-note'),
            maxLines: 3,
            onChanged: (value) => draft = value,
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(context).pop(),
              child: Text(l10n.t('common.cancel')),
            ),
            FilledButton(
              onPressed: () => Navigator.of(context).pop(draft.trim()),
              child: Text(l10n.t('common.confirm')),
            ),
          ],
        ),
      );
      if (note == null || !_current || _applying || !_items.contains(item)) {
        return;
      }
    }
    setState(() => _applying = true);
    try {
      await _api.resolveContent(
        postId: item.postId,
        action: action,
        note: note,
      );
      if (!_current) return;
      if (assignment) {
        final l10n = AppLocalizations.of(context);
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(l10n.t('moderation.assignment.${action}_done')),
          ),
        );
        // 认领/释放会改变案件归属人信息，直接重载队列获取服务端最新分配快照。
        await _load();
        return;
      }
      // 审批/拒绝属于终态流转，直接从当前状态视图中乐观移除并同步清理多选状态。
      setState(() {
        _items.removeWhere((x) => x.caseId == item.caseId);
        _selectedPosts.remove(item.postId);
      });
    } catch (e) {
      if (!_current) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
      // 认领/释放返回 409 代表案件已被其他审核员抢先变更，自动重载拉齐视图。
      if (assignment && e is ApiException && e.statusCode == 409) await _load();
    } finally {
      if (_current) setState(() => _applying = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    // 监听仓库或 API Provider 被容器重建/替换，确保立即熔断旧会话状态。
    ref.listen(authRepositoryProvider, (_, auth) {
      if (!identical(_auth, auth)) _expire();
    });
    ref.listen(moderationApiProvider, (_, api) {
      if (!identical(_api, api)) _expire();
    });
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    if (_expired) {
      return EmptyView(message: l10n.t('visibility.sessionChanged'));
    }
    String optionLabel(String category, String option) => option == 'all'
        ? l10n.t('common.all')
        : category == 'reason'
        ? _moderationReasonLabel(l10n, option)
        : l10n.t('moderation.content.option.$option');

    final social = SocialColors.of(context);
    final filterBorder = OutlineInputBorder(
      borderRadius: BorderRadius.circular(AppRadius.inner),
      borderSide: BorderSide.none,
    );

    // 统一构建筛选下拉框，任一筛选项变更后立即触发第一页重查。
    Widget select(
      String category,
      String value,
      List<String> options,
      ValueChanged<String> update,
    ) {
      return DropdownButtonFormField<String>(
        key: Key('moderation-content-$category'),
        initialValue: value,
        isExpanded: true,
        decoration: InputDecoration(
          labelText: l10n.t('moderation.content.filter.$category'),
          filled: true,
          fillColor: social.surfaceSubtle,
          contentPadding: const EdgeInsets.symmetric(
            horizontal: 14,
            vertical: 10,
          ),
          border: filterBorder,
          enabledBorder: filterBorder,
          focusedBorder: filterBorder,
        ),
        items: [
          for (final option in options)
            DropdownMenuItem(
              value: option,
              child: Text(optionLabel(category, option)),
            ),
        ],
        onChanged: (next) {
          if (!_current || next == null || next == value) return;
          setState(() => update(next));
          _load();
        },
      );
    }

    return Column(
      children: [
        // 顶部筛选卡片：主状态下拉常驻显示，关键词/优先级/原因/时间/排序折叠在 ExpansionTile 内。
        SurfaceCard(
          radius: AppRadius.card,
          margin: const EdgeInsets.fromLTRB(
            AppGap.lg,
            AppGap.md,
            AppGap.lg,
            AppGap.sm,
          ),
          padding: const EdgeInsets.fromLTRB(AppGap.md, AppGap.md, AppGap.md, 0),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              select('status', _status, [
                'all',
                'pending',
                'approved',
                'rejected',
                'flagged',
                'removed',
                'restored',
              ], (value) => _status = value),
              Theme(
                data: theme.copyWith(dividerColor: Colors.transparent),
                child: ExpansionTile(
                  title: Text(l10n.t('moderation.content.filters')),
                  tilePadding: const EdgeInsets.symmetric(
                    horizontal: AppGap.sm,
                  ),
                  childrenPadding: const EdgeInsets.only(bottom: AppGap.md),
                  children: [
                    // 限制展开面板最大占屏高 30% 并允许内部滚动，避免小屏下把内容列表挤出视口。
                    ConstrainedBox(
                      constraints: BoxConstraints(
                        maxHeight: MediaQuery.sizeOf(context).height * 0.30,
                      ),
                      child: SingleChildScrollView(
                        child: Column(
                          children: [
                            TextField(
                              controller: _searchController,
                              decoration: InputDecoration(
                                labelText: l10n.t('moderation.content.search'),
                              ),
                              onSubmitted: (_) => _load(),
                            ),
                            const SizedBox(height: AppGap.md),
                            select('priority', _priority, [
                              'all',
                              'low',
                              'normal',
                              'high',
                              'urgent',
                            ], (value) => _priority = value),
                            const SizedBox(height: AppGap.md),
                            select('reason', _reason, [
                              'all',
                              'spam',
                              'harassment',
                              'hate',
                              'violence',
                              'adult',
                              'misinformation',
                              'copyright',
                              'other',
                            ], (value) => _reason = value),
                            const SizedBox(height: AppGap.md),
                            select('date', _dateRange, [
                              'all',
                              'today',
                              'yesterday',
                              'week',
                              'month',
                            ], (value) => _dateRange = value),
                            const SizedBox(height: AppGap.md),
                            select('sort', _sort, [
                              'newest',
                              'oldest',
                              'most_reports',
                              'most_engagement',
                            ], (value) => _sort = value),
                          ],
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
        // 内容队列主体 + 底部悬浮批量操作条（Stack 叠加）。
        Expanded(
          child: Stack(
            children: [
              Positioned.fill(
                child: _loading
                    ? const LoadingView()
                    : _error != null
                    ? ErrorView(error: _error!, onRetry: _load)
                    : _items.isEmpty
                    ? EmptyView(message: l10n.t('moderation.content.empty'))
                    : RefreshIndicator(
                        onRefresh: _load,
                        child: ListView.builder(
                          // 有勾选项时预留底部 96px 内边距，避免最后一张卡片被批量浮条遮挡。
                          padding: EdgeInsets.fromLTRB(
                            16,
                            4,
                            16,
                            _selectedPosts.isNotEmpty ? 96 : 16,
                          ),
                          itemCount: _items.length + (_hasNext ? 1 : 0),
                    itemBuilder: (_, i) {
                      // 尾部加载哨兵项：帧后触发下一页拉取以避开 build 期间同步 setState。
                      if (i >= _items.length) {
                        if (!_loadingMore) {
                          WidgetsBinding.instance.addPostFrameCallback((_) {
                            _loadMore();
                          });
                        }
                        return const Padding(
                          padding: EdgeInsets.symmetric(vertical: 16),
                          child: Center(
                            child: SizedBox.square(
                              dimension: 24,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            ),
                          ),
                        );
                      }
                      final item = _items[i];
                      final assignee = item.assignedTo;
                      final assignable =
                          item.status == 'pending' || item.status == 'flagged';
                      return Padding(
                        padding: const EdgeInsets.only(bottom: 12),
                        child: Container(
                          padding: const EdgeInsets.all(14),
                          decoration: BoxDecoration(
                            color: theme.cardTheme.color,
                            borderRadius: BorderRadius.circular(14),
                            border: Border.all(color: theme.dividerColor),
                          ),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              // 作者信息栏与批量勾选框（单次批量上限 100 条，达上限后禁用未选项）。
                              Row(
                                children: [
                                  AppAvatar(
                                    url: item.author.avatarUrl,
                                    size: 32,
                                  ),
                                  const SizedBox(width: 10),
                                  Expanded(
                                    child: Text(
                                      item.author.displayName.isEmpty
                                          ? item.author.username
                                          : item.author.displayName,
                                      style: theme.textTheme.titleSmall
                                          ?.copyWith(
                                            fontWeight: FontWeight.w700,
                                          ),
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                    ),
                                  ),
                                  Checkbox(
                                    key: Key(
                                      'moderation-select-${item.postId}',
                                    ),
                                    semanticLabel:
                                        '${l10n.t('moderation.bulk.select_post')} ${item.postId}',
                                    value: _selectedPosts.contains(item.postId),
                                    onChanged:
                                        _applying ||
                                            (_selectedPosts.length >= 100 &&
                                                !_selectedPosts.contains(
                                                  item.postId,
                                                ))
                                        ? null
                                        : (selected) {
                                            if (!_current) return;
                                            setState(() {
                                              if (selected == true) {
                                                _selectedPosts.add(item.postId);
                                              } else {
                                                _selectedPosts.remove(
                                                  item.postId,
                                                );
                                              }
                                            });
                                          },
                                  ),
                                ],
                              ),
                              const SizedBox(height: 8),
                              // 案件归属栏：仅在未认领或认领人为当前审核员时暴露「认领 / 释放」按钮。
                              Wrap(
                                crossAxisAlignment: WrapCrossAlignment.center,
                                spacing: 8,
                                children: [
                                  Text(
                                    assignee == null
                                        ? l10n.t(
                                            'moderation.assignment.unassigned',
                                          )
                                        : '${l10n.t('moderation.assignment.owner')} ${assignee.displayName.isEmpty ? assignee.username : assignee.displayName}',
                                  ),
                                  if (assignable &&
                                      (assignee == null ||
                                          assignee.userId == _reviewerId))
                                    OutlinedButton(
                                      key: Key(
                                        'moderation-assignment-${item.postId}',
                                      ),
                                      onPressed: _applying
                                          ? null
                                          : () => _resolve(
                                              item,
                                              assignee == null
                                                  ? 'claim'
                                                  : 'release',
                                            ),
                                      child: Text(
                                        l10n.t(
                                          assignee == null
                                              ? 'moderation.assignment.claim'
                                              : 'moderation.assignment.release',
                                        ),
                                      ),
                                    ),
                                ],
                              ),
                              Text(
                                item.content,
                                style: theme.textTheme.bodyMedium,
                                maxLines: 4,
                                overflow: TextOverflow.ellipsis,
                              ),
                              const SizedBox(height: 8),
                              // 元信息标签区：举报次数、去重后的举报原因列表及可选 AI 情绪信号徽章。
                              Wrap(
                                spacing: 6,
                                runSpacing: 6,
                                children: [
                                  Container(
                                    padding: const EdgeInsets.symmetric(
                                      horizontal: 8,
                                      vertical: 3,
                                    ),
                                    decoration: BoxDecoration(
                                      color: theme.colorScheme.error.withValues(
                                        alpha: 0.1,
                                      ),
                                      borderRadius: BorderRadius.circular(999),
                                    ),
                                    child: Text(
                                      '${l10n.t('moderation.content.reports')} ${item.reportCount}',
                                      style: theme.textTheme.labelSmall
                                          ?.copyWith(
                                            color: theme.colorScheme.error,
                                            fontWeight: FontWeight.w600,
                                          ),
                                    ),
                                  ),
                                  ...item.reportReasons.map(
                                    (r) => Container(
                                      padding: const EdgeInsets.symmetric(
                                        horizontal: 8,
                                        vertical: 3,
                                      ),
                                      decoration: BoxDecoration(
                                        color: theme
                                            .colorScheme
                                            .onSurfaceVariant
                                            .withValues(alpha: 0.1),
                                        borderRadius: BorderRadius.circular(
                                          999,
                                        ),
                                      ),
                                      child: Text(
                                        _moderationReasonLabel(l10n, r),
                                        style: theme.textTheme.labelSmall,
                                      ),
                                    ),
                                  ),
                                  if (item.sentimentSignal case final signal?)
                                    DecoratedBox(
                                      decoration: BoxDecoration(
                                        color: theme
                                            .colorScheme
                                            .surfaceContainerHighest,
                                        borderRadius: BorderRadius.circular(
                                          999,
                                        ),
                                      ),
                                      child: Padding(
                                        padding: const EdgeInsets.symmetric(
                                          horizontal: 8,
                                          vertical: 3,
                                        ),
                                        child: Text(
                                          l10n
                                              .t('moderation.content.sentiment')
                                              .replaceAll(
                                                '{label}',
                                                l10n.t(
                                                  'moderation.content.sentiment.${signal.label.name}',
                                                ),
                                              )
                                              .replaceAll(
                                                '{confidence}',
                                                NumberFormat.percentPattern(
                                                  l10n.locale.languageCode,
                                                ).format(signal.confidence),
                                              ),
                                          style: theme.textTheme.labelSmall,
                                        ),
                                      ),
                                    ),
                                ],
                              ),
                              // AI 辅助审核建议弹窗触发按钮。
                              Align(
                                alignment: Alignment.centerLeft,
                                child: ModerationAdviceButton(
                                  kind: 'post',
                                  targetId: item.postId,
                                ),
                              ),
                              // 仅当队列筛选为「待审核」时展示快捷拒绝/通过主操作栏。
                              if (_status == 'pending') ...[
                                const SizedBox(height: 12),
                                Row(
                                  children: [
                                    Expanded(
                                      child: OutlinedButton(
                                        key: Key(
                                          'moderation-content-reject-${item.postId}',
                                        ),
                                        onPressed: _applying
                                            ? null
                                            : () => _resolve(item, 'reject'),
                                        style: OutlinedButton.styleFrom(
                                          foregroundColor:
                                              theme.colorScheme.error,
                                        ),
                                        child: Text(l10n.t('moderation.reject')),
                                      ),
                                    ),
                                    const SizedBox(width: 8),
                                    Expanded(
                                      child: FilledButton(
                                        key: Key(
                                          'moderation-content-approve-${item.postId}',
                                        ),
                                        onPressed: _applying
                                            ? null
                                            : () => _resolve(item, 'approve'),
                                        child: Text(l10n.t('moderation.approve')),
                                      ),
                                    ),
                                  ],
                                ),
                              ],
                            ],
                          ),
                        ),
                      );
                    },
                  ),
                ),
              ),
              // 底部悬浮上下文操作条：有选中帖子时展示已选数量、清空与批量处置入口。
              Positioned(
                left: 16,
                right: 16,
                bottom: 16,
                child: Center(
                  child: FloatingContextHud(
                    visible: _selectedPosts.isNotEmpty,
                    count: _selectedPosts.length,
                    clearLabel: l10n.t('common.cancel'),
                    onClear: _applying
                        ? null
                        : () => setState(_selectedPosts.clear),
                    action: FilledButton(
                      onPressed: _applying || _loading ? null : _resolveBulk,
                      child: Text(
                        '${l10n.t('moderation.bulk.selected')} ${_selectedPosts.length}',
                        style: const TextStyle(
                          fontFeatures: [FontFeature.tabularFigures()],
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ],
          ),
        ),
      ],
    );
  }
}

/// 举报工单标签页：按「待处理 / 已处理」分段展示举报记录，支持 AI 建议与解决/驳回/重开工单。
class _ReportsTab extends ConsumerStatefulWidget {
  const _ReportsTab();

  @override
  ConsumerState<_ReportsTab> createState() => _ReportsTabState();
}

/// 举报工单标签页状态，管理分段筛选、分页加载与单条工单状态流转。
class _ReportsTabState extends ConsumerState<_ReportsTab>
    with AutomaticKeepAliveClientMixin {
  String _status = 'pending';
  List<V2ModerationReport> _items = [];
  bool _loading = true;
  bool _loadingMore = false;
  bool _hasNext = false;
  int _page = 1;
  Object? _error;

  @override
  bool get wantKeepAlive => true;

  @override
  void initState() {
    super.initState();
    _load();
  }

  /// 按当前分段状态重拉第一页举报工单。
  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
      _page = 1;
      _hasNext = false;
    });
    try {
      final page = await ref
          .read(moderationApiProvider)
          .reports(status: _status, page: 1);
      if (!mounted) return;
      setState(() {
        _items = page.items;
        _page = 1;
        _hasNext = page.hasNext;
        _loading = false;
        _loadingMore = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e;
        _loading = false;
        _loadingMore = false;
      });
    }
  }

  /// 触底加载下一页举报工单，失败时以提示条反馈并保留已有数据。
  Future<void> _loadMore() async {
    if (_loadingMore || !_hasNext || _loading) return;
    setState(() => _loadingMore = true);
    try {
      final next = _page + 1;
      final page = await ref
          .read(moderationApiProvider)
          .reports(status: _status, page: next);
      if (!mounted) return;
      setState(() {
        _items = [..._items, ...page.items];
        _page = next;
        _hasNext = page.hasNext;
        _loadingMore = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() => _loadingMore = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  /// 提交工单目标状态（`resolved`/`dismissed`/`pending`），成功后乐观移出当前状态列表。
  Future<void> _resolve(V2ModerationReport r, String status) async {
    try {
      await ref
          .read(moderationApiProvider)
          .updateReport(reportId: r.reportId, status: status);
      if (!mounted) return;
      setState(() => _items.removeWhere((x) => x.reportId == r.reportId));
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  /// 将 ISO-8601 时间戳转换为本地简短月日时分；解析失败时原样回退字符串。
  String _formatDate(String iso) {
    final dt = DateTime.tryParse(iso);
    if (dt == null) return iso;
    return DateFormat.Md().add_Hm().format(dt.toLocal());
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final emptyMessage = _status == 'resolved'
        ? l10n.t('moderation.reports.empty_resolved')
        : l10n.t('moderation.reports.empty');
    return Column(
      children: [
        // 顶部状态分段切换器：在「待处理（pending）」与「已解决（resolved）」之间切换并重拉列表。
        Padding(
          padding: const EdgeInsets.all(12),
          child: SegmentedButton<String>(
            selected: {_status},
            showSelectedIcon: false,
            onSelectionChanged: (s) {
              setState(() => _status = s.first);
              _load();
            },
            segments: [
              ButtonSegment(
                value: 'pending',
                label: Text(l10n.t('moderation.reports.filter.open')),
              ),
              ButtonSegment(
                value: 'resolved',
                label: Text(l10n.t('moderation.reports.filter.resolved')),
              ),
            ],
          ),
        ),
        Expanded(
          child: _loading
              ? const LoadingView()
              : _error != null
              ? ErrorView(error: _error!, onRetry: _load)
              : _items.isEmpty
              ? EmptyView(message: emptyMessage)
              : RefreshIndicator(
                  onRefresh: _load,
                  child: ListView.builder(
                    padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
                    itemCount: _items.length + (_hasNext ? 1 : 0),
                    itemBuilder: (_, i) {
                      // 尾部哨兵项：帧回调触发增量加载，避免 build 期间同步更新状态。
                      if (i >= _items.length) {
                        if (!_loadingMore) {
                          WidgetsBinding.instance.addPostFrameCallback((_) {
                            _loadMore();
                          });
                        }
                        return const Padding(
                          padding: EdgeInsets.symmetric(vertical: 16),
                          child: Center(
                            child: SizedBox.square(
                              dimension: 24,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            ),
                          ),
                        );
                      }
                      final r = _items[i];
                      final isResolved = _status == 'resolved';
                      return Padding(
                        padding: const EdgeInsets.only(bottom: 12),
                        child: Container(
                          padding: const EdgeInsets.all(14),
                          decoration: BoxDecoration(
                            color: theme.cardTheme.color,
                            borderRadius: BorderRadius.circular(14),
                            border: Border.all(color: theme.dividerColor),
                          ),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Row(
                                children: [
                                  Container(
                                    padding: const EdgeInsets.all(6),
                                    decoration: BoxDecoration(
                                      color: theme.colorScheme.error.withValues(
                                        alpha: 0.1,
                                      ),
                                      borderRadius: BorderRadius.circular(8),
                                    ),
                                    child: Icon(
                                      Icons.report_outlined,
                                      size: 16,
                                      color: theme.colorScheme.error,
                                    ),
                                  ),
                                  const SizedBox(width: 10),
                                  Expanded(
                                    child: Text(
                                      '${r.targetType} #${r.targetId}',
                                      style: theme.textTheme.titleSmall
                                          ?.copyWith(
                                            fontWeight: FontWeight.w700,
                                          ),
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                    ),
                                  ),
                                  Container(
                                    padding: const EdgeInsets.symmetric(
                                      horizontal: 8,
                                      vertical: 3,
                                    ),
                                    decoration: BoxDecoration(
                                      color: theme.colorScheme.error.withValues(
                                        alpha: 0.1,
                                      ),
                                      borderRadius: BorderRadius.circular(999),
                                    ),
                                    child: Text(
                                      _moderationReasonLabel(l10n, r.reason),
                                      style: theme.textTheme.labelSmall
                                          ?.copyWith(
                                            color: theme.colorScheme.error,
                                            fontWeight: FontWeight.w600,
                                          ),
                                    ),
                                  ),
                                ],
                              ),
                              const SizedBox(height: 8),
                              Text(
                                r.description,
                                style: theme.textTheme.bodyMedium,
                                maxLines: 3,
                                overflow: TextOverflow.ellipsis,
                              ),
                              const SizedBox(height: 8),
                              Row(
                                children: [
                                  Icon(
                                    Icons.schedule,
                                    size: 12,
                                    color: theme.colorScheme.onSurfaceVariant,
                                  ),
                                  const SizedBox(width: 4),
                                  Text(
                                    _formatDate(r.createdAt),
                                    style: theme.textTheme.bodySmall?.copyWith(
                                      color: theme.colorScheme.onSurfaceVariant,
                                    ),
                                  ),
                                ],
                              ),
                              const SizedBox(height: 8),
                              // 操作区：所有状态均提供 AI 建议；已解决工单支持重开，待处理工单支持驳回或解决。
                              Wrap(
                                spacing: 8,
                                runSpacing: 8,
                                alignment: WrapAlignment.end,
                                children: [
                                  ModerationAdviceButton(
                                    kind: r.targetType,
                                    targetId: r.targetId,
                                  ),
                                  if (isResolved)
                                    OutlinedButton(
                                      key: Key(
                                        'moderation-report-reopen-${r.reportId}',
                                      ),
                                      onPressed: () => _resolve(r, 'pending'),
                                      child: Text(
                                        l10n.t('moderation.reports.reopen'),
                                      ),
                                    )
                                  else ...[
                                    TextButton(
                                      onPressed: () => _resolve(r, 'dismissed'),
                                      child: Text(
                                        l10n.t('moderation.reports.dismiss'),
                                      ),
                                    ),
                                    FilledButton(
                                      onPressed: () => _resolve(r, 'resolved'),
                                      child: Text(
                                        l10n.t('moderation.reports.resolve'),
                                      ),
                                    ),
                                  ],
                                ],
                              ),
                            ],
                          ),
                        ),
                      );
                    },
                  ),
                ),
        ),
      ],
    );
  }
}

/// 审核用户风控管理标签页：支持关键词检索、状态与排序过滤、跳转用户主页及执行封禁/禁言/备注处置。
class _UsersTab extends ConsumerStatefulWidget {
  const _UsersTab();

  @override
  ConsumerState<_UsersTab> createState() => _UsersTabState();
}

/// 用户风控标签页状态：集成会话修订号熔断、`_request` 并发令牌去重与风控弹窗流程。
class _UsersTabState extends ConsumerState<_UsersTab>
    with AutomaticKeepAliveClientMixin {
  late final AuthRepository _auth;
  late final ModerationApi _api;
  late final int _revision;
  late final void Function() _unsubscribe;
  bool _expired = false;
  int _request = 0;
  String? _search;
  String _status = 'all';
  String _sort = 'newest';
  final _keywordController = TextEditingController();
  List<V2ModerationUserItem> _items = [];
  bool _loading = true;
  bool _loadingMore = false;
  bool _hasNext = false;
  int _page = 1;
  Object? _error;

  @override
  bool get wantKeepAlive => true;

  @override
  void initState() {
    super.initState();
    // 绑定初始化时的会话版本与仓库实例，防止账号切换后误操作他人数据。
    _auth = ref.read(authRepositoryProvider);
    _api = ref.read(moderationApiProvider);
    _revision = _auth.sessionRevision;
    _expired = _auth.isSessionChanging;
    _unsubscribe = _auth.listenSessionChanges(() {
      if (mounted &&
          (_auth.sessionRevision != _revision || _auth.isSessionChanging)) {
        _expire();
      }
    });
    _load();
  }

  @override
  void dispose() {
    _unsubscribe();
    _keywordController.dispose();
    super.dispose();
  }

  /// 检查当前视图是否仍绑定初始会话与同一套仓库/API 实例。
  bool get _current =>
      mounted &&
      !_expired &&
      identical(ref.read(authRepositoryProvider), _auth) &&
      identical(ref.read(moderationApiProvider), _api) &&
      !_auth.isSessionChanging &&
      _auth.sessionRevision == _revision;

  /// 会话变更后立即熔断并清空用户列表与搜索输入。
  void _expire() {
    if (_expired) return;
    setState(() {
      _expired = true;
      _items = [];
      _keywordController.clear();
    });
  }

  /// 递增请求令牌并按当前搜索词、状态和排序拉取第一页用户列表。
  Future<void> _load() async {
    if (!_current) return;
    final request = ++_request;
    final search = _keywordController.text.trim();
    _search = search.isEmpty ? null : search;
    setState(() {
      _loading = true;
      _error = null;
      _page = 1;
      _hasNext = false;
    });
    try {
      final page = await _api.users(
        status: _status == 'all' ? null : _status,
        sort: _sort,
        keyword: _search,
      );
      if (!_current || request != _request) return;
      setState(() {
        _items = page.items;
        _page = 1;
        _hasNext = page.hasNext;
        _loading = false;
        _loadingMore = false;
      });
    } catch (e) {
      if (!_current || request != _request) return;
      setState(() {
        _error = e;
        _loading = false;
        _loadingMore = false;
      });
    }
  }

  /// 追加下一页用户列表；校验 `_request` 防止旧查询结果污染新筛选列表。
  Future<void> _loadMore() async {
    if (!_current || _loadingMore || !_hasNext || _loading) return;
    final request = _request;
    setState(() => _loadingMore = true);
    try {
      final next = _page + 1;
      final page = await _api.users(
        status: _status == 'all' ? null : _status,
        sort: _sort,
        keyword: _search,
        page: next,
      );
      if (!_current || request != _request) return;
      setState(() {
        _items = [..._items, ...page.items];
        _page = next;
        _hasNext = page.hasNext;
        _loadingMore = false;
      });
    } catch (e) {
      if (!_current || request != _request) return;
      setState(() => _loadingMore = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  /// 弹出用户风控确认对话框并提交处置动作（`note`/`ban`/`unban`/`mute`/`unmute`）。
  ///
  /// 针对 `ban`/`mute` 额外采集小时数并校验纯数字与下限（禁言至少 1 小时，封禁允许 0 表示永久/默认）；
  /// `note` 动作仅提交 `note` 而不写入 `reason`，提交成功后重载用户列表刷新限制徽章。
  Future<void> _moderateUser(V2ModerationUserItem user, String action) async {
    if (!_current) return;
    final reason = TextEditingController();
    final duration = TextEditingController();
    final l10n = AppLocalizations.of(context);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text('${_actionLabel(l10n, action)} @${user.username}'),
        content: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              TextField(
                controller: reason,
                minLines: 2,
                maxLines: 4,
                decoration: InputDecoration(
                  labelText: l10n.t('moderation.users.reason_note'),
                ),
              ),
              if (action == 'ban' || action == 'mute') ...[
                const SizedBox(height: 12),
                TextField(
                  controller: duration,
                  keyboardType: TextInputType.number,
                  decoration: InputDecoration(
                    labelText: l10n.t('moderation.users.duration_hours'),
                    hintText: l10n.t('moderation.users.duration_default'),
                  ),
                ),
              ],
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: Text(l10n.t('common.cancel')),
          ),
          FilledButton(
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: Text(l10n.t('common.confirm')),
          ),
        ],
      ),
    );
    // 在释放控制器前先提取输入文本与纯非负整数时长，避免 dispose 后访问异常。
    final reasonText = reason.text.trim();
    final rawDuration = duration.text.trim();
    final durationHours = RegExp(r'^[0-9]+$').hasMatch(rawDuration)
        ? int.tryParse(rawDuration)
        : null;
    reason.dispose();
    duration.dispose();
    if (confirmed != true || !_current) return;
    // 时长留空沿用服务端默认；填写时要求禁言 >= 1 小时、封禁 >= 0 小时。
    if ((action == 'ban' || action == 'mute') &&
        rawDuration.isNotEmpty &&
        (durationHours == null || durationHours < (action == 'mute' ? 1 : 0))) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.t('moderation.users.duration_invalid'))),
      );
      return;
    }

    try {
      await _api.restrictUser(
        userId: user.userId,
        action: action,
        reason: action == 'note' || reasonText.isEmpty ? null : reasonText,
        note: reasonText.isEmpty ? null : reasonText,
        durationHours: action == 'ban' || action == 'mute'
            ? durationHours
            : null,
      );
      await _load();
    } catch (e) {
      if (!_current) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    ref.listen(authRepositoryProvider, (_, auth) {
      if (!identical(_auth, auth)) _expire();
    });
    ref.listen(moderationApiProvider, (_, api) {
      if (!identical(_api, api)) _expire();
    });
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    if (_expired) {
      return EmptyView(message: l10n.t('visibility.sessionChanged'));
    }
    return Column(
      children: [
        // 顶部检索与筛选栏：支持按用户名/关键词搜索，以及账号状态与排序维度切换。
        Padding(
          padding: const EdgeInsets.all(12),
          child: Column(
            children: [
              TextField(
                controller: _keywordController,
                decoration: InputDecoration(
                  hintText: l10n.t('moderation.users.search'),
                  prefixIcon: const Icon(Icons.search),
                  isDense: true,
                ),
                onSubmitted: (_) => _load(),
              ),
              const SizedBox(height: 8),
              Wrap(
                spacing: 12,
                children: [
                  DropdownButton<String>(
                    key: const Key('moderation-users-status'),
                    value: _status,
                    items: [
                      DropdownMenuItem(
                        value: 'all',
                        child: Text(l10n.t('common.all')),
                      ),
                      for (final status in [
                        'active',
                        'suspended',
                        'disabled',
                        'pending',
                      ])
                        DropdownMenuItem(
                          value: status,
                          child: Text(l10n.t('moderation.users.$status')),
                        ),
                    ],
                    onChanged: (value) {
                      if (value == null || value == _status) return;
                      setState(() => _status = value);
                      _load();
                    },
                  ),
                  DropdownButton<String>(
                    key: const Key('moderation-users-sort'),
                    value: _sort,
                    items: [
                      for (final sort in ['newest', 'oldest', 'reports'])
                        DropdownMenuItem(
                          value: sort,
                          child: Text(l10n.t('moderation.users.sort.$sort')),
                        ),
                    ],
                    onChanged: (value) {
                      if (value == null || value == _sort) return;
                      setState(() => _sort = value);
                      _load();
                    },
                  ),
                ],
              ),
            ],
          ),
        ),
        Expanded(
          child: _loading
              ? const LoadingView()
              : _error != null
              ? ErrorView(error: _error!, onRetry: _load)
              : _items.isEmpty
              ? EmptyView(message: l10n.t('moderation.users.empty'))
              : RefreshIndicator(
                  onRefresh: _load,
                  child: ListView.builder(
                    padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
                    itemCount: _items.length + (_hasNext ? 1 : 0),
                    itemBuilder: (_, i) {
                      if (i >= _items.length) {
                        if (!_loadingMore) {
                          WidgetsBinding.instance.addPostFrameCallback((_) {
                            _loadMore();
                          });
                        }
                        return const Padding(
                          padding: EdgeInsets.symmetric(vertical: 16),
                          child: Center(
                            child: SizedBox.square(
                              dimension: 24,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            ),
                          ),
                        );
                      }
                      final user = _items[i];
                      final restriction = user.activeRestriction ?? 'none';
                      // 处于封禁或禁言状态的用户卡片使用警戒色边框突出标识。
                      final restricted =
                          restriction == 'ban' || restriction == 'mute';
                      return Padding(
                        padding: const EdgeInsets.only(bottom: 12),
                        child: InkWell(
                          onTap: () => context.push('/users/${user.userId}'),
                          borderRadius: BorderRadius.circular(14),
                          child: Container(
                            padding: const EdgeInsets.all(12),
                            decoration: BoxDecoration(
                              color: theme.cardTheme.color,
                              borderRadius: BorderRadius.circular(14),
                              border: Border.all(
                                color: restricted
                                    ? theme.colorScheme.error.withValues(
                                        alpha: 0.4,
                                      )
                                    : theme.dividerColor,
                              ),
                            ),
                            child: Row(
                              children: [
                                AppAvatar(url: user.avatarUrl, size: 44),
                                const SizedBox(width: 12),
                                Expanded(
                                  child: Column(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.start,
                                    children: [
                                      Text(
                                        user.displayName.isEmpty
                                            ? '@${user.username}'
                                            : user.displayName,
                                        style: theme.textTheme.titleSmall
                                            ?.copyWith(
                                              fontWeight: FontWeight.w700,
                                            ),
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                      ),
                                      Text(
                                        '@${user.username} · ${user.status}',
                                        style: theme.textTheme.bodySmall
                                            ?.copyWith(
                                              color: theme
                                                  .colorScheme
                                                  .onSurfaceVariant,
                                            ),
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                      ),
                                      const SizedBox(height: 4),
                                      Wrap(
                                        spacing: 6,
                                        runSpacing: 4,
                                        children: [
                                          Container(
                                            padding: const EdgeInsets.symmetric(
                                              horizontal: 8,
                                              vertical: 2,
                                            ),
                                            decoration: BoxDecoration(
                                              color: theme.colorScheme.error
                                                  .withValues(alpha: 0.1),
                                              borderRadius:
                                                  BorderRadius.circular(999),
                                            ),
                                            child: Text(
                                              '${l10n.t('moderation.users.reports')} ${user.reportCount}',
                                              style: theme.textTheme.labelSmall
                                                  ?.copyWith(
                                                    color:
                                                        theme.colorScheme.error,
                                                  ),
                                            ),
                                          ),
                                          if (restriction != 'none')
                                            Container(
                                              padding:
                                                  const EdgeInsets.symmetric(
                                                    horizontal: 8,
                                                    vertical: 2,
                                                  ),
                                              decoration: BoxDecoration(
                                                color: theme
                                                    .colorScheme
                                                    .tertiary
                                                    .withValues(alpha: 0.1),
                                                borderRadius:
                                                    BorderRadius.circular(999),
                                              ),
                                              child: Text(
                                                _actionLabel(l10n, restriction),
                                                style: theme
                                                    .textTheme
                                                    .labelSmall
                                                    ?.copyWith(
                                                      color: theme
                                                          .colorScheme
                                                          .tertiary,
                                                    ),
                                              ),
                                            ),
                                        ],
                                      ),
                                    ],
                                  ),
                                ),
                                // 根据当前 activeRestriction 动态互斥生成封禁/解封与禁言/解除禁言菜单。
                                PopupMenuButton<String>(
                                  key: Key(
                                    'moderation-user-actions-${user.userId}',
                                  ),
                                  onSelected: (action) =>
                                      _moderateUser(user, action),
                                  itemBuilder: (_) => [
                                    PopupMenuItem(
                                      value: 'note',
                                      child: Text(
                                        l10n.t('moderation.users.add_note'),
                                      ),
                                    ),
                                    if (user.activeRestriction != 'ban')
                                      PopupMenuItem(
                                        value: 'ban',
                                        child: Text(
                                          l10n.t('moderation.users.ban'),
                                        ),
                                      ),
                                    if (user.activeRestriction == 'ban')
                                      PopupMenuItem(
                                        value: 'unban',
                                        child: Text(
                                          l10n.t('moderation.users.unban'),
                                        ),
                                      ),
                                    if (user.activeRestriction != 'mute')
                                      PopupMenuItem(
                                        value: 'mute',
                                        child: Text(
                                          l10n.t('moderation.users.mute'),
                                        ),
                                      ),
                                    if (user.activeRestriction == 'mute')
                                      PopupMenuItem(
                                        value: 'unmute',
                                        child: Text(
                                          l10n.t('moderation.users.unmute'),
                                        ),
                                      ),
                                  ],
                                ),
                              ],
                            ),
                          ),
                        ),
                      );
                    },
                  ),
                ),
        ),
      ],
    );
  }

  /// 将用户风控动作或限制类型编码映射为本地化展示文案，未知动作原样回退。
  String _actionLabel(AppLocalizations l10n, String action) {
    return switch (action) {
      'note' => l10n.t('moderation.users.add_note'),
      'ban' => l10n.t('moderation.users.ban'),
      'unban' => l10n.t('moderation.users.unban'),
      'mute' => l10n.t('moderation.users.mute'),
      'unmute' => l10n.t('moderation.users.unmute'),
      _ => action,
    };
  }
}

/// 用户申诉审批标签页：支持按申诉状态过滤、手动翻页与待处理申诉的通过/驳回审批。
class _AppealsTab extends ConsumerStatefulWidget {
  const _AppealsTab();

  @override
  ConsumerState<_AppealsTab> createState() => _AppealsTabState();
}

/// 申诉审批标签页状态：绑定会话失效熔断，并通过 `_deciding` 互斥审批弹窗与并发操作。
class _AppealsTabState extends ConsumerState<_AppealsTab>
    with AutomaticKeepAliveClientMixin {
  static const _statuses = ['all', 'pending', 'approved', 'rejected'];
  late final AuthRepository _auth;
  late final ModerationApi _api;
  late final int _revision;
  late final VoidCallback _unsubscribe;
  List<V2ModerationAppeal> _items = [];
  String _status = 'pending';
  bool _loading = false;
  bool _hasNext = false;
  bool _expired = false;
  bool _deciding = false;
  int _page = 1;
  Object? _error;

  @override
  bool get wantKeepAlive => true;

  @override
  void initState() {
    super.initState();
    _auth = ref.read(authRepositoryProvider);
    _api = ref.read(moderationApiProvider);
    _revision = _auth.sessionRevision;
    _expired = _auth.isSessionChanging;
    _unsubscribe = _auth.listenSessionChanges(() {
      if (mounted &&
          (_auth.sessionRevision != _revision || _auth.isSessionChanging)) {
        _expire();
      }
    });
    _load();
  }

  @override
  void dispose() {
    _unsubscribe();
    super.dispose();
  }

  /// 会话变更后熔断页面并清空申诉列表与错误态。
  void _expire() {
    if (_expired) return;
    setState(() {
      _expired = true;
      _items = [];
      _error = null;
    });
  }

  /// 校验当前页面是否仍属于初始会话与同一套仓库/API 实例。
  bool get _current =>
      mounted &&
      !_expired &&
      identical(ref.read(authRepositoryProvider), _auth) &&
      identical(ref.read(moderationApiProvider), _api) &&
      !_auth.isSessionChanging &&
      _auth.sessionRevision == _revision;

  /// 拉取申诉列表；`more=false` 时重置为首页，`more=true` 时增量追加下一页。
  Future<void> _load({bool more = false}) async {
    if (!_current || _loading || (more && !_hasNext)) return;
    setState(() {
      _loading = true;
      _error = null;
      if (!more) _items = [];
    });
    final next = more ? _page + 1 : 1;
    try {
      final page = await _api.appeals(status: _status, page: next);
      if (!_current) return;
      setState(() {
        _items = more ? [..._items, ...page.items] : page.items;
        _page = next;
        _hasNext = page.hasNext;
      });
    } catch (e) {
      if (!_current) return;
      // 翻页失败仅弹提示条以保留已加载内容，首页失败则进入全屏错误态提供重试。
      if (more) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
      } else {
        setState(() => _error = e);
      }
    } finally {
      if (_current) setState(() => _loading = false);
    }
  }

  /// 审批单条待处理申诉（`approved` 或 `rejected`）。
  ///
  /// 管理员答复按 UTF-8 字节数限制 <= 2000 字节；若服务端返回 HTTP 409 或业务码 `40901`
  /// （表示已被其他审核员先行结案），则给出已处理提示并立即重载队列。
  Future<void> _decide(V2ModerationAppeal appeal, String status) async {
    if (!_current ||
        _deciding ||
        _loading ||
        appeal.appealStatus != 'pending' ||
        !_items.contains(appeal)) {
      return;
    }
    final l10n = AppLocalizations.of(context);
    setState(() => _deciding = true);
    var reply = '';
    try {
      final result = await showDialog<String>(
        context: context,
        builder: (dialog) => StatefulBuilder(
          builder: (_, updateDialog) {
            // 与服务端答复字段字节上限保持一致，超长时禁用确认按钮。
            final tooLong = utf8.encode(reply).length > 2000;
            return AlertDialog(
              title: Text(
                l10n.t(
                  status == 'approved'
                      ? 'moderation.appeals.approve'
                      : 'moderation.appeals.reject',
                ),
              ),
              content: TextField(
                onChanged: (value) => updateDialog(() => reply = value.trim()),
                maxLines: 3,
                decoration: InputDecoration(
                  labelText: l10n.t('moderation.appeals.response_hint'),
                  errorText: tooLong
                      ? l10n.t('moderation.appeals.reply_too_long')
                      : null,
                ),
              ),
              actions: [
                TextButton(
                  onPressed: () => Navigator.pop(dialog),
                  child: Text(l10n.t('common.cancel')),
                ),
                FilledButton(
                  onPressed: tooLong
                      ? null
                      : () => Navigator.pop(dialog, reply),
                  child: Text(l10n.t('common.confirm')),
                ),
              ],
            );
          },
        ),
      );
      if (!_current || result == null) return;
      await _api.updateAppeal(
        appealId: appeal.appealId,
        status: status,
        response: result,
      );
      if (_current) await _load();
    } catch (e) {
      if (!_current) return;
      // 409 / 40901 表示该申诉已被其他审核员并发结案，提示后强制刷新消除过期条目。
      final handled =
          e is ApiException && (e.statusCode == 409 || e.code == 40901);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            handled
                ? l10n.t('moderation.appeals.handled')
                : ErrorView.describe(context, e),
          ),
        ),
      );
      if (handled) await _load();
    } finally {
      if (_current) setState(() => _deciding = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    ref.listen(authRepositoryProvider, (_, auth) {
      if (!identical(_auth, auth)) _expire();
    });
    ref.listen(moderationApiProvider, (_, api) {
      if (!identical(_api, api)) _expire();
    });
    final l10n = AppLocalizations.of(context);
    if (_expired) {
      return EmptyView(message: l10n.t('visibility.sessionChanged'));
    }
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16),
          child: Align(
            alignment: AlignmentDirectional.centerStart,
            child: DropdownButton<String>(
              value: _status,
              items: [
                for (final status in _statuses)
                  DropdownMenuItem(
                    value: status,
                    child: Text(l10n.t('moderation.appeals.status.$status')),
                  ),
              ],
              // 正在加载或审批弹窗打开期间锁定筛选下拉，避免竞态切换状态。
              onChanged: _loading || _deciding
                  ? null
                  : (status) {
                      if (!_current || status == null || status == _status) {
                        return;
                      }
                      setState(() => _status = status);
                      _load();
                    },
            ),
          ),
        ),
        Expanded(child: _results(l10n)),
      ],
    );
  }

  /// 构建申诉列表主体：区分加载/错误/空态，渲染申诉卡片与底部「加载更多」按钮。
  Widget _results(AppLocalizations l10n) {
    if (_loading && _items.isEmpty) return const LoadingView();
    if (_error != null) return ErrorView(error: _error!, onRetry: _load);
    if (_items.isEmpty) {
      return EmptyView(message: l10n.t('moderation.appeals.empty'));
    }
    final theme = Theme.of(context);
    return RefreshIndicator(
      onRefresh: _deciding ? () async {} : _load,
      child: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          for (final appeal in _items)
            Card(
              key: ValueKey(appeal.appealId),
              margin: const EdgeInsets.only(bottom: 12),
              child: Padding(
                padding: const EdgeInsets.all(14),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        AppAvatar(url: appeal.user.avatarUrl, size: 32),
                        const SizedBox(width: 10),
                        Expanded(
                          child: Text(
                            '@${appeal.user.username} · #${appeal.statementId}',
                            style: theme.textTheme.titleSmall,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    Text(
                      l10n.t(
                        'moderation.appeals.status.${appeal.appealStatus}',
                      ),
                      style: theme.textTheme.labelMedium,
                    ),
                    const SizedBox(height: 8),
                    Text(appeal.appealMessage),
                    if (appeal.adminResponse.isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.only(top: 8),
                        child: Text(
                          appeal.adminResponse,
                          style: theme.textTheme.bodySmall,
                        ),
                      ),
                    if (appeal.appealStatus == 'pending')
                      Wrap(
                        spacing: 8,
                        children: [
                          OutlinedButton(
                            onPressed: _deciding || _loading
                                ? null
                                : () => _decide(appeal, 'rejected'),
                            child: Text(l10n.t('moderation.appeals.reject')),
                          ),
                          FilledButton(
                            onPressed: _deciding || _loading
                                ? null
                                : () => _decide(appeal, 'approved'),
                            child: Text(l10n.t('moderation.appeals.approve')),
                          ),
                        ],
                      ),
                  ],
                ),
              ),
            ),
          if (_hasNext)
            Center(
              child: OutlinedButton(
                onPressed: _loading || _deciding
                    ? null
                    : () => _load(more: true),
                child: Text(
                  l10n.t(
                    _loading
                        ? 'common.loading'
                        : 'moderation.appeals.load_more',
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

/// 审核系统策略配置标签页：按服务端下发的配置元信息动态渲染表单，并仅提交发生变更的差分项。
class _SettingsTab extends ConsumerStatefulWidget {
  const _SettingsTab();

  @override
  ConsumerState<_SettingsTab> createState() => _SettingsTabState();
}

/// 审核配置标签页状态：维护基准快照 `_previous` 计算增量 diff，并通过 `_fieldVersion` 重建输入框。
class _SettingsTabState extends ConsumerState<_SettingsTab>
    with AutomaticKeepAliveClientMixin {
  late final AuthRepository _auth;
  late final ModerationApi _api;
  late final int _revision;
  late final void Function() _unsubscribe;
  List<V2ModerationSetting> _items = [];
  Map<String, String> _previous = {};
  int _fieldVersion = 0;
  bool _loading = true;
  bool _saving = false;
  bool _expired = false;
  Object? _error;

  @override
  bool get wantKeepAlive => true;

  @override
  void initState() {
    super.initState();
    _auth = ref.read(authRepositoryProvider);
    _api = ref.read(moderationApiProvider);
    _revision = _auth.sessionRevision;
    _expired = _auth.isSessionChanging;
    _unsubscribe = _auth.listenSessionChanges(() {
      if (mounted &&
          (_auth.sessionRevision != _revision || _auth.isSessionChanging)) {
        _expire();
      }
    });
    _load();
  }

  @override
  void dispose() {
    _unsubscribe();
    super.dispose();
  }

  /// 校验当前视图是否仍绑定初始会话与同一套仓库/API 实例。
  bool get _current =>
      mounted &&
      !_expired &&
      identical(ref.read(authRepositoryProvider), _auth) &&
      identical(ref.read(moderationApiProvider), _api) &&
      !_auth.isSessionChanging &&
      _auth.sessionRevision == _revision;

  /// 会话失效时清空配置列表与基准快照，阻断后续保存操作。
  void _expire() {
    if (_expired) return;
    setState(() {
      _expired = true;
      _items = [];
      _previous = {};
    });
  }

  /// 用服务端最新配置替换本地状态与基准快照，并递增 `_fieldVersion` 强制 `TextFormField` 重载 `initialValue`。
  void _replace(List<V2ModerationSetting> settings) {
    _items = settings;
    _previous = {for (final item in settings) item.key: item.value};
    _fieldVersion++;
  }

  /// 从服务端重新加载全量审核配置；保存进行中直接忽略，防止覆盖未落库状态。
  Future<void> _load() async {
    if (!_current || _saving) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final settings = await _api.settings();
      if (!_current) return;
      setState(() {
        _replace(settings);
        _loading = false;
      });
    } catch (e) {
      if (!_current) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  /// 解析布尔配置字符串，兼容 `'true'` 与 `'1'` 两种服务端真值表示。
  bool _boolValue(String value) {
    return value == 'true' || value == '1';
  }

  /// 解析配置项标题/说明文案：优先命中客户端 i18n 词条，未定义时回退服务端 `label`/`description` 或 `key`。
  String _settingText(
    AppLocalizations l10n,
    V2ModerationSetting item,
    String field,
  ) {
    final key = 'moderation.settings.definitions.${item.key}.$field';
    final text = l10n.t(key);
    if (text != key) return text;
    if (field == 'label') {
      return item.label.isEmpty ? item.key : item.label;
    }
    return item.description;
  }

  /// 不可变更新单条配置在表单中的草稿值。
  void _setValue(V2ModerationSetting setting, String value) {
    setState(() {
      _items = _items
          .map(
            (item) =>
                item.key == setting.key ? item.copyWith(value: value) : item,
          )
          .toList(growable: false);
    });
  }

  /// 计算相对 `_previous` 发生变化的差分配置项并批量 `PATCH` 保存。
  ///
  /// 无任何脏字段时直接短路返回，避免空提交；保存成功后用服务端规范化后的返回覆盖本地快照。
  Future<void> _save() async {
    if (!_current || _loading || _saving) return;
    final changes = _items
        .where((item) => _previous[item.key] != item.value)
        .map((item) => {'key': item.key, 'value': item.value})
        .toList(growable: false);
    if (changes.isEmpty) return;
    final l10n = AppLocalizations.of(context);
    setState(() => _saving = true);
    try {
      final updated = await _api.updateSettings({'settings': changes});
      if (!_current) return;
      setState(() => _replace(updated));
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.t('moderation.settings.saved'))),
      );
    } catch (e) {
      if (!_current) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (_current) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    ref.listen(authRepositoryProvider, (_, auth) {
      if (!identical(_auth, auth)) _expire();
    });
    ref.listen(moderationApiProvider, (_, api) {
      if (!identical(_api, api)) _expire();
    });
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    if (_expired) {
      return EmptyView(message: l10n.t('visibility.sessionChanged'));
    }
    if (_loading) return const LoadingView();
    if (_error != null) return ErrorView(error: _error!, onRetry: _load);
    if (_items.isEmpty) {
      return EmptyView(message: l10n.t('moderation.settings.empty'));
    }
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          // 顶部提示横幅：概括审核配置页作用。
          Container(
            padding: const EdgeInsets.all(16),
            decoration: BoxDecoration(
              color: theme.colorScheme.primary.withValues(alpha: 0.06),
              borderRadius: BorderRadius.circular(14),
              border: Border.all(
                color: theme.colorScheme.primary.withValues(alpha: 0.2),
              ),
            ),
            child: Row(
              children: [
                Icon(Icons.settings_outlined, color: theme.colorScheme.primary),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        l10n.t('moderation.settings.title'),
                        style: theme.textTheme.titleSmall?.copyWith(
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        l10n.t('moderation.settings.description'),
                        style: theme.textTheme.bodySmall,
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(height: 16),
          // 动态配置项卡片：通过 (key, _fieldVersion) 复合 Key 在数据重置时重建表单控件。
          ..._items.map(
            (item) => Padding(
              key: ValueKey((item.key, _fieldVersion)),
              padding: const EdgeInsets.only(bottom: 12),
              child: Container(
                padding: const EdgeInsets.all(14),
                decoration: BoxDecoration(
                  color: theme.cardTheme.color,
                  borderRadius: BorderRadius.circular(14),
                  border: Border.all(color: theme.dividerColor),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Text(
                      _settingText(l10n, item, 'label'),
                      style: theme.textTheme.titleSmall?.copyWith(
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      _settingText(l10n, item, 'description'),
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: theme.colorScheme.onSurfaceVariant,
                      ),
                    ),
                    const SizedBox(height: 12),
                    if (item.valueType == 'boolean')
                      SwitchListTile(
                        key: Key('moderation-setting-${item.key}'),
                        contentPadding: EdgeInsets.zero,
                        title: Text(
                          item.key,
                          style: const TextStyle(fontFamily: 'monospace'),
                        ),
                        value: _boolValue(item.value),
                        onChanged: _saving
                            ? null
                            : (value) =>
                                  _setValue(item, value ? 'true' : 'false'),
                      )
                    else
                      TextFormField(
                        key: Key('moderation-setting-${item.key}'),
                        initialValue: item.value,
                        enabled: !_saving,
                        keyboardType: item.valueType == 'number'
                            ? TextInputType.number
                            : TextInputType.text,
                        decoration: InputDecoration(labelText: item.key),
                        onChanged: (value) => _setValue(item, value.trim()),
                      ),
                  ],
                ),
              ),
            ),
          ),
          const SizedBox(height: 8),
          SizedBox(
            width: double.infinity,
            child: FilledButton.icon(
              key: const Key('moderation-settings-save'),
              onPressed: _saving ? null : _save,
              icon: _saving
                  ? const SizedBox.square(
                      dimension: 16,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : const Icon(Icons.save_outlined),
              label: Text(
                _saving ? l10n.t('common.loading') : l10n.t('common.save'),
              ),
            ),
          ),
        ],
      ),
    );
  }
}
