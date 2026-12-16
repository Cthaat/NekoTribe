// 通知中心主页面：提供收件箱与回收站切换、实时推送增量同步、多维度筛选、已读/删除/恢复操作及业务路由分发。
// 核心流程：挂载时绑定 RealtimeService 与会话令牌存储；实时事件或断线重连后执行无闪烁软刷新，点击通知按类型解析目标路由。
// 状态不变式：所有异步读写均通过 _captureMailboxOwner() 校验账号修订号与实时通道归属，防止切号期间跨账户状态串扰。
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart';

import '../../../core/utils/group_post_link.dart';
import '../../../shared/format/relative_time.dart';
import '../../../shared/format/user_agent.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/motion/entrance.dart';
import '../../../shared/motion/skeleton.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/glass/liquid_glass_surface.dart';
import '../../../shared/widgets/glass/liquid_glass_tokens.dart';
import '../../../shared/widgets/app_avatar.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/status_views.dart';
import '../../realtime/data/realtime_service.dart';
import '../data/notifications_api.dart';
import '../data/unread_summary.dart';
import '../domain/notification_models.dart';
import 'unread_summary_controller.dart';
import 'unread_summary_sheet.dart';

/// 通知中心页面组件，支持收件箱/回收站管理与实时事件同步。
class NotificationsScreen extends ConsumerStatefulWidget {
  const NotificationsScreen({super.key});

  @override
  ConsumerState<NotificationsScreen> createState() =>
      _NotificationsScreenState();
}

/// `NotificationsScreen` 的状态管理类，维护通知分页、实时连接状态、折叠动画与路由跳转竞态保护。
class _NotificationsScreenState extends ConsumerState<NotificationsScreen> {
  // 通知分页数据与加载状态
  List<V2Notification> _items = [];
  bool _loading = true;
  bool _refreshing = false;
  bool _loadingMore = false;
  bool _hasNext = false;
  int _page = 1;
  Object? _error;

  // 服务端筛选（未读、回收站、类型）与客户端本地标签筛选态
  bool _unreadOnly = false;
  bool _showDeleted = false;
  bool _markingListed = false;
  String? _type;
  String _clientCategory = 'all';

  // 正在执行折叠退场动画的通知 ID 集合与展开安全设备 UA 的通知 ID 集合
  final _collapsing = <int>{};
  final Set<int> _expandedIds = <int>{};
  int? _unreadCount;

  // 请求代次与点击跳转版本号，用于淘汰并发或过期异步回调
  int _loadGen = 0;
  int _openRevision = 0;

  // 实时推送服务及订阅句柄
  late RealtimeService _realtime;
  StreamSubscription<RemoteEvents>? _statusSub;
  StreamSubscription<int>? _recoverySub;
  late final void Function() _stopSessionListener;
  RemoteEvents _remoteEvents = RemoteEvents.unknown;

  @override
  void initState() {
    super.initState();
    _attachRealtime(ref.read(realtimeServiceProvider));
    final store = ref.read(tokenStoreProvider);
    var sessionRevision = store.revision;
    // 监听会话切换：revision 变化时立即清空旧账号信箱，待会话切换稳定且已登录后再通过微任务重拉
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
    // 实时服务实例替换时（如重建连接），解绑旧订阅、清空信箱并重新挂载拉取
    ref.listenManual(realtimeServiceProvider, (_, next) {
      _detachRealtime();
      _resetMailbox();
      _attachRealtime(next);
      unawaited(_load());
    });
    _load();
  }

  /// 清空当前信箱数据并递增 `_loadGen`，立即作废所有在途加载请求。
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

  /// 绑定实时服务事件、连接状态流与断线重连恢复流，并触发连接。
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
    // 实时通道重连恢复后主动拉取一次，补齐断网期间遗漏的通知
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

  /// 解绑当前实时服务的事件监听与状态流订阅。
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

  /// 收到通知相关的实时推送事件后触发不闪烁的软刷新。
  void _onRealtimeEvent(Map<String, dynamic> event) {
    if (!isNotificationRealtimeEvent(event['type'])) {
      return;
    }
    if (!mounted) return;
    unawaited(_load(soft: true));
  }

  /// 捕获当前信箱的所有权快照，返回用于异步恢复后校验组件挂载、实时实例及会话修订号一致性的闭包。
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

  /// 拉取第一页通知并视配置同步未读数；`soft` 为 `true` 时保留现有列表仅显示顶部进度条。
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
      // 未启用全局未读汇总功能时，由本页独立拉取通知未读数并回写 Provider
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
        // 软刷新失败不覆盖已有内容，仅以 SnackBar 反馈；硬加载失败才切入错误视图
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

  /// 触底追加下一页通知，通过 `notificationId` 去重防止新推送挤入导致跨页重复。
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

  /// 通知写操作统一执行器：负责会话所有权校验、未读汇总刷新、可选行折叠动画与失败兜底重拉。
  Future<void> _mutate(
    Future<void> Function(NotificationsApi) change, {
    bool refreshOnFailure = false,
    int? collapse,
  }) async {
    final sameOwner = _captureMailboxOwner();
    if (!sameOwner()) return;
    try {
      await change(ref.read(notificationsApiProvider));
      if (!sameOwner()) return;
      if (unreadSummaryEnabled) {
        unawaited(ref.read(unreadSummaryProvider.notifier).refresh());
      }
      // 需要退场移除的条目先播放 AnimatedSize 折叠动画，等待动画完成后再软刷新列表
      if (collapse != null) {
        setState(() => _collapsing.add(collapse));
        final duration = AppMotion.resolve(context, AppMotion.base);
        if (duration != Duration.zero) await Future<void>.delayed(duration);
      }
      if (sameOwner()) await _load(soft: true);
    } catch (error) {
      if (!sameOwner()) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(ErrorView.describe(context, error))),
      );
      if (refreshOnFailure || error is FormatException) await _load(soft: true);
    } finally {
      if (sameOwner() && collapse != null) setState(() => _collapsing.remove(collapse));
    }
  }

  /// 将全部通知标记为已读。
  Future<void> _markAllRead() => _mutate((api) => api.markAllRead());

  /// 当前是否允许执行“标记当前列表已读”：需处于收件箱、非加载中且存在有效未读通知。
  bool get _canMarkListed =>
      !_showDeleted &&
      !_loading &&
      !_refreshing &&
      !_markingListed &&
      _items.any(
        (item) => !item.readFlag && !item.isDeleted && item.notificationId > 0,
      );

  /// 将当前已加载的未读通知批量标为已读，按每批 1000 条分片请求以避免超出接口上限。
  Future<void> _markListedRead() async {
    if (!_canMarkListed) return;
    // 过滤出合法 JS 安全整数范围内的未读通知 ID 并去重
    final ids = _items
        .where((item) => !item.readFlag && !item.isDeleted)
        .map((item) => item.notificationId)
        .where((id) => id > 0 && id <= 9007199254740991)
        .toSet()
        .toList();
    final sameOwner = _captureMailboxOwner();
    if (ids.isEmpty || !sameOwner()) return;
    setState(() => _markingListed = true);
    try {
      await _mutate((api) async {
        for (var start = 0; start < ids.length && sameOwner(); start += 1000) {
          final end = start + 1000 < ids.length ? start + 1000 : ids.length;
          await api.markRead(ids.sublist(start, end));
        }
      }, refreshOnFailure: true);
    } finally {
      if (mounted) setState(() => _markingListed = false);
    }
  }

  /// 切换单条通知已读状态；在“仅看未读”视图下设为已读时启用折叠退场动画。
  Future<void> _setRead(V2Notification item, bool isRead) => _mutate(
    (api) =>
        api.setReadStatus(notificationId: item.notificationId, isRead: isRead),
    collapse: _unreadOnly && isRead ? item.notificationId : null,
  );

  /// 软删除单条通知至回收站并播放行折叠退场动画。
  Future<void> _delete(V2Notification item) =>
      _mutate((api) => api.deleteNotification(item.notificationId), collapse: item.notificationId);

  /// 从回收站恢复单条通知并播放行折叠退场动画。
  Future<void> _restore(V2Notification item) =>
      _mutate((api) => api.restoreNotification(item.notificationId), collapse: item.notificationId);

  /// 将通知的动态 `metadata` 规范化为 `Map<String, dynamic>`，非 Map 时返回空表。
  Map<String, dynamic> _metadataRecord(V2Notification n) {
    final metadata = n.metadata;
    if (metadata is Map) {
      return {
        for (final entry in metadata.entries) '${entry.key}': entry.value,
      };
    }
    return const {};
  }

  /// 从元数据字典宽松提取整型数值（兼容 `int`、`num` 与数字字符串）。
  int? _metadataNumber(Map<String, dynamic> metadata, String key) {
    final value = metadata[key];
    if (value is int) return value;
    if (value is num) return value.toInt();
    if (value is String) return int.tryParse(value);
    return null;
  }

  /// 从元数据字典宽松提取非空字符串（兼容标量数字与布尔值）。
  String? _metadataString(Map<String, dynamic> metadata, String key) {
    final value = metadata[key];
    if (value is String && value.isNotEmpty) return value;
    if (value is num || value is bool) return '$value';
    return null;
  }

  /// 判断通知是否属于小组帖子或小组评论事件。
  bool _isGroupPostNotification(V2Notification n) {
    return n.resourceType == 'group_post' ||
        n.resourceType == 'group_comment' ||
        n.type == 'group_post' ||
        n.type == 'group_comment';
  }

  /// 解析群组通知对应的路由 `slug`：优先读取元数据，缺失时通过 `myGroups` 按 `groupId` 反查。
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

  /// 按通知类型、资源类型及元数据解析应用内详情路由；若关联实体不明确或不可跳转则返回 `null`。
  Future<String?> _detailRouteFor(V2Notification n) async {
    final metadata = _metadataRecord(n);
    // 1. 群组邀请通知：核对 metadata.invite_id 与 resourceId，两者冲突时退回全量邀请列表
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
    // 2. 登录安全提醒直达活跃设备管理页
    if (n.type == 'login_alert') return '/account/active';
    // 3. 小组帖子或评论通知：统一交给小组链接构造器解析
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

    // 4. 普通帖子/评论通知：按优先级回退提取 postId，并校验 commentId 一致性以拼接定位参数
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

    // 5. 用户主页通知
    if (n.resourceType == 'user' && n.resourceId != null) {
      return '/users/${n.resourceId}';
    }
    final targetUserId = _metadataNumber(metadata, 'target_user_id');
    if (targetUserId != null && targetUserId > 0) {
      return '/users/$targetUserId';
    }

    // 6. 群组主页通知（可能触发异步反查 slug）
    if (n.resourceType == 'group') {
      final groupSlug = await _groupSlugFor(n, metadata);
      if (groupSlug == null || groupSlug.isEmpty) return null;
      return '/groups/$groupSlug';
    }
    return null;
  }

  /// 处理通知点击：通过 `_openRevision` 与栈顶路由校验防连点错跳，跳转同时异步标记已读。
  Future<void> _onTap(V2Notification n) async {
    if (n.isDeleted) return;
    final sameOwner = _captureMailboxOwner();
    if (!sameOwner()) return;
    final revision = ++_openRevision;
    bool current() =>
        sameOwner() &&
        revision == _openRevision &&
        ModalRoute.of(context)?.isCurrent == true;

    // 私信通知需先拉取会话详情确认会话可用并提取对方显示名，再推入聊天页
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

  /// 切换右上角服务端类型筛选（`null` 表示全部类型），重置本地分类并重拉首页。
  void _setType(String? type) {
    setState(() {
      _type = type;
      _clientCategory = 'all';
      _items = [];
      _loading = true;
      _page = 1;
      _hasNext = false;
    });
    _load();
  }

  /// 切换顶部胶囊标签页：`unread` 走服务端未读筛选并重拉；`all`/`mentions`/`system` 在条件不变时仅做本地过滤。
  void _selectCategoryTab(String tab) {
    if (tab == 'unread') {
      if (_unreadOnly && _type == null && _clientCategory == 'all') return;
      setState(() {
        _clientCategory = 'all';
        _unreadOnly = true;
        _type = null;
        _items = [];
        _loading = true;
        _page = 1;
        _hasNext = false;
      });
      _load();
      return;
    }

    // 若此前处于服务端“仅未读”或特定类型筛选状态，切回常规分类时需清除服务端过滤并重拉全量列表
    final needsReload = _unreadOnly || _type != null;
    setState(() {
      _clientCategory = tab;
      if (needsReload) {
        _unreadOnly = false;
        _type = null;
        _items = [];
        _loading = true;
        _page = 1;
        _hasNext = false;
      }
    });
    if (needsReload) {
      _load();
    }
  }

  /// 按当前客户端分类（`mentions` / `system` / `all`）对已拉取通知集合做前端过滤。
  List<V2Notification> get _visibleItems {
    if (_clientCategory == 'mentions') {
      return _items
          .where(
            (n) => const {
              'mention',
              'comment',
              'reply',
              'group_comment',
            }.contains(n.type),
          )
          .toList();
    }
    if (_clientCategory == 'system') {
      return _items
          .where(
            (n) => const {'system', 'login_alert', 'security'}.contains(n.type),
          )
          .toList();
    }
    return _items;
  }

  /// 根据通知类型返回对应的圆形徽章图标与主题语义色。
  ({IconData icon, Color color}) _typeBadgeStyle(
    BuildContext context,
    V2Notification n,
  ) {
    final theme = Theme.of(context);
    final social = SocialColors.of(context);
    switch (n.type) {
      case 'like':
        return (icon: Icons.favorite, color: social.like);
      case 'comment':
      case 'reply':
      case 'group_comment':
        return (
          icon: Icons.chat_bubble_rounded,
          color: theme.colorScheme.primary,
        );
      case 'retweet':
      case 'repost':
        return (icon: Icons.repeat_rounded, color: social.repost);
      case 'follow':
        return (icon: Icons.person_add_rounded, color: const Color(0xFF7856FF));
      case 'mention':
        return (
          icon: Icons.alternate_email_rounded,
          color: theme.colorScheme.primary,
        );
      case 'login_alert':
      case 'security':
        return (icon: Icons.shield_outlined, color: theme.colorScheme.primary);
      default:
        if (n.type.startsWith('group')) {
          return (icon: Icons.groups_rounded, color: theme.colorScheme.primary);
        }
        return (
          icon: Icons.notifications_outlined,
          color: theme.colorScheme.onSurfaceVariant,
        );
    }
  }

  /// 顶部实时连接状态提示条的实测高度，用于动态校正列表顶部内边距。
  double _remoteStatusHeight = 40;

  /// 构建顶栏底部的四项胶囊分类切换条（全部 / 未读 / 提及 / 系统）。
  Widget _buildUnderlineTabs(BuildContext context, AppLocalizations l10n) {
    final theme = Theme.of(context);
    final radius = BorderRadius.circular(AppRadius.pill);
    final activeTab = _unreadOnly ? 'unread' : _clientCategory;
    final tabs = <({String id, String label, Key? textKey})>[
      (id: 'all', label: l10n.t('notification.tab.all'), textKey: null),
      (
        id: 'unread',
        label: l10n.t('notification.tab.unread'),
        textKey: const Key('notifications-filter-unread'),
      ),
      (
        id: 'mentions',
        label: l10n.t('notification.tab.mentions'),
        textKey: null,
      ),
      (id: 'system', label: l10n.t('notification.tab.system'), textKey: null),
    ];

    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 8, 16, 6),
      child: Container(
        padding: const EdgeInsets.all(4),
        decoration: BoxDecoration(
          color: Colors.black.withValues(
            alpha: theme.brightness == Brightness.dark ? 0.22 : 0.06,
          ),
          borderRadius: radius,
        ),
        child: Row(
          children: tabs.map((tab) {
            final selected = activeTab == tab.id && _type == null;
            final label = SizedBox(
              height: 36,
              child: Center(
                child: Text(
                  tab.label,
                  key: tab.textKey,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: theme.textTheme.labelLarge?.copyWith(
                    fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
                    color: selected
                        ? theme.colorScheme.onSurface
                        : theme.colorScheme.onSurfaceVariant,
                  ),
                ),
              ),
            );
            return Expanded(
              child: InkWell(
                borderRadius: radius,
                onTap: () => _selectCategoryTab(tab.id),
                child: selected
                    ? LiquidGlassSurface(
                        preset: LiquidGlassPreset.pillIndicator,
                        borderRadius: radius,
                        blurEnabled: false,
                        child: label,
                      )
                    : label,
              ),
            );
          }).toList(),
        ),
      ),
    );
  }

  /// 将 ISO-8601 时间格式化为精确本地时间，供时间标签的 Tooltip 展示。
  String _formatDate(String iso) {
    final dt = DateTime.tryParse(iso);
    if (dt == null) return iso;
    return DateFormat.yMd().add_Hm().format(dt.toLocal());
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final social = SocialColors.of(context);
    final locale = Localizations.localeOf(context);
    final visible = _visibleItems;
    // 未读数来源按特性开关在全局未读汇总与本页接口结果间切换
    final unread = unreadSummaryEnabled
        ? ref.watch(summaryNotificationCount)
        : _unreadCount;
    // 计算透明玻璃顶栏（状态栏 + 工具栏 + 分段栏）以及条件显示的实时状态条总占位高度
    const tabsHeight = 58.0;
    final topInset =
        kToolbarHeight + tabsHeight + MediaQuery.paddingOf(context).top;
    final showRemoteStatus =
        _remoteEvents == RemoteEvents.unavailable ||
        _remoteEvents == RemoteEvents.connecting;
    final listInset = topInset + (showRemoteStatus ? _remoteStatusHeight : 0);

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
            // 存在未读通知时在标题右侧显示未读计数胶囊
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
        actions: [
          // 未读汇总底部抽屉入口（按开关且登录可见）
          if (unreadSummaryEnabled &&
              ref.watch(authSessionProvider).isAuthenticated)
            IconButton(
              tooltip: l10n.t('unread.summary'),
              icon: const Icon(Icons.inbox_outlined),
              onPressed: () => showModalBottomSheet<void>(
                context: context,
                isScrollControlled: true,
                builder: (_) => const UnreadSummarySheet(),
              ),
            ),
          // 服务端通知类型精准筛选菜单
          PopupMenuButton<String>(
            tooltip: l10n.t('notification.filter'),
            icon: const Icon(Icons.filter_list),
            onSelected: (value) {
              if (value == 'all') {
                _setType(null);
              } else {
                _setType(value);
              }
            },
            itemBuilder: (_) => [
              PopupMenuItem(
                value: 'all',
                child: Text(l10n.t('notification.filter.all_types')),
              ),
              PopupMenuItem(
                value: 'follow',
                child: Text(l10n.t('notification.filter.follows')),
              ),
              PopupMenuItem(
                value: 'like',
                child: Text(l10n.t('notification.filter.likes')),
              ),
              PopupMenuItem(
                value: 'comment',
                child: Text(l10n.t('notification.filter.comments')),
              ),
              PopupMenuItem(
                value: 'mention',
                child: Text(l10n.t('notification.filter.mentions')),
              ),
              PopupMenuItem(
                value: 'group',
                child: Text(l10n.t('notification.filter.groups')),
              ),
              PopupMenuItem(
                value: 'system',
                child: Text(l10n.t('notification.filter.system')),
              ),
            ],
          ),
          // 收件箱与回收站视图切换按钮
          IconButton(
            key: const Key('notifications-toggle-trash'),
            onPressed: () {
              setState(() {
                _showDeleted = !_showDeleted;
                _items = [];
              });
              unawaited(_load());
            },
            icon: Icon(
              _showDeleted ? Icons.inbox_outlined : Icons.delete_outline,
            ),
            tooltip: l10n.t(
              _showDeleted ? 'notification.inbox' : 'notification.trash',
            ),
          ),
          // 仅收件箱视图展示“已读当前列表”与“全部已读”快捷操作
          if (!_showDeleted)
            IconButton(
              key: const Key('notifications-mark-listed-read'),
              onPressed: _canMarkListed ? _markListedRead : null,
              icon: const Icon(Icons.playlist_add_check),
              tooltip: l10n.t('notification.mark_listed_read'),
            ),
          if (!_showDeleted)
            IconButton(
              key: const Key('notifications-mark-all-read'),
              onPressed: _markAllRead,
              icon: const Icon(Icons.done_all),
              tooltip: l10n.t('notification.mark_all_read'),
            ),
        ],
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
              // 主体通知列表层：骨架屏 / 错误重试 / 空态 / 支持下拉软刷新与触底翻页的通知列表
              SkeletonCrossFade(loading: _loading, child: _loading
                  ? ListView.separated(
                      padding: EdgeInsets.fromLTRB(16, listInset + 8, 16, 108),
                      itemCount: 6,
                      separatorBuilder: (_, _) => const SizedBox(height: 10),
                      itemBuilder: (_, _) => const SurfaceCard(
                        padding: EdgeInsets.symmetric(horizontal: 14, vertical: 8),
                        child: ListTileSkeleton(),
                      ),
                    )
                  : _error != null
                  ? ErrorView(error: _error!, onRetry: _load)
                  : visible.isEmpty
                  ? EmptyView(
                      message: l10n.t(
                        _showDeleted
                            ? 'notification.trash_empty'
                            : 'notification.empty',
                      ),
                    )
                  : RefreshIndicator(
                      onRefresh: () => _load(soft: true),
                      edgeOffset: listInset,
                      child: NotificationListener<ScrollNotification>(
                        onNotification: (n) {
                          // 距列表底部 200px 以内时预加载下一页通知
                          if (n.metrics.pixels >=
                              n.metrics.maxScrollExtent - 200) {
                            unawaited(_loadMore());
                          }
                          return false;
                        },
                        child: ListView.builder(
                          padding: EdgeInsets.fromLTRB(
                            16,
                            listInset + 6,
                            16,
                            108,
                          ),
                          itemCount: visible.length + (_hasNext ? 1 : 0),
                          itemBuilder: (_, i) {
                            if (i >= visible.length) {
                              return const Padding(
                                padding: EdgeInsets.all(24),
                                child: Center(
                                  child: CircularProgressIndicator(),
                                ),
                              );
                            }
                            final n = visible[i];
                            final badge = _typeBadgeStyle(context, n);
                            // 安全通知中的原始 User-Agent 会被拆分出来以便单独折叠展示
                            final formatted = formatSecurityMessage(n.message);
                            final isExpanded = _expandedIds.contains(
                              n.notificationId,
                            );
                            // 通知卡片主体：未读项叠加主色浅底与蓝点标识，已删项禁用点击跳转
                            final rowContent = AnimatedContainer(
                              duration: AppMotion.resolve(
                                context,
                                AppMotion.base,
                              ),
                              decoration: BoxDecoration(
                                color: n.readFlag
                                    ? social.surfaceCard
                                    : Color.alphaBlend(
                                        theme.colorScheme.primary.withValues(
                                          alpha: 0.045,
                                        ),
                                        social.surfaceCard,
                                      ),
                                borderRadius: BorderRadius.circular(
                                  AppRadius.card,
                                ),
                              ),
                              child: InkWell(
                                borderRadius: BorderRadius.circular(
                                  AppRadius.card,
                                ),
                                onTap: n.isDeleted ? null : () => _onTap(n),
                                child: Padding(
                                  padding: const EdgeInsets.fromLTRB(
                                    14,
                                    14,
                                    8,
                                    14,
                                  ),
                                  child: Row(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.start,
                                    children: [
                                      Container(
                                        width: 32,
                                        height: 32,
                                        alignment: Alignment.center,
                                        decoration: BoxDecoration(
                                          color: badge.color.withValues(
                                            alpha: 0.12,
                                          ),
                                          shape: BoxShape.circle,
                                        ),
                                        child: Icon(
                                          badge.icon,
                                          size: 16,
                                          color: badge.color,
                                        ),
                                      ),
                                      if (n.actor != null) ...[
                                        const SizedBox(width: 10),
                                        AppAvatar(
                                          url: n.actor!.avatarUrl,
                                          name: n.actor!.displayName,
                                          seed: n.actor!.userId,
                                          size: 36,
                                        ),
                                      ],
                                      const SizedBox(width: 12),
                                      Expanded(
                                        child: Column(
                                          crossAxisAlignment:
                                              CrossAxisAlignment.start,
                                          children: [
                                            Row(
                                              children: [
                                                if (!n.readFlag) ...[
                                                  Container(
                                                    width: 6,
                                                    height: 6,
                                                    decoration: BoxDecoration(
                                                      color: theme
                                                          .colorScheme
                                                          .primary,
                                                      shape: BoxShape.circle,
                                                    ),
                                                  ),
                                                  const SizedBox(width: 6),
                                                ],
                                                Expanded(
                                                  child: Text(
                                                    n.title.isEmpty
                                                        ? n.type
                                                        : n.title,
                                                    maxLines: 1,
                                                    overflow:
                                                        TextOverflow.ellipsis,
                                                    style: theme
                                                        .textTheme
                                                        .titleSmall
                                                        ?.copyWith(
                                                          fontWeight: n.readFlag
                                                              ? FontWeight.w500
                                                              : FontWeight.w600,
                                                        ),
                                                  ),
                                                ),
                                                const SizedBox(width: 8),
                                                Tooltip(
                                                  message: _formatDate(
                                                    n.createdAt,
                                                  ),
                                                  child: Text(
                                                    n.isDeleted
                                                        ? l10n.t(
                                                            'notification.deleted',
                                                          )
                                                        : formatRelativeTime(
                                                            n.createdAt,
                                                            locale: locale,
                                                          ),
                                                    style: theme
                                                        .textTheme
                                                        .labelSmall
                                                        ?.copyWith(
                                                          color: theme
                                                              .colorScheme
                                                              .onSurfaceVariant,
                                                        ),
                                                  ),
                                                ),
                                              ],
                                            ),
                                            const SizedBox(height: 4),
                                            Text(
                                              formatted.text,
                                              maxLines: 3,
                                              overflow: TextOverflow.ellipsis,
                                              style: theme.textTheme.bodyMedium
                                                  ?.copyWith(
                                                    color: theme
                                                        .colorScheme
                                                        .onSurfaceVariant,
                                                    height: 1.4,
                                                  ),
                                            ),
                                            // 安全通知存在设备 UA 时提供可展开的等宽原始信息块
                                            if (formatted.rawUserAgent !=
                                                null) ...[
                                              const SizedBox(height: 6),
                                              InkWell(
                                                borderRadius:
                                                    BorderRadius.circular(8),
                                                onTap: () {
                                                  setState(() {
                                                    if (isExpanded) {
                                                      _expandedIds.remove(
                                                        n.notificationId,
                                                      );
                                                    } else {
                                                      _expandedIds.add(
                                                        n.notificationId,
                                                      );
                                                    }
                                                  });
                                                },
                                                child: Padding(
                                                  padding:
                                                      const EdgeInsets.symmetric(
                                                        vertical: 2,
                                                      ),
                                                  child: Row(
                                                    mainAxisSize:
                                                        MainAxisSize.min,
                                                    children: [
                                                      Icon(
                                                        isExpanded
                                                            ? Icons
                                                                  .expand_less_rounded
                                                            : Icons
                                                                  .devices_outlined,
                                                        size: 14,
                                                        color: theme
                                                            .colorScheme
                                                            .primary,
                                                      ),
                                                      const SizedBox(width: 4),
                                                      Text(
                                                        l10n.t(
                                                          'notification.device_details',
                                                        ),
                                                        style: theme
                                                            .textTheme
                                                            .labelSmall
                                                            ?.copyWith(
                                                              color: theme
                                                                  .colorScheme
                                                                  .primary,
                                                              fontWeight:
                                                                  FontWeight
                                                                      .w600,
                                                            ),
                                                      ),
                                                    ],
                                                  ),
                                                ),
                                              ),
                                              if (isExpanded) ...[
                                                const SizedBox(height: 6),
                                                Container(
                                                  width: double.infinity,
                                                  padding: const EdgeInsets.all(
                                                    10,
                                                  ),
                                                  decoration: BoxDecoration(
                                                    color: social.surfaceSubtle,
                                                    borderRadius:
                                                        BorderRadius.circular(
                                                          12,
                                                        ),
                                                  ),
                                                  child: SelectableText(
                                                    formatted.rawUserAgent!,
                                                    style: theme
                                                        .textTheme
                                                        .bodySmall
                                                        ?.copyWith(
                                                          fontFamily:
                                                              'monospace',
                                                          fontSize: 11,
                                                          color: theme
                                                              .colorScheme
                                                              .onSurfaceVariant,
                                                        ),
                                                  ),
                                                ),
                                              ],
                                            ],
                                          ],
                                        ),
                                      ),
                                      // 单条通知更多操作菜单（按已读/回收站状态动态拼装）
                                      PopupMenuButton<String>(
                                        key: ValueKey(
                                          'notification-actions-${n.notificationId}',
                                        ),
                                        onSelected: (value) {
                                          if (value == 'read') {
                                            _setRead(n, true);
                                          }
                                          if (value == 'unread') {
                                            _setRead(n, false);
                                          }
                                          if (value == 'delete') {
                                            _delete(n);
                                          }
                                          if (value == 'restore') {
                                            _restore(n);
                                          }
                                        },
                                        itemBuilder: (_) => [
                                          if (!n.readFlag && !n.isDeleted)
                                            PopupMenuItem(
                                              value: 'read',
                                              child: Text(
                                                l10n.t('common.mark_read'),
                                              ),
                                            ),
                                          if (n.readFlag && !n.isDeleted)
                                            PopupMenuItem(
                                              value: 'unread',
                                              child: Text(
                                                l10n.t('common.mark_unread'),
                                              ),
                                            ),
                                          if (!n.isDeleted)
                                            PopupMenuItem(
                                              value: 'delete',
                                              child: Text(
                                                l10n.t('common.delete'),
                                              ),
                                            ),
                                          if (n.isDeleted)
                                            PopupMenuItem(
                                              value: 'restore',
                                              child: Text(
                                                l10n.t('common.restore'),
                                              ),
                                            ),
                                        ],
                                      ),
                                    ],
                                  ),
                                ),
                              ),
                            );

                            // 左右滑动快捷手势：右滑切换已读/恢复，左滑删除；confirmDismiss 恒返回 false，交由接口与折叠动画驱动真实移除
                            final swipeable = Dismissible(
                              key: ValueKey(
                                'notification-swipe-${n.notificationId}',
                              ),
                              direction: n.isDeleted
                                  ? DismissDirection.startToEnd
                                  : DismissDirection.horizontal,
                              dismissThresholds: const {
                                DismissDirection.startToEnd: 0.35,
                                DismissDirection.endToStart: 0.35,
                              },
                              background: Container(
                                alignment: Alignment.centerLeft,
                                padding: const EdgeInsets.only(left: 20),
                                color: theme.colorScheme.primary.withValues(
                                  alpha: 0.14,
                                ),
                                child: Icon(
                                  n.isDeleted
                                      ? Icons.restore_from_trash
                                      : (n.readFlag
                                            ? Icons.mark_email_unread
                                            : Icons.mark_email_read),
                                  color: theme.colorScheme.primary,
                                ),
                              ),
                              secondaryBackground: n.isDeleted
                                  ? null
                                  : Container(
                                      alignment: Alignment.centerRight,
                                      padding: const EdgeInsets.only(right: 20),
                                      color: theme.colorScheme.error.withValues(
                                        alpha: 0.14,
                                      ),
                                      child: Icon(
                                        Icons.delete_outline,
                                        color: theme.colorScheme.error,
                                      ),
                                    ),
                              confirmDismiss: (direction) async {
                                if (n.isDeleted) {
                                  unawaited(_restore(n));
                                } else if (direction ==
                                    DismissDirection.startToEnd) {
                                  unawaited(_setRead(n, !n.readFlag));
                                } else {
                                  unawaited(_delete(n));
                                }
                                return false;
                              },
                              child: rowContent,
                            );

                            // 结合 AnimatedSize 与 StaggeredEntrance 实现入场错峰与删除/已读平滑折叠退场
                            return AnimatedSize(key: ValueKey(n.notificationId),
                              alignment: Alignment.topCenter,
                              duration: AppMotion.resolve(context, AppMotion.base),
                              child: _collapsing.contains(n.notificationId) ? const SizedBox.shrink() : StaggeredEntrance(
                              index: i,
                              child: Padding(
                                padding: const EdgeInsets.only(bottom: 10),
                                child: ClipRRect(
                                  borderRadius: BorderRadius.circular(
                                    AppRadius.card,
                                  ),
                                  child: swipeable,
                                ),
                              ),
                            ));
                          },
                        ),
                      ),
                    )),
              // 实时通道连接中或不可用时的顶栏下方状态横幅，实测高度后回写 _remoteStatusHeight 调整列表偏移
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
              // 软刷新期间叠加于列表顶缘的细线进度条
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
