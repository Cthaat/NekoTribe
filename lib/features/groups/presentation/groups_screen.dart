import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../shared/motion/skeleton.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/glass/liquid_glass_overlays.dart';
import '../../../shared/widgets/app_avatar.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../../../core/network/api_response.dart';
import '../domain/group_draft_metadata.dart';
import '../domain/group_models.dart';
import 'group_image_upload.dart';

part 'groups_create_dialog.dart';
part 'groups_list.dart';
part 'groups_invites_list.dart';
part 'group_social_card.dart';

class GroupsScreen extends ConsumerStatefulWidget {
  const GroupsScreen({super.key, this.initialTab = 0, this.inviteId});

  final int initialTab;
  final int? inviteId;

  @override
  ConsumerState<GroupsScreen> createState() => _GroupsScreenState();
}

class _GroupsScreenState extends ConsumerState<GroupsScreen>
    with TickerProviderStateMixin {
  late final TabController _tabController;
  int _membershipRevision = 0;
  final List<_GroupsTab> _tabs = [
    _GroupsTab(mode: 'discover', titleKey: 'group.discover'),
    _GroupsTab(mode: 'my', titleKey: 'group.my'),
    _GroupsTab(mode: 'invites', titleKey: 'group.invites'),
    _GroupsTab(mode: 'popular', titleKey: 'group.popular'),
  ];

  @override
  void initState() {
    super.initState();
    _tabController = TabController(
      length: _tabs.length,
      vsync: this,
      initialIndex: widget.initialTab < 0
          ? 0
          : widget.initialTab >= _tabs.length
          ? _tabs.length - 1
          : widget.initialTab,
    );
  }

  @override
  void dispose() {
    _tabController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final social = SocialColors.of(context);
    final dockInset = MediaQuery.sizeOf(context).width < AppBreakpoints.medium
        ? 80.0
        : 0.0;
    return Scaffold(
      backgroundColor: social.surfaceBase,
      extendBodyBehindAppBar: true,
      appBar: LiquidGlassAppBar(
        automaticallyImplyLeading:
            ModalRoute.of(context)?.impliesAppBarDismissal ?? false,
        title: Text(
          l10n.t('group.title'),
          style: theme.textTheme.titleLarge?.copyWith(
            fontSize: 18,
            fontWeight: FontWeight.w600,
          ),
        ),
        actions: [
          if (widget.inviteId != null)
            TextButton(
              onPressed: () => context.replace('/groups/invites'),
              child: Text(l10n.t('group.invites_view_all')),
            ),
          IconButton(
            tooltip: l10n.t('group.invite_input'),
            icon: const Icon(Icons.link),
            onPressed: () => context.push('/groups/invite'),
          ),
        ],
        bottom: PreferredSize(
          preferredSize: const Size.fromHeight(52),
          child: Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(
                maxWidth: AppBreakpoints.wideContentMaxWidth,
              ),
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
                child: AnimatedBuilder(
                  animation: _tabController,
                  builder: (context, _) => LiquidGlassSegmentedControl<int>(
                    options: [
                      for (final (index, tab) in _tabs.indexed)
                        (index, l10n.t(tab.titleKey)),
                    ],
                    tabController: _tabController,
                    selected: _tabController.index,
                    onSelect: _tabController.animateTo,
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
      body: Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(
            maxWidth: AppBreakpoints.wideContentMaxWidth,
          ),
          child: TabBarView(
            controller: _tabController,
            children: [
              _GroupsList(
                mode: 'discover',
                key: const PageStorageKey('disc'),
                emptyMessageKey: 'group.empty',
                emptyActionLabelKey: 'common.create',
                onEmptyAction: () =>
                    unawaited(_showCreateGroupDialog(context, ref)),
              ),
              _GroupsList(
                mode: 'my',
                key: PageStorageKey(('my', _membershipRevision)),
                emptyMessageKey: 'group.empty_my',
                emptyActionLabelKey: 'group.discover',
                onEmptyAction: () => _tabController.animateTo(0),
              ),
              _InvitesList(
                key: PageStorageKey(('inv', widget.inviteId)),
                inviteId: widget.inviteId,
                onAccepted: () => setState(() => _membershipRevision++),
              ),
              const _GroupsList(
                mode: 'popular',
                key: PageStorageKey('popular'),
                emptyMessageKey: 'group.empty',
              ),
            ],
          ),
        ),
      ),
      floatingActionButton: Padding(
        padding: EdgeInsets.only(bottom: dockInset),
        child: LiquidGlassFab(
          label: l10n.t('common.create'),
          icon: Icons.add,
          onPressed: () => _showCreateGroupDialog(context, ref),
        ),
      ),
    );
  }
}

class _GroupsTab {
  _GroupsTab({required this.mode, required this.titleKey});
  final String mode;
  final String titleKey;
}
