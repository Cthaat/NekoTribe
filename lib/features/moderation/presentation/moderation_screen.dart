import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart';

import '../../../core/network/api_exception.dart';
import '../../../core/network/api_response.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/motion/directional_switcher.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/app_avatar.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/safe_back_button.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../shared/widgets/ui/floating_context_hud.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../../../shared/widgets/ui/tactile_tab_bar.dart';
import '../../ai/presentation/moderation_advice_dialog.dart';
import '../../auth/data/auth_repository.dart';
import '../../notifications/data/unread_summary.dart';
import '../../notifications/presentation/unread_summary_controller.dart';
import '../data/moderation_api.dart';
import '../domain/moderation_models.dart';
import 'ai_operations_tab.dart';

part 'moderation_overview_tab.dart';
part 'moderation_content_controller.dart';
part 'moderation_content_tab.dart';
part 'moderation_reports_controller.dart';
part 'moderation_reports_tab.dart';
part 'moderation_users_controller.dart';
part 'moderation_users_tab.dart';
part 'moderation_appeals_controller.dart';
part 'moderation_appeals_tab.dart';
part 'moderation_settings_controller.dart';
part 'moderation_settings_tab.dart';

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
  return translated == key ? reason : translated;
}

class ModerationScreen extends ConsumerStatefulWidget {
  const ModerationScreen({super.key, this.initialTab = 0});
  final int initialTab;

  @override
  ConsumerState<ModerationScreen> createState() => _ModerationScreenState();
}

class _ModerationScreenState extends ConsumerState<ModerationScreen>
    with TickerProviderStateMixin {
  late final TabController _tabController;

  V2ModerationStats? _stats;
  bool _statsLoading = true;
  Object? _statsError;

  @override
  void initState() {
    super.initState();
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

  Future<void> _loadStats() async {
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
    final social = SocialColors.of(context);
    return Scaffold(
      backgroundColor: social.surfaceBase,
      appBar: AppBar(
        leading: const SafeBackButton(),
        backgroundColor: social.glassSurface,
        elevation: 0,
        scrolledUnderElevation: 0,
        title: Text(l10n.t('moderation.title')),
        bottom: PreferredSize(
          preferredSize: const Size.fromHeight(50),
          child: TactileScrollableTabBar(
            controller: _tabController,
            labels: [
              l10n.t('moderation.tabs.overview'),
              l10n.t('moderation.tabs.content'),
              l10n.t('moderation.tabs.reports'),
              l10n.t('moderation.tabs.users'),
              l10n.t('moderation.tabs.appeals'),
              l10n.t('moderation.tabs.settings'),
              l10n.t('moderation.aiOps.title'),
            ],
          ),
        ),
      ),
      body: Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 960),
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
