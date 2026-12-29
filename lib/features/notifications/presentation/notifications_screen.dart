import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart';

import '../../../core/utils/group_post_link.dart';
import '../../../shared/format/relative_time.dart';
import '../../../shared/format/user_agent.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/motion/directional_switcher.dart';
import '../../../shared/motion/entrance.dart';
import '../../../shared/motion/skeleton.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/app_avatar.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/status_views.dart';
import '../../realtime/data/realtime_service.dart';
import '../data/notifications_api.dart';
import '../data/unread_summary.dart';
import '../domain/notification_models.dart';
import 'unread_summary_controller.dart';
import 'unread_summary_sheet.dart';

part 'notification_actions.dart';
part 'notification_filters.dart';
part 'notification_card.dart';
part 'notification_list.dart';

class NotificationsScreen extends ConsumerStatefulWidget {
  const NotificationsScreen({super.key});

  @override
  ConsumerState<NotificationsScreen> createState() =>
      _NotificationsScreenState();
}

class _NotificationsScreenState extends ConsumerState<NotificationsScreen> {
  List<V2Notification> _items = [];
  bool _loading = true;
  bool _refreshing = false;
  bool _loadingMore = false;
  bool _hasNext = false;
  int _page = 1;
  Object? _error;
  bool _unreadOnly = false;
  bool _showDeleted = false;
  bool _markingListed = false;
  String? _type;
  String _clientCategory = 'all';
  final _collapsing = <int>{};
  final Set<int> _expandedIds = <int>{};
  int? _unreadCount;
  int _loadGen = 0;
  int _openRevision = 0;
  late RealtimeService _realtime;
  StreamSubscription<RemoteEvents>? _statusSub;
  StreamSubscription<int>? _recoverySub;
  late final void Function() _stopSessionListener;
  RemoteEvents _remoteEvents = RemoteEvents.unknown;

  void _update(VoidCallback change) => setState(change);

  @override
  void initState() {
    super.initState();
    _attachRealtime(ref.read(realtimeServiceProvider));
    final store = ref.read(tokenStoreProvider);
    var sessionRevision = store.revision;
    _stopSessionListener = store.listenSessionChanges(() {
      if (!mounted) return;
      if (sessionRevision != store.revision) {
        sessionRevision = store.revision;
        _resetMailbox();
      }
      if (!store.isSessionChanging) {
        scheduleMicrotask(() {
          if (mounted &&
              !store.isSessionChanging &&
              ref.read(authSessionProvider).isAuthenticated) {
            unawaited(_load());
          }
        });
      }
    });
    ref.listenManual(realtimeServiceProvider, (_, next) {
      _detachRealtime();
      _resetMailbox();
      _attachRealtime(next);
      unawaited(_load());
    });
    _load();
  }

  void _resetMailbox() {
    _collapsing.clear();
    _loadGen++;
    setState(() {
      _items = [];
      _unreadCount = null;
      _remoteEvents = RemoteEvents.unknown;
      _page = 1;
      _hasNext = false;
      _error = null;
      _loading = true;
      _refreshing = false;
      _loadingMore = false;
    });
  }

  void _attachRealtime(RealtimeService service) {
    _realtime = service;
    _remoteEvents = service.remoteEvents;
    service.addListener(_onRealtimeEvent);
    _statusSub = service.remoteStatus.listen((state) {
      if (!mounted ||
          !identical(_realtime, service) ||
          state != service.remoteEvents) {
        return;
      }
      setState(() => _remoteEvents = state);
    });
    _recoverySub = service.recovery.listen((_) {
      if (!mounted ||
          !identical(_realtime, service) ||
          service.remoteEvents != RemoteEvents.connected) {
        return;
      }
      unawaited(_load());
    });
    unawaited(service.connect());
  }

  void _detachRealtime() {
    _realtime.removeListener(_onRealtimeEvent);
    unawaited(_statusSub?.cancel());
    unawaited(_recoverySub?.cancel());
  }

  @override
  void dispose() {
    _stopSessionListener();
    _detachRealtime();
    super.dispose();
  }

  void _onRealtimeEvent(Map<String, dynamic> event) {
    if (!isNotificationRealtimeEvent(event['type'])) {
      return;
    }
    if (!mounted) return;
    unawaited(_load(soft: true));
  }

  bool Function() _captureMailboxOwner() {
    final store = ref.read(tokenStoreProvider);
    final revision = store.revision;
    final realtime = _realtime;
    return () =>
        mounted &&
        identical(_realtime, realtime) &&
        revision == store.revision &&
        !store.isSessionChanging;
  }

  Future<void> _load({bool soft = false}) async {
    final gen = ++_loadGen;
    final sameOwner = _captureMailboxOwner();
    if (!sameOwner()) return;
    bool current() => gen == _loadGen && sameOwner();
    if (!soft) {
      setState(() {
        _loading = true;
        _error = null;
        _page = 1;
        _hasNext = false;
      });
    } else if (mounted) {
      setState(() => _refreshing = true);
    }
    try {
      final api = ref.read(notificationsApiProvider);
      final page = await api.list(
        page: 1,
        type: _type,
        unreadOnly: _unreadOnly,
        showDeleted: _showDeleted,
      );
      if (!current()) return;
      final unreadCount = unreadSummaryEnabled ? null : await api.unreadCount();
      if (!current()) return;
      setState(() {
        _items = page.items;
        _page = 1;
        _hasNext = page.hasNext;
        _unreadCount = unreadCount;
        _loading = false;
        _refreshing = false;
        _loadingMore = false;
        _error = null;
      });
      if (unreadCount != null) {
        ref.read(notificationsUnreadProvider.notifier).set(unreadCount);
      }
    } catch (e) {
      if (!current()) return;
      setState(() {
        if (!soft) {
          _error = e;
        }
        _loading = false;
        _refreshing = false;
        _loadingMore = false;
      });
      if (soft) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
      }
    }
  }

  Future<void> _loadMore() async {
    if (_loadingMore || !_hasNext || _loading || _refreshing) return;
    final gen = _loadGen;
    final sameOwner = _captureMailboxOwner();
    if (!sameOwner()) return;
    bool current() => gen == _loadGen && sameOwner();
    setState(() => _loadingMore = true);
    try {
      final next = _page + 1;
      final page = await ref
          .read(notificationsApiProvider)
          .list(
            page: next,
            type: _type,
            unreadOnly: _unreadOnly,
            showDeleted: _showDeleted,
          );
      if (!current()) return;
      setState(() {
        final seen = _items.map((item) => item.notificationId).toSet();
        _items = [
          ..._items,
          ...page.items.where((item) => seen.add(item.notificationId)),
        ];
        _page = next;
        _hasNext = page.hasNext;
        _loadingMore = false;
      });
    } catch (e) {
      if (!current()) return;
      setState(() => _loadingMore = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  Map<String, dynamic> _metadataRecord(V2Notification n) {
    final metadata = n.metadata;
    if (metadata is Map) {
      return {
        for (final entry in metadata.entries) '${entry.key}': entry.value,
      };
    }
    return const {};
  }

  int? _metadataNumber(Map<String, dynamic> metadata, String key) {
    final value = metadata[key];
    if (value is int) return value;
    if (value is num) return value.toInt();
    if (value is String) return int.tryParse(value);
    return null;
  }

  String? _metadataString(Map<String, dynamic> metadata, String key) {
    final value = metadata[key];
    if (value is String && value.isNotEmpty) return value;
    if (value is num || value is bool) return '$value';
    return null;
  }

  bool _isGroupPostNotification(V2Notification n) {
    return n.resourceType == 'group_post' ||
        n.resourceType == 'group_comment' ||
        n.type == 'group_post' ||
        n.type == 'group_comment';
  }

  Future<String?> _groupSlugFor(
    V2Notification n,
    Map<String, dynamic> metadata,
  ) async {
    final groupSlug = _metadataString(metadata, 'group_slug');
    if (groupSlug != null && groupSlug.isNotEmpty) return groupSlug;

    final groupId =
        _metadataNumber(metadata, 'group_id') ??
        (n.resourceType == 'group' ? n.resourceId : null);
    if (groupId == null || groupId <= 0) return null;

    try {
      final groups = await ref.read(groupsApiProvider).myGroups(size: 100);
      for (final group in groups.items) {
        if (group.groupId == groupId) return group.slug;
      }
    } catch (_) {
      return null;
    }
    return null;
  }

  Future<String?> _detailRouteFor(V2Notification n) async {
    final metadata = _metadataRecord(n);
    if (n.type == 'group_invite' || n.resourceType == 'group_invite') {
      final cited = notificationTargetId(metadata['invite_id']);
      final resource = n.resourceType == 'group_invite'
          ? notificationTargetId(n.resourceId)
          : null;
      final invite = cited != null && resource != null && cited != resource
          ? null
          : cited ?? resource;
      return invite == null
          ? '/groups/invites'
          : '/groups/invites?invite=$invite';
    }
    if (n.type == 'login_alert') return '/account/active';
    if (_isGroupPostNotification(n)) {
      final target = groupPostFromNotification(
        isComment:
            n.type == 'group_comment' || n.resourceType == 'group_comment',
        resourceType: n.resourceType,
        resourceId: n.resourceId,
        metadata: metadata,
      );
      return target == null ? null : groupPostLocation(target);
    }

    final postId =
        notificationTargetId(metadata['target_post_id']) ??
        notificationTargetId(metadata['post_id']) ??
        notificationTargetId(metadata['source_post_id']) ??
        (n.resourceType == 'post' ? notificationTargetId(n.resourceId) : null);
    if (postId != null) {
      final cited = notificationTargetId(metadata['comment_id']);
      final resource = n.resourceType == 'comment'
          ? notificationTargetId(n.resourceId)
          : null;
      final commentId = cited != null && resource != null && cited != resource
          ? null
          : cited ?? resource;
      return commentId == null
          ? '/posts/$postId'
          : '/posts/$postId?comment=$commentId';
    }

    if (n.resourceType == 'user' && n.resourceId != null) {
      return '/users/${n.resourceId}';
    }
    final targetUserId = _metadataNumber(metadata, 'target_user_id');
    if (targetUserId != null && targetUserId > 0) {
      return '/users/$targetUserId';
    }

    if (n.resourceType == 'group') {
      final groupSlug = await _groupSlugFor(n, metadata);
      if (groupSlug == null || groupSlug.isEmpty) return null;
      return '/groups/$groupSlug';
    }
    return null;
  }

  Future<void> _onTap(V2Notification n) async {
    if (n.isDeleted) return;
    final sameOwner = _captureMailboxOwner();
    if (!sameOwner()) return;
    final revision = ++_openRevision;
    bool current() =>
        sameOwner() &&
        revision == _openRevision &&
        ModalRoute.of(context)?.isCurrent == true;

    if (n.type == 'direct_message' || n.resourceType == 'direct_message') {
      final conversationId = notificationTargetId(
        _metadataRecord(n)['conversation_id'],
      );
      try {
        final conversation = conversationId == null
            ? null
            : await ref
                  .read(chatApiProvider)
                  .getDirectConversation(conversationId);
        if (!current()) return;
        if (conversation == null) {
          final message = AppLocalizations.of(
            context,
          ).t('notification.direct_unavailable');
          ScaffoldMessenger.of(
            context,
          ).showSnackBar(SnackBar(content: Text(message)));
          return;
        }
        final participant = conversation.participant;
        final title = participant.displayName.isNotEmpty
            ? participant.displayName
            : participant.username;
        unawaited(
          context.push(
            '/chat/conversation/${conversation.conversationId}',
            extra: {'title': title},
          ),
        );
        if (!n.readFlag) unawaited(_setRead(n, true));
      } catch (error) {
        if (!current()) return;
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(ErrorView.describe(context, error))),
        );
      }
      return;
    }

    final route = await _detailRouteFor(n);
    if (!current()) return;
    if (route != null) {
      unawaited(context.push(route));
    }
    if (!n.readFlag) {
      unawaited(_setRead(n, true));
    }
  }

  double _remoteStatusHeight = 40;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final social = SocialColors.of(context);
    final visible = _visibleItems;
    final unread = unreadSummaryEnabled
        ? ref.watch(summaryNotificationCount)
        : _unreadCount;
    const tabsHeight = 58.0;
    final topInset =
        kToolbarHeight + tabsHeight + MediaQuery.paddingOf(context).top;
    final showRemoteStatus =
        _remoteEvents == RemoteEvents.unavailable ||
        _remoteEvents == RemoteEvents.connecting;
    final listInset = topInset + (showRemoteStatus ? _remoteStatusHeight : 0);

    final activeCategory = _unreadOnly ? 'unread' : _clientCategory;
    final activeTabIndex = switch (activeCategory) {
      'unread' => 1,
      'mentions' => 2,
      'system' => 3,
      _ => 0,
    };
    return Scaffold(
      backgroundColor: social.surfaceBase,
      extendBodyBehindAppBar: true,
      appBar: LiquidGlassAppBar(
        automaticallyImplyLeading:
            ModalRoute.of(context)?.impliesAppBarDismissal ?? false,
        title: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Flexible(
              child: Text(
                l10n.t('tab.notifications'),
                overflow: TextOverflow.ellipsis,
              ),
            ),
            if ((unread ?? 0) > 0) ...[
              const SizedBox(width: 8),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                decoration: BoxDecoration(
                  color: theme.colorScheme.primary.withValues(alpha: 0.12),
                  borderRadius: const BorderRadius.all(Radius.circular(999)),
                ),
                child: Text(
                  '$unread',
                  style: theme.textTheme.labelSmall?.copyWith(
                    color: theme.colorScheme.primary,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            ],
          ],
        ),
        actions: _mailboxActions(l10n),
        bottom: PreferredSize(
          preferredSize: const Size.fromHeight(tabsHeight),
          child: Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(
                maxWidth: AppBreakpoints.contentMaxWidth,
              ),
              child: _buildUnderlineTabs(context, l10n),
            ),
          ),
        ),
      ),
      body: Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(
            maxWidth: AppBreakpoints.contentMaxWidth,
          ),
          child: Stack(
            fit: StackFit.expand,
            children: [
              DirectionalTabSwitcher(
                index: activeTabIndex,
                child: KeyedSubtree(
                  key: ValueKey<String>(activeCategory),
                  child: _notificationList(visible, listInset),
                ),
              ),
              if (showRemoteStatus)
                Positioned(
                  top: topInset,
                  left: 0,
                  right: 0,
                  child: measureGlassOverlay(
                    Semantics(
                      liveRegion: true,
                      child: Container(
                        width: double.infinity,
                        padding: const EdgeInsets.symmetric(
                          horizontal: 16,
                          vertical: 8,
                        ),
                        decoration: BoxDecoration(
                          color: theme.colorScheme.surfaceContainerLow,
                          border: Border(
                            bottom: BorderSide(color: social.divider),
                          ),
                        ),
                        child: Text(
                          l10n.t(
                            _remoteEvents == RemoteEvents.unavailable
                                ? 'notification.realtime_unavailable'
                                : 'notification.realtime_connecting',
                          ),
                          style: theme.textTheme.bodySmall?.copyWith(
                            color: theme.colorScheme.onSurfaceVariant,
                          ),
                        ),
                      ),
                    ),
                    (height) {
                      if (_remoteStatusHeight != height) {
                        setState(() => _remoteStatusHeight = height);
                      }
                    },
                  ),
                ),
              if (_refreshing && _items.isNotEmpty)
                Positioned(
                  top: listInset,
                  left: 0,
                  right: 0,
                  child: const LinearProgressIndicator(minHeight: 2),
                ),
            ],
          ),
        ),
      ),
    );
  }
}
