import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart';

import '../../../shared/widgets/glass/liquid_glass_overlays.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/motion/skeleton.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/app_avatar.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../../realtime/data/realtime_service.dart'
    show realtimeUserIdFromAccessToken;
import '../data/b22_chat_discovery_api.dart';
import '../domain/chat_models.dart';
import 'b22_call_history_sheet.dart';
import 'b22_chat_global_search_sheet.dart';
import 'channel_screen.dart';
import 'chat_realtime_binding.dart';
import 'conversation_screen.dart';

part 'chat_home_controller.dart';
part 'chat_home_tiles.dart';
part 'chat_create_channel_dialog.dart';
part 'chat_group_channel_picker.dart';

class ChatHomeScreen extends ConsumerStatefulWidget {
  const ChatHomeScreen({super.key});

  @override
  ConsumerState<ChatHomeScreen> createState() => _ChatHomeScreenState();
}

class _ChatHomeScreenState extends _ChatHomeController {
  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final isWide = MediaQuery.sizeOf(context).width >= 900;

    final listColumn = Column(
      children: [
        _ChatHomeFilterBar(_tabController),
        Expanded(
          child: SkeletonCrossFade(
            loading: _loading,
            child: _loading
                ? ListView(
                    padding: const EdgeInsets.symmetric(horizontal: 16),
                    children: [
                      for (var i = 0; i < 6; i++) const ListTileSkeleton(),
                    ],
                  )
                : _error != null
                ? ErrorView(error: _error!, onRetry: _load)
                : TabBarView(
                    controller: _tabController,
                    children: [
                      _buildDirectList(l10n, isWide),
                      _buildGroupsList(l10n),
                    ],
                  ),
          ),
        ),
      ],
    );

    if (isWide) {
      Widget detailPane;
      if (_selectedDm case final dm?) {
        detailPane = ConversationScreen(
          key: ValueKey('split-dm-${dm.conversationId}'),
          conversationId: dm.conversationId,
          title: dm.title,
          embedded: true,
        );
      } else if (_selectedChannel case final ch?) {
        detailPane = ChannelScreen(
          key: ValueKey('split-ch-${ch.groupId}-${ch.channelId}'),
          groupId: ch.groupId,
          channelId: ch.channelId,
          channelName: ch.name,
          embedded: true,
        );
      } else {
        detailPane = Center(
          child: Padding(
            padding: const EdgeInsets.all(32),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Container(
                  width: 64,
                  height: 64,
                  decoration: BoxDecoration(
                    color: scheme.primaryContainer,
                    shape: BoxShape.circle,
                  ),
                  child: Icon(
                    Icons.forum_outlined,
                    size: 30,
                    color: scheme.primary,
                  ),
                ),
                const SizedBox(height: 16),
                Text(
                  l10n.t('chat.select_conversation'),
                  style: theme.textTheme.titleMedium?.copyWith(
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(height: 6),
                Text(
                  l10n.t('chat.select_conversation_hint'),
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: scheme.onSurfaceVariant,
                  ),
                  textAlign: TextAlign.center,
                ),
              ],
            ),
          ),
        );
      }

      return Scaffold(
        backgroundColor: social.surfaceBase,
        body: Padding(
          padding: const EdgeInsets.all(12),
          child: Row(
            children: [
              SizedBox(
                width: 344,
                child: SurfaceCard(
                  radius: AppRadius.card,
                  padding: EdgeInsets.zero,
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      AppBar(
                        backgroundColor: Colors.transparent,
                        elevation: 0,
                        scrolledUnderElevation: 0,
                        title: Text(l10n.t('tab.messages')),
                        automaticallyImplyLeading: false,
                        actions: [
                          if (ref.watch(b22ChatDiscoveryEnabledProvider)) ...[
                            IconButton(
                              key: const Key('b22-home-global-search'),
                              tooltip: l10n.t('b22.search.open_action'),
                              onPressed: _openB22Search,
                              icon: const Icon(Icons.manage_search_rounded),
                            ),
                            IconButton(
                              key: const Key('b22-home-call-history'),
                              tooltip: l10n.t('b22.call_history.open_action'),
                              onPressed: _openB22CallHistory,
                              icon: const Icon(Icons.history_rounded),
                            ),
                          ],
                        ],
                      ),
                      Expanded(child: listColumn),
                    ],
                  ),
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: SurfaceCard(
                  radius: AppRadius.card,
                  padding: EdgeInsets.zero,
                  child: detailPane,
                ),
              ),
            ],
          ),
        ),
      );
    }

    return Scaffold(
      backgroundColor: social.surfaceBase,
      appBar: AppBar(
        backgroundColor: social.glassSurface,
        elevation: 0,
        scrolledUnderElevation: 0,
        title: Text(l10n.t('tab.messages')),
        actions: [
          if (ref.watch(b22ChatDiscoveryEnabledProvider)) ...[
            IconButton(
              key: const Key('b22-home-global-search'),
              tooltip: l10n.t('b22.search.open_action'),
              onPressed: _openB22Search,
              icon: const Icon(Icons.manage_search_rounded),
            ),
            IconButton(
              key: const Key('b22-home-call-history'),
              tooltip: l10n.t('b22.call_history.open_action'),
              onPressed: _openB22CallHistory,
              icon: const Icon(Icons.history_rounded),
            ),
          ],
        ],
      ),
      body: Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(
            maxWidth: AppBreakpoints.contentMaxWidth,
          ),
          child: listColumn,
        ),
      ),
    );
  }

  Widget _buildDirectList(AppLocalizations l10n, bool isWide) {
    if (_conversationError != null) {
      return ErrorView(
        error: _conversationError!,
        onRetry: () => _refreshConversations(userInitiated: true),
      );
    }
    if (_conversations.isEmpty &&
        _conversationPage == 1 &&
        !_hasMoreConversations) {
      return EmptyView(
        message: l10n.t('chat.empty'),
        icon: Icons.chat_bubble_outline,
        actionLabel: l10n.t('tab.discover'),
        onAction: () => context.push('/discover'),
      );
    }
    return RefreshIndicator(
      onRefresh: () =>
          _refreshConversations(page: _conversationPage, userInitiated: true),
      child: ListView.separated(
        padding: EdgeInsets.fromLTRB(10, 6, 10, isWide ? 16 : 108),
        itemCount:
            _conversations.length +
            (_conversationPage > 1 || _hasMoreConversations ? 1 : 0),
        separatorBuilder: (_, _) => const SizedBox(height: 6),
        itemBuilder: (_, i) {
          if (i == _conversations.length) {
            return Padding(
              padding: const EdgeInsets.symmetric(vertical: 8),
              child: Wrap(
                alignment: WrapAlignment.center,
                children: [
                  if (_conversationPage > 1)
                    TextButton(
                      onPressed: _loadingConversationPage
                          ? null
                          : () => _refreshConversations(
                              page: _conversationPage - 1,
                              userInitiated: true,
                            ),
                      child: Text(l10n.t('chat.conversations_previous_page')),
                    ),
                  if (_hasMoreConversations)
                    TextButton(
                      onPressed: _loadingConversationPage
                          ? null
                          : () => _refreshConversations(
                              page: _conversationPage + 1,
                              userInitiated: true,
                            ),
                      child: Text(l10n.t('chat.conversations_next_page')),
                    ),
                ],
              ),
            );
          }
          final c = _conversations[i];
          return _DirectConversationTile(
            conversation: c,
            selected: isWide && _selectedDm?.conversationId == c.conversationId,
            onTap: () => _openConversation(c),
          );
        },
      ),
    );
  }

  Widget _buildGroupsList(AppLocalizations l10n) {
    if (_groups.isEmpty && !_hasMoreGroups) {
      return EmptyView(
        message: l10n.t('chat.no_groups'),
        icon: Icons.groups_outlined,
        actionLabel: l10n.t('group.title'),
        onAction: () => context.go('/groups'),
      );
    }
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView.separated(
        padding: const EdgeInsets.fromLTRB(10, 6, 10, 108),
        itemCount: _groups.length + (_hasMoreGroups ? 1 : 0),
        separatorBuilder: (_, _) => const SizedBox(height: 6),
        itemBuilder: (_, i) {
          if (i == _groups.length) {
            return Padding(
              padding: const EdgeInsets.symmetric(vertical: 8),
              child: Center(
                child: TextButton(
                  onPressed: _loadingMoreGroups ? null : _loadMoreGroups,
                  child: Text(l10n.t('chat.more_groups')),
                ),
              ),
            );
          }
          final g = _groups[i];
          return _ChatGroupTile(group: g, onTap: () => _openGroup(g));
        },
      ),
    );
  }
}
