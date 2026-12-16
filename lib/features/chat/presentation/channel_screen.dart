// 群组频道聊天页面：负责频道消息流展示、页码历史加载、实时 WebSocket 事件合并、
// 输入状态广播、防抖已读游标上报、频道内消息搜索、多附件上传发送、回复引用跳转、
// 表情回应、置顶/编辑/删除、群成员子视图，以及音视频通话发起、B22 线程与 B23 AI 摘要入口。
// 消息列表采用 `reverse: true` 倒序排列（索引 0 为最新消息），并通过 `ChatRealtimeBinding.capture()`
// 与 `_readRevision` 双重作用域守卫隔离频道切换、会话重置和并发请求带来的过期回写。

import 'dart:async';
import 'dart:math' as math;

import 'package:dio/dio.dart';
import 'package:file_picker/file_picker.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart';

import '../../../shared/motion/entrance.dart';
import '../../../shared/motion/skeleton.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/app_avatar.dart';
import '../../../shared/widgets/media_lightbox.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/glass/liquid_glass_surface.dart';
import '../../../shared/widgets/glass/liquid_glass_tokens.dart';
import '../../../shared/widgets/safe_back_button.dart';
import '../../../shared/widgets/status_views.dart';
import '../../ai/presentation/b23_ai_reading_sheets.dart';
import '../../calls/data/call_signaling.dart';
import '../../calls/presentation/call_widgets.dart';
import '../../links/presentation/content_link_preview.dart';
import '../../media/presentation/private_attachment_button.dart';
import '../../posts/domain/post_models.dart';
import '../../realtime/data/realtime_service.dart'
    show realtimeUserIdFromAccessToken;
import '../data/chat_attachment_upload.dart';
import '../domain/chat_models.dart';
import 'b22_call_history_sheet.dart';
import 'b22_chat_global_search_sheet.dart';
import 'b22_chat_thread_sheet.dart';
import 'chat_realtime_binding.dart';
import 'chat_message_extras.dart';
import 'chat_message_search.dart';
import 'chat_typing.dart';

/// 群组频道聊天页面组件，支持独立路由展示与分栏嵌入式（`embedded`）展示。
class ChannelScreen extends ConsumerStatefulWidget {
  const ChannelScreen({
    super.key,
    required this.groupId,
    required this.channelId,
    this.channelName,
    this.embedded = false,
  });

  /// 所属群组 ID，用于拉取成员列表与校验频道管理权限。
  final int groupId;

  /// 当前展示的频道 ID。
  final int channelId;

  /// 可选的频道名称；为空时顶栏回退展示 `#channelId`。
  final String? channelName;

  /// 是否嵌入在宽屏分栏容器中；为 true 时隐藏默认返回按钮。
  final bool embedded;

  @override
  ConsumerState<ChannelScreen> createState() => _ChannelScreenState();
}

/// `ChannelScreen` 的状态管理类，协调实时推送、历史分页、已读上报、附件上传与搜索视图。
class _ChannelScreenState extends ConsumerState<ChannelScreen> {
  /// 单条频道消息允许附带的最大附件数量上限。
  static const _maxAttachments = 32;

  /// 底部消息输入框控制器与实测高度（用于给倒序列表底部预留防遮挡内边距）。
  final _composer = TextEditingController();
  double _composerHeight = 84;

  /// 频道内搜索面板开关、成员列表子视图 Future、当前生效的搜索过滤条件与搜索态删除墓碑集。
  bool _searchOpen = false;
  Future<List<V2ChatMember>>? _members;
  var _filters = const ChatMessageFilters();
  final _deletedSearchResults = <int>{};

  /// 消息气泡位置键（供引用定位跳转）、待播入场动画的消息 ID 集以及消息列表滚动控制器。
  final _bubbleKeys = <int, GlobalKey>{};
  final _animateIds = <int>{};
  final _scroll = ScrollController();

  /// 实时 WebSocket 频道绑定器、输入状态管理器与应用前后台生命周期监听器。
  late final ChatRealtimeBinding _binding;
  late final ChatTyping _typing;
  late final AppLifecycleListener _lifecycle;

  /// 列表拉取修订号（隔离过期并发响应）、已读上报防抖定时器、待确认最大消息 ID 及上报互斥标志。
  int _readRevision = 0;
  Timer? _readTimer;
  int _pendingRead = 0;
  bool _syncingRead = false;

  /// 频道管理权限异步补全状态、当前登录用户 ID 与点对点通话发起序列号。
  bool _loadingMessageActions = false;
  bool? _canManageChannel;
  int? _currentUserId;
  int _callSelection = 0;

  /// 等待回填操作权限的 `viewer_neutral` 推送消息 ID 集，以及进行中的表情回应请求去重集。
  final _pendingMessageActions = <int>{};
  final _pendingReactions = <int>{};

  /// 按最新在前（倒序）排列的频道消息列表；`_liveChannelChanges` 仅在分页拉取在途期间非空，
  /// 用于暂存期间抵达的实时增改事件与删除墓碑（值为 `null`），避免历史响应覆盖实时状态。
  List<V2ChatMessage> _messages = [];
  Map<int, V2ChatMessage?>? _liveChannelChanges;

  /// 待发附件队列、按对象引用（`Map.identity`）缓存的已上传媒体 ID（支持重试免重复上传）、
  /// 在途上传取消令牌与当前待回复的目标消息。
  final List<PlatformFile> _attachments = [];
  final Map<PlatformFile, int> _uploadedAttachments = Map.identity();
  CancelToken? _attachmentUpload;
  V2ChatMessage? _replyTo;

  /// 首页加载、历史翻页、是否有下一页、发送中、选文件中、当前页码与最近错误状态。
  bool _loading = true;
  bool _loadingOlder = false;
  bool _hasNext = false;
  bool _sending = false;
  bool _pickingAttachment = false;
  int _page = 1;
  Object? _error;

  /// 初始化实时频道订阅、输入状态管理器、应用生命周期监听并触发首屏消息加载。
  @override
  void initState() {
    super.initState();
    _binding = ChatRealtimeBinding(
      tokenStore: ref.read(tokenStoreProvider),
      channelId: widget.channelId,
      onEvent: _onRealtime,
      onReset: _reset,
      onReload: () => unawaited(_load()),
    );
    _typing = ChatTyping(
      scope: ChatTypingScope.channel,
      scopeId: () => widget.channelId,
      ownId: () => _currentUserId,
      send: _binding.sendTyping,
      onChange: () {
        if (mounted) setState(() {});
      },
    );
    _binding.bind(ref.read(realtimeServiceProvider));
    _lifecycle = AppLifecycleListener(
      onStateChange: (_) => _typing.setVisible(_visibleChannel),
      onResume: () {
        // 回到前台且仍停留在第 1 页时，补发已读并静默重拉最新历史以弥补后台期间漏收的推送。
        _scheduleRead();
        if (mounted &&
            _page == 1 &&
            ModalRoute.of(context)?.isCurrent == true) {
          unawaited(_load());
        }
      },
    );
    // 底层实时连接实例重建（如切换账号或重连）时自动重新绑定当前频道。
    ref.listenManual(realtimeServiceProvider, (_, next) => _binding.bind(next));
    _scroll.addListener(_onScroll);
    unawaited(_load());
  }

  /// 路由栈或 InheritedWidget 依赖变化时同步更新频道可见性，控制输入状态收发。
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _typing.setVisible(_visibleChannel);
  }

  /// 在分栏复用同一 State 切换频道或群组时，通知实时绑定器切换订阅并重置页面状态。
  @override
  void didUpdateWidget(covariant ChannelScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.channelId != widget.channelId ||
        oldWidget.groupId != widget.groupId) {
      _binding.changeRoute(nextChannelId: widget.channelId);
    }
  }

  /// 重置频道全部运行时状态：取消在途上传与已读计时，递增 `_readRevision` 使旧请求失效，
  /// 清空消息、筛选、草稿、附件及权限缓存并回到初始加载态。
  void _reset() {
    _clearPendingRead();
    _typing.reset(notify: false);
    _attachmentUpload?.cancel();
    _attachmentUpload = null;
    _readRevision++;
    _liveChannelChanges = null;
    _loadingMessageActions = false;
    _canManageChannel = null;
    _currentUserId = null;
    _pendingMessageActions.clear();
    _pendingReactions.clear();
    setState(() {
      _members = null;
      _messages = [];
      _composer.clear();
      _searchOpen = false;
      _filters = const ChatMessageFilters();
      _deletedSearchResults.clear();
      _attachments.clear();
      _uploadedAttachments.clear();
      _bubbleKeys.clear();
      _animateIds.clear();
      _replyTo = null;
      _page = 1;
      _error = null;
      _loading = true;
      _hasNext = _loadingOlder = _sending = _pickingAttachment = false;
    });
    _typing.setVisible(_visibleChannel);
  }

  /// 销毁页面前停止输入态广播、取消在途附件上传与已读计时器并释放所有监听器与控制器。
  @override
  void dispose() {
    _clearPendingRead();
    _typing.stop();
    _typing.reset(notify: false);
    _attachmentUpload?.cancel();
    _lifecycle.dispose();
    _scroll.removeListener(_onScroll);
    _binding.dispose();
    _composer.dispose();
    _scroll.dispose();
    super.dispose();
  }

  /// 监听消息列表滚动，在倒序列表接近顶部（更早历史边界）时触发分页拉取。
  void _onScroll() {
    if (!_scroll.hasClients || _loadingOlder || !_hasNext) return;
    // reverse:true — older messages load near maxScrollExtent.
    if (_scroll.position.pixels >= _scroll.position.maxScrollExtent - 80) {
      _loadOlder();
    }
  }

  /// 处理来自 WebSocket 的频道实时事件，涵盖输入状态、消息删除、表情回应与消息增改。
  void _onRealtime(Map<String, dynamic> event) {
    if (!mounted || _typing.receive(event)) return;
    final type = event['type'];
    final data = _eventData(event);
    if (data == null) return;

    // 删除事件不受搜索筛选阻塞，保证已删消息在任意视图下立即移除。
    if (type == 'chat_message_deleted') {
      _removeDeletedMessage(data);
      return;
    }
    // 搜索筛选激活期间忽略其余实时推送，避免向搜索结果混入不匹配条件的消息。
    if (_filters.active) return;

    if (type != 'chat_message' &&
        type != 'chat_message_created' &&
        type != 'chat_message_updated' &&
        type != 'chat_reaction_updated') {
      return;
    }

    final rawMessage = _messageData(data);
    if (rawMessage == null) return;
    final message = V2ChatMessage.fromJson(rawMessage);
    if (message.channelId != widget.channelId) return;
    if (!mounted) return;
    final existing = _messages
        .where((item) => item.messageId == message.messageId)
        .firstOrNull;
    if (type == 'chat_reaction_updated') {
      if (existing == null) return;
      final selected = existing.reactions
          .where((reaction) => reaction.reactedByMe)
          .map((reaction) => reaction.emoji)
          .toSet();
      // 服务端广播的 `viewer_neutral` 事件不包含个人视角标记，需合并保留本地的 `reactedByMe`。
      final reactions = data['viewer_neutral'] == true
          ? message.reactions
                .map(
                  (reaction) => V2ChatReactionSummary(
                    emoji: reaction.emoji,
                    count: reaction.count,
                    reactedByMe: selected.contains(reaction.emoji),
                  ),
                )
                .toList()
          : message.reactions;
      setState(
        () => _upsertMessage(_copyMessage(existing, reactions: reactions)),
      );
      return;
    }
    if (data['viewer_neutral'] == true) {
      // 多端中性广播缺失当前用户权限与个人回应标记，结合本地缓存推算 `canDelete`/`canPin`。
      final canManage = _canManageChannel;
      final reacted = existing?.reactions
          .where((reaction) => reaction.reactedByMe)
          .map((reaction) => reaction.emoji)
          .toSet();
      setState(
        () => _upsertMessage(
          _copyMessage(
            message,
            reactions: message.reactions
                .map(
                  (reaction) => V2ChatReactionSummary(
                    emoji: reaction.emoji,
                    count: reaction.count,
                    reactedByMe: reacted?.contains(reaction.emoji) ?? false,
                  ),
                )
                .toList(),
            canDelete: canManage == null
                ? existing?.canDelete
                : canManage || _currentUserId == message.author.userId,
            canPin: canManage ?? existing?.canPin,
          ),
        ),
      );
      // 尚未缓存频道管理权限时，将新消息登记至待补全队列并异步拉取权限。
      if (existing == null && canManage == null) {
        _pendingMessageActions.add(message.messageId);
        if (!_loadingMessageActions) unawaited(_resolveMessageActions());
      }
    } else {
      setState(() => _upsertMessage(message));
    }
    if (type == 'chat_message' || type == 'chat_message_created') {
      // 收到他人新消息时推进待确认已读游标，并在绘制完成后平滑滚动至最新消息处。
      if (existing == null &&
          message.author.userId != _currentUserId &&
          message.messageId > _pendingRead) {
        _pendingRead = message.messageId;
        _scheduleRead();
      }
      WidgetsBinding.instance.addPostFrameCallback((_) => _scrollToBottom());
    }
  }

  /// 提取实时事件体，兼容服务端使用 `data` 或 `payload` 作为外层字段的协议差异。
  Map<String, dynamic>? _eventData(Map<String, dynamic> event) {
    final data = _asMap(event['data']);
    if (data != null) return data;
    return _asMap(event['payload']);
  }

  /// 将动态对象安全规范化为 `Map<String, dynamic>`，非 Map 类型返回 null。
  Map<String, dynamic>? _asMap(Object? value) {
    if (value is Map<String, dynamic>) return value;
    if (value is Map) {
      return value.map((key, value) => MapEntry(key.toString(), value));
    }
    return null;
  }

  /// 从事件体中提取消息 JSON 对象，兼容嵌套 `message` 字段与平铺消息结构。
  Map<String, dynamic>? _messageData(Map<String, dynamic> data) {
    final nested = _asMap(data['message']);
    if (nested != null) return nested;
    if (data.containsKey('message_id')) return data;
    return null;
  }

  /// 宽松解析事件中的整型字段，兼容 int、num 与数字字符串。
  int? _eventInt(Object? value) {
    if (value is int) return value;
    if (value is num) return value.toInt();
    if (value is String) return int.tryParse(value);
    return null;
  }

  /// 从当前频道列表中移除已删除消息，同步登记删除墓碑并清理引用及气泡索引。
  void _removeDeletedMessage(Map<String, dynamic> data) {
    final eventChannelId = _eventInt(data['channel_id']);
    if (eventChannelId != null && eventChannelId != widget.channelId) return;
    final messageId = _eventInt(data['message_id']);
    if (messageId == null) return;
    if (!mounted) return;
    setState(() {
      if (_filters.active) _deletedSearchResults.add(messageId);
      // 若有在途历史拉取，写入 null 墓碑以防止旧分页响应把该消息重新带回列表。
      _liveChannelChanges?[messageId] = null;
      _messages.removeWhere((message) => message.messageId == messageId);
      _bubbleKeys.remove(messageId);
      _animateIds.remove(messageId);
      if (_replyTo?.messageId == messageId) {
        _replyTo = null;
      }
    });
  }

  /// 将单条消息写入倒序列表（存在则覆盖，不存在则头插），并维护在途变更缓冲与入场动效集。
  void _upsertMessage(V2ChatMessage message) {
    if (_filters.active) return;
    // 已被同批次删除墓碑标记的消息不再复活。
    if (_liveChannelChanges?.containsKey(message.messageId) == true &&
        _liveChannelChanges?[message.messageId] == null) {
      return;
    }
    _liveChannelChanges?[message.messageId] = message;
    final index = _messages.indexWhere((m) => m.messageId == message.messageId);
    if (index >= 0) {
      _messages[index] = message;
    } else {
      // reverse:true list expects newest-first.
      if (!_loading) _animateIds.add(message.messageId);
      _messages.insert(0, message);
    }
  }

  /// 从本地令牌存储解析当前登录用户 ID，用于判定消息归属与本地操作权限。
  Future<bool> _readMessageOwner(bool Function() current) async {
    try {
      final pair = await ref.read(tokenStoreProvider).read();
      if (!current() || pair == null) return false;
      final id = realtimeUserIdFromAccessToken(pair.accessToken);
      if (_currentUserId != id) setState(() => _currentUserId = id);
      return true;
    } catch (_) {
      return false;
    }
  }

  /// 异步拉取群组频道列表以解析当前用户的 `canManage` 权限，
  /// 并批量回填 `_pendingMessageActions` 中 `viewer_neutral` 推送消息的删除/置顶权限。
  Future<void> _resolveMessageActions() async {
    final current = _binding.capture();
    _loadingMessageActions = true;
    try {
      if (!await _readMessageOwner(current) || !current()) return;
      final channels = await ref
          .read(chatApiProvider)
          .listChannels(widget.groupId);
      if (!mounted || !current()) return;
      final canManage = channels.any(
        (channel) => channel.channelId == widget.channelId && channel.canManage,
      );
      _canManageChannel = canManage;
      setState(() {
        for (var index = 0; index < _messages.length; index++) {
          final message = _messages[index];
          if (_pendingMessageActions.contains(message.messageId)) {
            _messages[index] = _copyMessage(
              message,
              canDelete: canManage || _currentUserId == message.author.userId,
              canPin: canManage,
            );
          }
        }
        _pendingMessageActions.clear();
      });
    } catch (_) {
      // Keep the server-provided permissions until history can be reloaded.
    } finally {
      if (current()) _loadingMessageActions = false;
    }
  }

  /// 加载频道第 1 页消息（支持搜索筛选条件），合并拉取期间抵达的实时变更并在可见时上报已读游标。
  Future<void> _load() async {
    final ownsPage = _binding.capture();
    if (!ownsPage()) return;
    if (_currentUserId == null) unawaited(_readMessageOwner(ownsPage));
    // 递增修订号以作废任何仍在途的历史或首屏请求。
    final revision = ++_readRevision;
    bool current() => ownsPage() && revision == _readRevision;
    final api = ref.read(chatApiProvider);
    final channelId = widget.channelId;
    final filters = _filters;
    final changes = <int, V2ChatMessage?>{};
    _liveChannelChanges = changes;
    setState(() {
      _loading = true;
      _loadingOlder = false;
      _error = null;
    });
    try {
      final page = await api.listMessages(
        channelId: channelId,
        page: 1,
        search: filters.query,
        senderId: filters.senderId,
        startAt: filters.startAt,
        endAt: filters.endAt,
      );
      if (!current()) return;
      // Server returns ASC (oldest→newest within page). Store newest-first.
      setState(() {
        _liveChannelChanges = null;
        _pendingMessageActions.clear();
        _canManageChannel = null;
        _messages = page.items.reversed
            .where(
              (message) => !_deletedSearchResults.contains(message.messageId),
            )
            .toList();
        // 重放拉取在途期间捕获的实时新增、更新与删除墓碑，避免实时状态丢失。
        for (final entry in changes.entries) {
          final message = entry.value;
          if (message == null) {
            _messages.removeWhere((item) => item.messageId == entry.key);
          } else {
            _upsertMessage(message);
          }
        }
        _page = 1;
        _hasNext = page.hasNext;
        _loading = false;
      });
      // 非搜索态且页面处于前台时，直接以当前已展示的最大消息 ID 同步已读游标。
      if (!filters.active && _visibleChannel) {
        final cursor = _displayedCursor();
        if (cursor > 0) {
          if (_pendingRead <= cursor) _pendingRead = 0;
          await _acknowledgeRead(cursor);
        }
      }
    } catch (e) {
      if (!current()) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    } finally {
      if (identical(_liveChannelChanges, changes)) _liveChannelChanges = null;
      if (current()) _scheduleRead();
    }
  }

  /// 当前频道是否真正处于用户前台可视状态（未切至成员/搜索视图、位于顶层路由且 App 在前台）。
  bool get _visibleChannel {
    final lifecycle = WidgetsBinding.instance.lifecycleState;
    return mounted &&
        _members == null &&
        !_searchOpen &&
        ModalRoute.of(context)?.isCurrent == true &&
        (lifecycle == null || lifecycle == AppLifecycleState.resumed);
  }

  /// 取消待触发的已读防抖定时器并清空待上报游标。
  void _clearPendingRead() {
    _readTimer?.cancel();
    _readTimer = null;
    _pendingRead = 0;
  }

  /// 计算当前列表中不超过 `through`（若指定）的最大消息 ID，作为已读上报游标。
  int _displayedCursor({int? through}) => _messages.fold(
    0,
    (latest, message) =>
        (through == null || message.messageId <= through) &&
            message.messageId > latest
        ? message.messageId
        : latest,
  );

  /// 调度 250ms 防抖已读上报，使用 `_syncingRead` 保证串行提交并在完成后续调期间新增的待读游标。
  void _scheduleRead() {
    if (_pendingRead == 0 ||
        _readTimer != null ||
        _syncingRead ||
        _loading ||
        !_visibleChannel) {
      return;
    }
    final current = _binding.capture();
    _readTimer = Timer(const Duration(milliseconds: 250), () async {
      _readTimer = null;
      if (!current() || _loading || !_visibleChannel) return;
      final cursor = _displayedCursor(through: _pendingRead);
      _pendingRead = 0;
      if (cursor == 0) return;
      _syncingRead = true;
      try {
        await _acknowledgeRead(cursor);
      } finally {
        _syncingRead = false;
        _scheduleRead();
      }
    });
  }

  /// 向服务端提交频道已读游标；失败时静默降级，等待后续刷新或新消息重试。
  Future<void> _acknowledgeRead(int cursor) async {
    try {
      await ref
          .read(chatApiProvider)
          .setChannelReadStatus(
            channelId: widget.channelId,
            lastReadMessageId: cursor,
          );
    } catch (_) {
      // Keep displayed messages and retry when history refreshes.
    }
  }

  /// 按递增页码拉取更早的频道历史消息，去重并过滤在途删除墓碑后追加至倒序列表末尾。
  Future<void> _loadOlder() async {
    if (_loading || _loadingOlder || !_hasNext) return;
    final ownsPage = _binding.capture();
    if (!ownsPage()) return;
    final revision = _readRevision;
    final filters = _filters;
    bool current() => ownsPage() && revision == _readRevision;
    final changes = <int, V2ChatMessage?>{};
    _liveChannelChanges = changes;
    setState(() => _loadingOlder = true);
    final nextPage = _page + 1;
    try {
      // Page-based history only — server has no reliable `before` cursor.
      final page = await ref
          .read(chatApiProvider)
          .listMessages(
            channelId: widget.channelId,
            page: nextPage,
            search: filters.query,
            senderId: filters.senderId,
            startAt: filters.startAt,
            endAt: filters.endAt,
          );
      if (!current()) return;
      // 过滤已展示消息、在途实时删除墓碑与搜索态删除记录，避免分页偏移导致重复或复活。
      final existing = _messages.map((m) => m.messageId).toSet();
      final older = page.items.reversed
          .where(
            (m) =>
                !existing.contains(m.messageId) &&
                !(changes.containsKey(m.messageId) &&
                    changes[m.messageId] == null) &&
                !_deletedSearchResults.contains(m.messageId),
          )
          .toList();
      setState(() {
        _messages = [..._messages, ...older];
        _page = nextPage;
        _hasNext = page.hasNext;
        _loadingOlder = false;
      });
    } catch (e) {
      if (!current()) return;
      setState(() => _loadingOlder = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (identical(_liveChannelChanges, changes)) _liveChannelChanges = null;
    }
  }

  /// 打开频道消息搜索面板，暂停已读上报与输入状态广播。
  void _openMessageSearch() {
    _clearPendingRead();
    setState(() => _searchOpen = true);
    _typing.setVisible(false);
  }

  /// 加载群组成员并转换为搜索发送者选项列表（同时复用于通话选人），过滤超出 JS 安全整数范围的 ID。
  Future<List<ChatSearchSender>> _loadSearchSenders() async {
    final current = _binding.capture();
    if (!current()) return [];
    final members = await ref.read(chatApiProvider).listMembers(widget.groupId);
    if (!current()) return [];
    return [
      for (final member in members)
        if (member.userId > 0 && member.userId <= 9007199254740991)
          (
            id: member.userId,
            name: member.displayName.isEmpty
                ? member.username
                : member.displayName,
          ),
    ];
  }

  /// 从频道发起音视频通话：先选择除自己外的群组成员，再打开/获取与对方的私聊会话并交由通话控制器拨号。
  Future<void> _startChannelCall(CallMode mode) async {
    final scope = _binding.capture();
    // 递增选择序号，避免用户连续触发多个成员选择流程时旧弹窗结果串扰。
    final selection = ++_callSelection;
    bool current() =>
        mounted &&
        scope() &&
        selection == _callSelection &&
        ModalRoute.isCurrentOf(context) == true;
    if (!current() || ref.read(callControllerProvider).phase != null) return;
    try {
      final tokens = await ref.read(tokenStoreProvider).read();
      if (!current() || tokens == null) return;
      final self = realtimeUserIdFromAccessToken(tokens.accessToken);
      if (self == null) return;
      final members = (await _loadSearchSenders())
          .where((member) => member.id != self)
          .toList();
      if (!current()) return;
      final member = await showDialog<ChatSearchSender>(
        context: context,
        builder: (context) {
          final l10n = AppLocalizations.of(context);
          return SimpleDialog(
            title: Text(l10n.t('call.select_member')),
            children: [
              if (members.isEmpty)
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 24),
                  child: Text(l10n.t('call.no_members')),
                ),
              for (final member in members)
                SimpleDialogOption(
                  onPressed: () =>
                      Navigator.of(context).pop(scope() ? member : null),
                  child: Text(member.name),
                ),
            ],
          );
        },
      );
      if (!current() || member == null) return;
      // 频道通话通过目标成员的 1v1 私聊会话建立信令通道。
      final conversation = await ref
          .read(chatApiProvider)
          .openConversation(userId: member.id);
      if (!current()) return;
      await ref
          .read(callControllerProvider)
          .start(
            conversationId: conversation.conversationId,
            mode: mode,
            peerId: member.id,
            peerName: member.name,
            current: current,
          );
    } catch (error) {
      if (current()) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(ErrorView.describe(context, error))),
        );
      }
    }
  }

  /// 应用消息搜索过滤条件，清空现有列表并从第 1 页重新拉取匹配消息。
  void _searchMessages(ChatMessageFilters filters) {
    _clearPendingRead();
    setState(() {
      _filters = filters;
      _messages = [];
      _hasNext = false;
    });
    _typing.setVisible(_visibleChannel);
    unawaited(_load());
  }

  /// 关闭搜索面板并清空所有筛选条件，恢复常态频道消息流。
  void _closeMessageSearch() {
    setState(() => _searchOpen = false);
    _searchMessages(const ChatMessageFilters());
  }

  /// 引用跳转定位请求序号，用于取消被新点击取代的翻页查找任务。
  int _quoteRequest = 0;

  /// 点击回复引用条时定位目标消息；若目标尚未加载则自动按页回溯并高亮滚动到位。
  void _revealQuote(int id) {
    final request = ++_quoteRequest;
    final scope = _binding.capture();
    final revision = _readRevision;
    unawaited(revealChatQuote(id: id, scroll: _scroll, keys: _bubbleKeys,
      ids: () => [for (final message in _messages) message.messageId],
      loadOlder: _loadOlder, hasOlder: () => _hasNext && !_loadingOlder,
      current: () => scope() && request == _quoteRequest && revision == _readRevision));
  }

  /// 将倒序消息列表平滑滚动至最新消息（偏移量 0）。
  void _scrollToBottom() {
    if (!_scroll.hasClients) return;
    // reverse:true — offset 0 is the newest messages.
    _scroll.animateTo(
      0,
      duration: const Duration(milliseconds: 200),
      curve: Curves.easeOut,
    );
  }

  /// 发送频道消息：顺序上传所有待发附件，提交文本/回复/媒体 ID 后合并到列表并清空输入草稿。
  Future<void> _send() async {
    final text = _composer.text.trim();
    if ((text.isEmpty && _attachments.isEmpty) ||
        _sending ||
        _pickingAttachment) {
      return;
    }
    final current = _binding.capture();
    if (!current()) return;
    _typing.stop();
    final cancel = CancelToken();
    _attachmentUpload = cancel;
    setState(() => _sending = true);
    try {
      final mediaIds = await _uploadAttachments(current, cancel);
      if (!current() || mediaIds == null) return;
      final message = await ref
          .read(chatApiProvider)
          .sendChannelMessage(
            channelId: widget.channelId,
            content: text,
            replyToMessageId: _replyTo?.messageId,
            mediaIds: mediaIds,
          );
      if (!current()) return;
      setState(() {
        _upsertMessage(message);
        _composer.clear();
        _attachments.clear();
        _uploadedAttachments.clear();
        _replyTo = null;
      });
      WidgetsBinding.instance.addPostFrameCallback((_) => _scrollToBottom());
    } catch (e) {
      if (!current()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (current()) {
        _attachmentUpload = null;
        setState(() => _sending = false);
      }
    }
  }

  /// 调用系统文件选择器选取待发附件，校验数量上限、单文件体积与非空性后追加到待发队列。
  Future<void> _pickAttachment({
    FileType type = FileType.any,
    List<String>? allowedExtensions,
  }) async {
    if (_pickingAttachment || _sending) return;
    final current = _binding.capture();
    if (!current()) return;
    setState(() => _pickingAttachment = true);
    try {
      // Web 端启用流式读取以避免将大文件整体载入浏览器内存。
      final result = await FilePicker.platform.pickFiles(
        type: type,
        allowedExtensions: allowedExtensions,
        allowMultiple: true,
        withData: false,
        withReadStream: kIsWeb,
      );
      if (!current() || result == null) return;
      final l10n = AppLocalizations.of(context);
      final String? selectionError;
      if (_attachments.length + result.files.length > _maxAttachments) {
        selectionError = l10n.t('chat.attachment_count');
      } else if (result.files.any(
        (file) => file.size > chatAttachmentMaxBytes,
      )) {
        selectionError = l10n.t('compose.media_size');
      } else if (result.files.any((file) => file.size <= 0)) {
        selectionError = l10n.t('chat.attachment_empty');
      } else {
        selectionError = null;
      }
      if (selectionError != null) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(selectionError)));
        return;
      }
      setState(() => _attachments.addAll(result.files));
    } catch (e) {
      if (!current()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (current()) setState(() => _pickingAttachment = false);
    }
  }

  /// 在输入框当前光标/选区位置插入快捷文本（如表情、`@`、`#`、贴纸），并更新光标与输入状态。
  void _insertComposerText(String text) {
    final selection = _composer.selection;
    final current = _composer.text;
    final start = selection.isValid ? selection.start : current.length;
    final end = selection.isValid ? selection.end : current.length;
    final updated = current.replaceRange(start, end, text);
    final offset = start + text.length;
    _composer.value = TextEditingValue(
      text: updated,
      selection: TextSelection.collapsed(offset: offset),
    );
    _typing.input(updated.trim().isNotEmpty);
  }

  /// 顺序上传待发送附件并返回媒体 ID 列表；命中 `_uploadedAttachments` 缓存的文件免重复上传。
  Future<List<int>?> _uploadAttachments(
    bool Function() current,
    CancelToken cancel,
  ) async {
    if (_attachments.isEmpty) return const [];
    final api = ref.read(mediaApiProvider);
    final mediaIds = <int>[];
    for (final attachment in List.of(_attachments)) {
      if (!current()) return null;
      final uploadedId = _uploadedAttachments[attachment];
      if (uploadedId != null) {
        mediaIds.add(uploadedId);
        continue;
      }
      final V2MediaAsset asset;
      try {
        asset = await uploadChatAttachment(api, attachment, cancel);
      } catch (_) {
        if (!current()) return null;
        if (attachment.bytes != null || attachment.readStream == null) rethrow;
        // Web 端只读流消费失败后不可重放，自动移除该附件并提示用户重新选择。
        // A browser picker stream can only be consumed once.
        setState(() => _attachments.remove(attachment));
        final hint = AppLocalizations.of(context).t('chat.attachment_reselect');
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('${attachment.name}: $hint')));
        return null;
      }
      if (!current()) return null;
      _uploadedAttachments[attachment] = asset.mediaId;
      mediaIds.add(asset.mediaId);
    }
    return mediaIds;
  }

  /// 切换指定消息的表情回应（默认 `👍`），通过 `_pendingReactions` 防止同消息并发重复提交。
  Future<void> _react(V2ChatMessage message, [String emoji = '👍']) async {
    final current = _binding.capture();
    if (!current()) return;
    final messageId = message.messageId;
    final visible = _messages
        .where((item) => item.messageId == messageId)
        .firstOrNull;
    if (visible == null || !_pendingReactions.add(messageId)) return;
    try {
      final reacted = visible.reactions.any(
        (reaction) => reaction.emoji == emoji && reaction.reactedByMe,
      );
      final api = ref.read(chatApiProvider);
      final updated = reacted
          ? await api.unreactMessage(messageId: messageId, emoji: emoji)
          : await api.reactMessage(messageId: messageId, emoji: emoji);
      if (!current()) return;
      // 校验响应作用域，防止异常接口返回跨频道/跨消息的数据污染当前列表。
      if (updated.channelId != widget.channelId ||
          updated.groupId != widget.groupId ||
          updated.messageId != messageId) {
        throw const FormatException('Unexpected chat reaction scope');
      }
      // 仅覆写最新消息的 `reactions` 字段，保留请求期间可能更新的正文/置顶等状态。
      final latest = _messages
          .where((item) => item.messageId == messageId)
          .firstOrNull;
      if (latest != null) {
        setState(
          () => _upsertMessage(
            _copyMessage(latest, reactions: updated.reactions),
          ),
        );
      }
    } catch (e) {
      if (!current()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (current()) _pendingReactions.remove(messageId);
    }
  }

  /// 基于原消息构造局部更新后的新 `V2ChatMessage` 实例，用于精确替换回应、置顶或权限字段。
  V2ChatMessage _copyMessage(
    V2ChatMessage message, {
    List<V2ChatReactionSummary>? reactions,
    bool? isPinned,
    bool? canDelete,
    bool? canPin,
  }) {
    return V2ChatMessage(
      messageId: message.messageId,
      channelId: message.channelId,
      groupId: message.groupId,
      messageType: message.messageType,
      content: message.content,
      author: message.author,
      replyTo: message.replyTo,
      media: message.media,
      reactions: reactions ?? message.reactions,
      isPinned: isPinned ?? message.isPinned,
      isDeleted: message.isDeleted,
      canDelete: canDelete ?? message.canDelete,
      canPin: canPin ?? message.canPin,
      createdAt: message.createdAt,
      updatedAt: message.updatedAt,
      editedAt: message.editedAt,
      deletedAt: message.deletedAt,
    );
  }

  /// 设置输入框待回复的目标消息。
  void _startReply(V2ChatMessage message) {
    setState(() => _replyTo = message);
  }

  /// 弹出编辑对话框修改自己发送的文本消息，内容确有变化时提交更新并写回列表。
  Future<void> _editMessage(V2ChatMessage message) async {
    final current = _binding.capture();
    if (!current()) return;
    final l10n = AppLocalizations.of(context);
    try {
      final content = await showDialog<String>(
        context: context,
        builder: (context) =>
            _EditMessageDialog(initialContent: message.content),
      );
      final trimmed = content?.trim();
      if (!current() ||
          trimmed == null ||
          trimmed.isEmpty ||
          trimmed == message.content) {
        return;
      }
      final updated = await ref
          .read(chatApiProvider)
          .editMessage(messageId: message.messageId, content: trimmed);
      if (!current()) return;
      if (updated.channelId != widget.channelId ||
          updated.groupId != widget.groupId) {
        throw const FormatException('Unexpected chat message scope');
      }
      if (!_messages.any((item) => item.messageId == message.messageId)) return;
      setState(() => _upsertMessage(updated));
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t('chat.message_updated'))));
    } catch (e) {
      if (!current()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  /// 弹出二次确认框后删除频道消息，成功后复用 `_removeDeletedMessage` 同步本地列表与墓碑集。
  Future<void> _deleteMessage(V2ChatMessage message) async {
    final current = _binding.capture();
    if (!current()) return;
    final l10n = AppLocalizations.of(context);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(l10n.t('chat.delete_message')),
        content: Text(l10n.t('chat.delete_message_body')),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(false),
            child: Text(l10n.t('common.cancel')),
          ),
          FilledButton(
            key: const Key('chat-channel-delete-confirm-button'),
            onPressed: () => Navigator.of(context).pop(true),
            child: Text(l10n.t('common.delete')),
          ),
        ],
      ),
    );
    if (confirmed != true || !current()) return;
    try {
      await ref.read(chatApiProvider).deleteMessage(message.messageId);
      if (!current()) return;
      _removeDeletedMessage({
        'channel_id': widget.channelId,
        'message_id': message.messageId,
      });
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t('chat.message_deleted'))));
    } catch (e) {
      if (!current()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  /// 切换消息置顶状态，校验返回作用域后仅局部更新目标消息的 `isPinned` 标记。
  Future<void> _pin(V2ChatMessage message) async {
    final current = _binding.capture();
    if (!current()) return;
    try {
      final api = ref.read(chatApiProvider);
      final updated = message.isPinned
          ? await api.unpinMessage(message.messageId)
          : await api.pinMessage(message.messageId);
      if (!current()) return;
      if (updated.channelId != widget.channelId ||
          updated.groupId != widget.groupId) {
        throw const FormatException('Unexpected chat message scope');
      }
      final index = _messages.indexWhere(
        (item) => item.messageId == message.messageId,
      );
      if (index < 0) return;
      setState(
        () => _upsertMessage(
          _copyMessage(_messages[index], isPinned: updated.isPinned),
        ),
      );
    } catch (e) {
      if (!current()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  /// 将 ISO-8601 时间字符串格式化为本地 24 小时制 `HH:mm`。
  String _time(String iso) {
    final dt = DateTime.tryParse(iso);
    if (dt == null) return iso;
    return DateFormat.Hm().format(dt.toLocal());
  }

  /// 生成顶栏标题：优先使用 `#频道名`，否则回退为 `#频道ID`。
  String get _appBarTitle {
    final name = widget.channelName?.trim();
    if (name != null && name.isNotEmpty) return '#$name';
    return '#${widget.channelId}';
  }

  /// 切换至群组成员子视图并拉取最新成员列表，期间暂停已读上报与输入状态。
  void _loadMembers() {
    if (!_binding.capture()()) return;
    _clearPendingRead();
    final pending = ref.read(chatApiProvider).listMembers(widget.groupId);
    setState(() {
      _members = pending;
    });
    _typing.setVisible(false);
  }

  /// 关闭群组成员子视图并返回频道消息流，同时恢复输入状态可见性判断。
  void _closeMembers() {
    setState(() => _members = null);
    _typing.setVisible(_visibleChannel);
  }

  /// 构建群组成员列表子视图，通过 `PopScope` 拦截返回手势优先关闭成员页。
  Widget _buildMembers(
    Future<List<V2ChatMember>> members,
    AppLocalizations l10n,
  ) {
    final format = MaterialLocalizations.of(context);
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop) _closeMembers();
      },
      child: Scaffold(
        extendBodyBehindAppBar: true,
        appBar: LiquidGlassAppBar(
          leading: BackButton(
            key: const Key('chat-channel-members'),
            onPressed: _closeMembers,
          ),
          title: Text(l10n.t('group.members_title')),
          actions: [
            IconButton(
              tooltip: l10n.t('chat.members_refresh'),
              onPressed: _loadMembers,
              icon: const Icon(Icons.refresh),
            ),
          ],
        ),
        body: FutureBuilder<List<V2ChatMember>>(
          future: members,
          builder: (context, snapshot) {
            if (snapshot.connectionState != ConnectionState.done) {
              return const LoadingView();
            }
            if (snapshot.hasError) {
              return ErrorView(error: snapshot.error!, onRetry: _loadMembers);
            }
            final rows = snapshot.requireData;
            if (rows.isEmpty) {
              return EmptyView(message: l10n.t('chat.members_empty'));
            }
            return ListView.builder(
              padding: EdgeInsets.only(top: MediaQuery.paddingOf(context).top),
              itemCount: rows.length,
              itemBuilder: (context, index) {
                final member = rows[index];
                // 将后端角色枚举映射为本地化头衔，副标题汇总角色、禁言/在线态及最后在线时间。
                final role = switch (member.role) {
                  'owner' => l10n.t('chat.member_owner'),
                  'admin' => l10n.t('chat.member_admin'),
                  'moderator' => l10n.t('chat.member_moderator'),
                  _ => l10n.t('group.members_title'),
                };
                final seen = member.lastSeenAt?.toLocal();
                return ListTile(
                  leading: AppAvatar(url: member.avatarUrl),
                  title: Text(
                    member.displayName.isEmpty
                        ? member.username
                        : member.displayName,
                  ),
                  subtitle: Text(
                    [
                      role,
                      if (member.status == 'muted')
                        l10n.t('chat.member_silenced'),
                      if (member.onlineStatus == 'online')
                        l10n.t('chat.member_online'),
                      if (member.onlineStatus == 'offline')
                        l10n.t('chat.member_offline'),
                      if (seen != null)
                        '${format.formatShortDate(seen)} ${format.formatTimeOfDay(TimeOfDay.fromDateTime(seen))}',
                    ].join(' · '),
                  ),
                );
              },
            );
          },
        ),
      ),
    );
  }

  /// 构建频道主视图：处于成员模式时整页切为成员列表，否则展示顶栏、可选搜索面板、
  /// 倒序消息流（含日期分隔与 5 分钟连续消息分组）及底部悬浮玻璃输入栏。
  @override
  Widget build(BuildContext context) {
    if (ModalRoute.isCurrentOf(context) == true) _scheduleRead();
    final l10n = AppLocalizations.of(context);
    // 打开群成员列表时以全页子视图接管渲染，返回后恢复频道消息流。
    final members = _members;
    if (members != null) return _buildMembers(members, l10n);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final topInset = kToolbarHeight + MediaQuery.paddingOf(context).top;
    final width = MediaQuery.sizeOf(context).width;
    // 窄屏（< 600px）将输入框快捷插入工具折叠进弹出菜单，保证文本输入区宽度充足。
    final compactTools = width < 600;
    return Scaffold(
      extendBodyBehindAppBar: true,
      appBar: LiquidGlassAppBar(
        automaticallyImplyLeading: !widget.embedded,
        leading: widget.embedded
            ? null
            : const SafeBackButton(fallbackRoute: '/chat'),
        title: Text(_appBarTitle),
        actions: [
          CallMenu(
            key: const Key('chat-channel-call-menu'),
            onSelected: (mode) => unawaited(_startChannelCall(mode)),
          ),
          IconButton(
            key: const Key('chat-channel-members'),
            tooltip: l10n.t('group.members_title'),
            onPressed: _searchOpen ? null : _loadMembers,
            icon: const Icon(Icons.group_outlined),
          ),
          // B22 聊天发现能力（全局搜索与通话记录）按特性开关动态挂载。
          if (ref.watch(b22ChatDiscoveryEnabledProvider)) ...[
            IconButton(
              key: const Key('b22-channel-global-search'),
              tooltip: l10n.t('b22.search.open_action'),
              onPressed: () => unawaited(
                showB22GlobalSearchSheet(context: context),
              ),
              icon: const Icon(Icons.manage_search_rounded),
            ),
            IconButton(
              key: const Key('b22-channel-call-history'),
              tooltip: l10n.t('b22.call_history.open_action'),
              onPressed: () => unawaited(
                showB22CallHistorySheet(context: context),
              ),
              icon: const Icon(Icons.history_rounded),
            ),
          ],
          // B23 AI 频道摘要入口按特性开关动态挂载。
          if (ref.watch(b23AiReadingEnabledProvider))
            IconButton(
              key: const Key('b23-channel-digest'),
              tooltip: l10n.t('b23.channel_digest.button'),
              onPressed: () => unawaited(
                showB23ChannelDigestSheet(
                  context: context,
                  channelId: widget.channelId,
                  channelName: _appBarTitle,
                ),
              ),
              icon: const Icon(Icons.auto_awesome_outlined),
            ),
          IconButton(
            key: const Key('chat-channel-search-toggle'),
            tooltip: l10n.t(
              _searchOpen ? 'common.close' : 'chat.search_messages',
            ),
            onPressed: _sending || _pickingAttachment
                ? null
                : _searchOpen
                ? _closeMessageSearch
                : _openMessageSearch,
            icon: Icon(_searchOpen ? Icons.close : Icons.search),
          ),
        ],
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
              Column(
                children: [
                  if (_searchOpen)
                    Padding(
                      padding: EdgeInsets.only(top: topInset),
                      child: ChatMessageSearch(
                        inputKey: const Key('chat-channel-search-input'),
                        title: l10n.t('chat.search_messages'),
                        loadSenders: _loadSearchSenders,
                        isCurrent: _binding.capture(),
                        onApply: _searchMessages,
                        onClear: _closeMessageSearch,
                      ),
                    ),
                  Expanded(
                    child: SkeletonCrossFade(loading: _loading, child: _loading
                        ? LoadingView(layout: SkeletonLayout.conversation,
                            top: _searchOpen ? 12 : topInset + 12,
                            bottom: _searchOpen ? 12 : _composerHeight + 12)
                        : _error != null
                        ? ErrorView(error: _error!, onRetry: _load)
                        : _messages.isEmpty
                        ? EmptyView(
                            message: l10n.t(
                              !_filters.active
                                  ? 'chat.empty_messages'
                                  : 'chat.search_empty',
                            ),
                          )
                        : LayoutBuilder(
                            builder: (context, constraints) {
                              final maxBubbleWidth = math.min(
                                constraints.maxWidth * 0.72,
                                460.0,
                              );
                              return ListView.builder(
                                controller: _scroll,
                                reverse: true,
                                padding: EdgeInsets.fromLTRB(
                                  12,
                                  _searchOpen ? 12 : topInset + 12,
                                  12,
                                  _searchOpen ? 12 : _composerHeight + 12,
                                ),
                                itemCount:
                                    _messages.length + (_loadingOlder ? 1 : 0),
                                itemBuilder: (_, i) {
                                  if (_loadingOlder && i == _messages.length) {
                                    return const Padding(
                                      padding: EdgeInsets.symmetric(
                                        vertical: 12,
                                      ),
                                      child: Center(
                                        child: SizedBox(
                                          width: 20,
                                          height: 20,
                                          child: CircularProgressIndicator(
                                            strokeWidth: 2,
                                          ),
                                        ),
                                      ),
                                    );
                                  }
                                  final message = _messages[i];
                                  // 列表为 reverse: true（索引 0 最新），因此 i+1 为时间上更早的前一条，i-1 为更新的后一条。
                                  final prev = i + 1 < _messages.length
                                      ? _messages[i + 1]
                                      : null;
                                  final next = i - 1 >= 0
                                      ? _messages[i - 1]
                                      : null;
                                  final day = _channelCalendarDay(
                                    message.createdAt,
                                  );
                                  final prevDay = prev == null
                                      ? null
                                      : _channelCalendarDay(prev.createdAt);
                                  // 与上一条（更早消息）跨自然日时在气泡上方插入日期分隔胶囊。
                                  final showDatePill =
                                      day != null && day != prevDay;
                                  // 同一自然日且 5 分钟内同作者连续未删消息归为一组，折叠重复头像/昵称并调整气泡圆角。
                                  final samePrev =
                                      prev != null &&
                                      !message.isDeleted &&
                                      !prev.isDeleted &&
                                      prev.author.userId ==
                                          message.author.userId &&
                                      day == prevDay &&
                                      _channelWithinFiveMinutes(prev, message);
                                  final sameNext =
                                      next != null &&
                                      !message.isDeleted &&
                                      !next.isDeleted &&
                                      next.author.userId ==
                                          message.author.userId &&
                                      _channelCalendarDay(next.createdAt) ==
                                          day &&
                                      _channelWithinFiveMinutes(message, next);
                                  final isSelf =
                                      _currentUserId != null &&
                                      message.author.userId == _currentUserId;
                                  final tile = _ChannelMessageTile(
                                    key: ValueKey(message.messageId),
                                    revealQuote: _revealQuote,
                                    motionKey: _bubbleKeys.putIfAbsent(message.messageId, GlobalKey.new),
                                    enter: _animateIds.remove(message.messageId),
                                    message: message,
                                    isSelf: isSelf,
                                    samePrev: samePrev,
                                    sameNext: sameNext,
                                    maxWidth: maxBubbleWidth,
                                    readOnly: _searchOpen,
                                    timeLabel: _time(message.createdAt),
                                    onReply: () => _startReply(message),
                                    // B22 话题线程入口：仅常态且开启特性开关时开放，线程内新回复同步合并回主消息流。
                                    onOpenThread:
                                        ref.watch(
                                              b22ChatDiscoveryEnabledProvider,
                                            ) &&
                                            !_searchOpen
                                        ? () => unawaited(
                                            showB22ChannelThreadSheet(
                                              context: context,
                                              channelId: widget.channelId,
                                              rootMessageId: message.messageId,
                                              canSend: !_searchOpen,
                                              onReplySent: (created) {
                                                if (!mounted || _searchOpen) {
                                                  return;
                                                }
                                                setState(
                                                  () => _upsertMessage(created),
                                                );
                                              },
                                            ),
                                          )
                                        : null,
                                    onReact: () => _react(message),
                                    onReactionSelected: (emoji) =>
                                        _react(message, emoji),
                                    onPin: message.canPin
                                        ? () => _pin(message)
                                        : null,
                                    onEdit:
                                        message.author.userId ==
                                                _currentUserId &&
                                            message.messageType == 'text'
                                        ? () => _editMessage(message)
                                        : null,
                                    onDelete: message.canDelete
                                        ? () => _deleteMessage(message)
                                        : null,
                                  );
                                  if (!showDatePill) return tile;
                                  return Column(
                                    mainAxisSize: MainAxisSize.min,
                                    children: [
                                      Padding(
                                        padding: const EdgeInsets.symmetric(
                                          vertical: 10,
                                        ),
                                        child: Container(
                                          padding: const EdgeInsets.symmetric(
                                            horizontal: 12,
                                            vertical: 4,
                                          ),
                                          decoration: BoxDecoration(
                                            color: scheme.surfaceContainerHigh,
                                            borderRadius: BorderRadius.circular(
                                              999,
                                            ),
                                          ),
                                          child: Text(
                                            _formatChannelDayLabel(
                                              context,
                                              l10n,
                                              day,
                                            ),
                                            style: theme.textTheme.labelSmall
                                                ?.copyWith(
                                                  color:
                                                      scheme.onSurfaceVariant,
                                                  fontWeight: FontWeight.w600,
                                                ),
                                          ),
                                        ),
                                      ),
                                      tile,
                                    ],
                                  );
                                },
                              );
                            },
                          )),
                  ),
                  // 搜索筛选模式下禁用输入栏，在列表底部显式展示加载更早匹配结果的按钮。
                  if (_filters.active &&
                      _hasNext &&
                      !_loading &&
                      _error == null)
                    TextButton(
                      onPressed: _loadingOlder ? null : _loadOlder,
                      child: Text(l10n.t('chat.dm.load_older')),
                    ),
                ],
              ),
              // 常态下在底部悬浮渲染 Liquid Glass 输入栏，并通过 `measureGlassOverlay` 动态回传高度调整列表底部留白。
              if (!_searchOpen)
                Align(
                  alignment: Alignment.bottomCenter,
                  child: measureGlassOverlay(
                    SafeArea(
                      top: false,
                      child: LiquidGlassSurface(
                        preset: LiquidGlassPreset.floatingIsland,
                        borderRadius: BorderRadius.circular(AppRadius.canvas),
                        margin: const EdgeInsets.fromLTRB(8, 8, 8, 10),
                        padding: const EdgeInsets.all(8),
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            if (_typing.hasRemoteTyping)
                              Align(
                                alignment: AlignmentDirectional.centerStart,
                                child: Padding(
                                  padding: const EdgeInsets.only(
                                    left: 10,
                                    bottom: 6,
                                  ),
                                  child: Row(
                                    mainAxisSize: MainAxisSize.min,
                                    children: [
                                      _ChannelTypingDots(color: scheme.primary),
                                      const SizedBox(width: 6),
                                      Text(
                                        l10n.t('chat.channel.typing'),
                                        style: theme.textTheme.bodySmall
                                            ?.copyWith(
                                              color: scheme.onSurfaceVariant,
                                            ),
                                      ),
                                    ],
                                  ),
                                ),
                              ),
                            if (_replyTo != null) ...[
                              _ReplyPreview(
                                key: const Key('chat-channel-reply-preview'),
                                message: _replyTo!,
                                onCancel: _sending
                                    ? null
                                    : () => setState(() => _replyTo = null),
                              ),
                              const SizedBox(height: 8),
                            ],
                            if (_attachments.isNotEmpty) ...[
                              SizedBox(
                                height: 52,
                                child: ListView.separated(
                                  scrollDirection: Axis.horizontal,
                                  itemCount: _attachments.length,
                                  separatorBuilder: (_, _) =>
                                      const SizedBox(width: 8),
                                  itemBuilder: (_, i) => _AttachmentChip(
                                    file: _attachments[i],
                                    onRemove: _sending
                                        ? null
                                        : () => setState(() {
                                            final attachment = _attachments
                                                .removeAt(i);
                                            _uploadedAttachments.remove(
                                              attachment,
                                            );
                                          }),
                                  ),
                                ),
                              ),
                              const SizedBox(height: 8),
                            ],
                            Row(
                              crossAxisAlignment: CrossAxisAlignment.end,
                              children: [
                                IconButton(
                                  key: const Key('chat-channel-attach-button'),
                                  tooltip: l10n.t('chat.upload_attachment'),
                                  onPressed: _pickingAttachment || _sending
                                      ? null
                                      : () => _pickAttachment(),
                                  icon: _pickingAttachment
                                      ? const SizedBox(
                                          width: 18,
                                          height: 18,
                                          child: CircularProgressIndicator(
                                            strokeWidth: 2,
                                          ),
                                        )
                                      : const Icon(Icons.attach_file),
                                ),
                                IconButton(
                                  key: const Key('chat-channel-image-button'),
                                  tooltip: l10n.t('compose.media'),
                                  onPressed: _pickingAttachment || _sending
                                      ? null
                                      : () => _pickAttachment(
                                          type: FileType.image,
                                        ),
                                  icon: const Icon(Icons.image_outlined),
                                ),
                                if (!compactTools) ...[
                                  PopupMenuButton<String>(
                                    key: const Key('chat-channel-emoji-button'),
                                    tooltip: 'Emoji',
                                    onSelected: _insertComposerText,
                                    itemBuilder: (_) => const [
                                      PopupMenuItem(
                                        value: '😀',
                                        child: Text('😀'),
                                      ),
                                      PopupMenuItem(
                                        value: '😂',
                                        child: Text('😂'),
                                      ),
                                      PopupMenuItem(
                                        value: '❤️',
                                        child: Text('❤️'),
                                      ),
                                      PopupMenuItem(
                                        value: '👍',
                                        child: Text('👍'),
                                      ),
                                      PopupMenuItem(
                                        value: '✨',
                                        child: Text('✨'),
                                      ),
                                    ],
                                    icon: const Icon(
                                      Icons.emoji_emotions_outlined,
                                    ),
                                  ),
                                  IconButton(
                                    key: const Key(
                                      'chat-channel-mention-button',
                                    ),
                                    tooltip: '@',
                                    onPressed: _sending
                                        ? null
                                        : () => _insertComposerText('@'),
                                    icon: const Icon(Icons.alternate_email),
                                  ),
                                  IconButton(
                                    key: const Key(
                                      'chat-channel-channel-button',
                                    ),
                                    tooltip: '#',
                                    onPressed: _sending
                                        ? null
                                        : () => _insertComposerText('#'),
                                    icon: const Icon(Icons.tag),
                                  ),
                                  IconButton(
                                    key: const Key(
                                      'chat-channel-sticker-button',
                                    ),
                                    tooltip: 'Sticker',
                                    onPressed: _sending
                                        ? null
                                        : () => _insertComposerText('🎁 '),
                                    icon: const Icon(
                                      Icons.card_giftcard_outlined,
                                    ),
                                  ),
                                ] else
                                  PopupMenuButton<String>(
                                    key: const Key('chat-channel-more-tools'),
                                    tooltip: l10n.t('common.more'),
                                    enabled: !_sending,
                                    onSelected: _insertComposerText,
                                    itemBuilder: (_) => [
                                      PopupMenuItem(
                                        key: const Key(
                                          'chat-channel-emoji-button',
                                        ),
                                        value: '😀',
                                        child: const Text('😀'),
                                      ),
                                      const PopupMenuItem(
                                        value: '😂',
                                        child: Text('😂'),
                                      ),
                                      const PopupMenuItem(
                                        value: '❤️',
                                        child: Text('❤️'),
                                      ),
                                      const PopupMenuItem(
                                        value: '👍',
                                        child: Text('👍'),
                                      ),
                                      const PopupMenuItem(
                                        value: '✨',
                                        child: Text('✨'),
                                      ),
                                      PopupMenuItem(
                                        key: const Key(
                                          'chat-channel-mention-button',
                                        ),
                                        value: '@',
                                        child: const Text('@'),
                                      ),
                                      PopupMenuItem(
                                        key: const Key(
                                          'chat-channel-channel-button',
                                        ),
                                        value: '#',
                                        child: const Text('#'),
                                      ),
                                      PopupMenuItem(
                                        key: const Key(
                                          'chat-channel-sticker-button',
                                        ),
                                        value: '🎁 ',
                                        child: const Text('🎁'),
                                      ),
                                    ],
                                    icon: const Icon(Icons.more_horiz),
                                  ),
                                Expanded(
                                  child: Container(
                                    decoration: BoxDecoration(
                                      color: SocialColors.of(
                                        context,
                                      ).surfaceSubtle,
                                      borderRadius: BorderRadius.circular(
                                        AppRadius.tile,
                                      ),
                                    ),
                                    padding: const EdgeInsets.symmetric(
                                      horizontal: 14,
                                    ),
                                    child: TextField(
                                      key: const Key(
                                        'chat-channel-composer-field',
                                      ),
                                      controller: _composer,
                                      minLines: 1,
                                      maxLines: 5,
                                      decoration: InputDecoration(
                                        hintText: l10n.t('chat.message_hint'),
                                        border: InputBorder.none,
                                        enabledBorder: InputBorder.none,
                                        focusedBorder: InputBorder.none,
                                        isDense: true,
                                        filled: false,
                                        contentPadding:
                                            const EdgeInsets.symmetric(
                                              vertical: 10,
                                            ),
                                      ),
                                      onSubmitted: (_) => _send(),
                                      onChanged: (text) => setState(
                                        () => _typing.input(
                                          text.trim().isNotEmpty,
                                        ),
                                      ),
                                    ),
                                  ),
                                ),
                                const SizedBox(width: 6),
                                ValueListenableBuilder<TextEditingValue>(
                                  valueListenable: _composer,
                                  builder: (context, value, _) {
                                    final hasContent =
                                        value.text.trim().isNotEmpty ||
                                        _attachments.isNotEmpty;
                                    return AnimatedScale(
                                      scale: hasContent ? 1.0 : 0.92,
                                      duration: AppMotion.resolve(
                                        context,
                                        const Duration(milliseconds: 480),
                                      ),
                                      curve: const LiquidSnapCurve(),
                                      child: IconButton.filled(
                                        key: const Key(
                                          'chat-channel-send-button',
                                        ),
                                        tooltip: l10n.t('chat.send'),
                                        style: IconButton.styleFrom(
                                          disabledBackgroundColor:
                                              scheme.surfaceContainerHigh,
                                          disabledForegroundColor:
                                              scheme.onSurfaceVariant,
                                        ),
                                        onPressed:
                                            _sending ||
                                                _pickingAttachment ||
                                                !hasContent
                                            ? null
                                            : _send,
                                        icon: _sending
                                            ? SizedBox.square(
                                                dimension: 18,
                                                child:
                                                    CircularProgressIndicator(
                                                      strokeWidth: 2,
                                                      color: scheme
                                                          .onSurfaceVariant,
                                                    ),
                                              )
                                            : const Icon(
                                                Icons.send_rounded,
                                                size: 19,
                                              ),
                                      ),
                                    );
                                  },
                                ),
                              ],
                            ),
                          ],
                        ),
                      ),
                    ),
                    (height) {
                      if (_composerHeight != height) {
                        setState(() => _composerHeight = height);
                      }
                    },
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 频道文本消息编辑弹窗，独立管理输入框控制器生命周期并在确认时返回修改后的原文。
class _EditMessageDialog extends StatefulWidget {
  const _EditMessageDialog({required this.initialContent});

  /// 进入弹窗时预填的原始消息文本。
  final String initialContent;

  @override
  State<_EditMessageDialog> createState() => _EditMessageDialogState();
}

/// `_EditMessageDialog` 的内部状态，负责创建与释放文本编辑控制器。
class _EditMessageDialogState extends State<_EditMessageDialog> {
  late final TextEditingController _controller;

  @override
  void initState() {
    super.initState();
    _controller = TextEditingController(text: widget.initialContent);
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return AlertDialog(
      title: Text(l10n.t('chat.edit_message')),
      content: TextField(
        key: const Key('chat-channel-edit-content-field'),
        controller: _controller,
        autofocus: true,
        minLines: 1,
        maxLines: 5,
        decoration: InputDecoration(hintText: l10n.t('chat.message_hint')),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: Text(l10n.t('common.cancel')),
        ),
        FilledButton(
          key: const Key('chat-channel-edit-save-button'),
          onPressed: () => Navigator.of(context).pop(_controller.text),
          child: Text(l10n.t('common.save')),
        ),
      ],
    );
  }
}

/// 底部输入框上方的待回复消息预览条，展示被回复作者与内容摘要并提供取消按钮。
class _ReplyPreview extends StatelessWidget {
  const _ReplyPreview({super.key, required this.message, this.onCancel});

  /// 当前待回复的目标频道消息。
  final V2ChatMessage message;

  /// 点击取消回复的回调；发送进行中时为 null 以禁用交互。
  final VoidCallback? onCancel;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final author = message.author.displayName.isEmpty
        ? message.author.username
        : message.author.displayName;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      decoration: BoxDecoration(
        color: theme.colorScheme.surfaceContainerHighest.withValues(
          alpha: 0.55,
        ),
        border: Border(
          left: BorderSide(color: theme.colorScheme.primary, width: 3),
        ),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Row(
        children: [
          const Icon(Icons.reply_rounded, size: 18),
          const SizedBox(width: 8),
          Expanded(
            child: Text.rich(
              TextSpan(
                children: [
                  TextSpan(text: '${l10n.t('chat.replying_to')} '),
                  TextSpan(
                    text: author,
                    style: const TextStyle(fontWeight: FontWeight.w700),
                  ),
                  const TextSpan(text: ': '),
                  TextSpan(text: message.content),
                ],
              ),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: theme.textTheme.bodySmall,
            ),
          ),
          IconButton(
            key: const Key('chat-channel-cancel-reply-button'),
            visualDensity: VisualDensity.compact,
            tooltip: l10n.t('chat.cancel_reply'),
            onPressed: onCancel,
            icon: const Icon(Icons.close, size: 18),
          ),
        ],
      ),
    );
  }
}

/// 输入框附件预览条中的单个待发送文件胶囊，展示截断文件名及移除操作。
class _AttachmentChip extends StatelessWidget {
  const _AttachmentChip({required this.file, this.onRemove});

  /// 已选中的本地待上传文件。
  final PlatformFile file;

  /// 移除该附件的回调；消息发送中时为 null。
  final VoidCallback? onRemove;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Container(
      constraints: const BoxConstraints(maxWidth: 220),
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      decoration: BoxDecoration(
        border: Border.all(color: theme.dividerColor),
        borderRadius: BorderRadius.circular(12),
        color: theme.colorScheme.surfaceContainerHighest.withValues(
          alpha: 0.55,
        ),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          const Icon(Icons.insert_drive_file_outlined, size: 18),
          const SizedBox(width: 8),
          Flexible(
            child: Text(
              file.name,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: theme.textTheme.bodySmall,
            ),
          ),
          const SizedBox(width: 4),
          InkWell(
            onTap: onRemove,
            customBorder: const CircleBorder(),
            child: const Padding(
              padding: EdgeInsets.all(2),
              child: Icon(Icons.close, size: 16),
            ),
          ),
        ],
      ),
    );
  }
}

/// 将 ISO-8601 时间字符串转换为本地零点日期（仅保留年月日），用于日期分隔分组比较。
DateTime? _channelCalendarDay(String iso) {
  final dt = DateTime.tryParse(iso)?.toLocal();
  if (dt == null) return null;
  return DateTime(dt.year, dt.month, dt.day);
}

/// 判断两条频道消息的创建时间差是否在 5 分钟（300,000 毫秒）以内，用于连续消息气泡合并。
bool _channelWithinFiveMinutes(V2ChatMessage a, V2ChatMessage b) {
  final da = DateTime.tryParse(a.createdAt);
  final db = DateTime.tryParse(b.createdAt);
  if (da == null || db == null) return false;
  return da.difference(db).inMilliseconds.abs() <= 300000;
}

/// 格式化频道日期分隔胶囊文案：今天、昨天，其余日期按当前区域格式化为月日。
String _formatChannelDayLabel(
  BuildContext context,
  AppLocalizations l10n,
  DateTime day,
) {
  final now = DateTime.now();
  final today = DateTime(now.year, now.month, now.day);
  if (day == today) return l10n.t('chat.date_today');
  if (day == today.subtract(const Duration(days: 1))) {
    return l10n.t('chat.date_yesterday');
  }
  return DateFormat.MMMd(
    Localizations.localeOf(context).toString(),
  ).format(day);
}

/// 频道底部“正在输入”三点正弦波跳动指示器，遵循系统减动效与 `TickerMode` 设置。
class _ChannelTypingDots extends StatefulWidget {
  const _ChannelTypingDots({required this.color});

  /// 圆点渲染颜色。
  final Color color;

  @override
  State<_ChannelTypingDots> createState() => _ChannelTypingDotsState();
}

/// `_ChannelTypingDots` 的动画状态类，按需启停循环动画控制器并在减动效时退化为静态圆点。
class _ChannelTypingDotsState extends State<_ChannelTypingDots>
    with TickerProviderStateMixin {
  AnimationController? _controller;

  /// 根据 `TickerMode` 与系统减动效偏好按需创建或销毁循环动画控制器，避免后台空转耗电。
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final active =
        TickerMode.valuesOf(context).enabled && !AppMotion.reduced(context);
    if (active) {
      _controller ??= AnimationController(
        vsync: this,
        duration: const Duration(milliseconds: 1100),
      )..repeat();
    } else {
      _controller?.dispose();
      _controller = null;
    }
  }

  @override
  void dispose() {
    _controller?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final controller = _controller;
    if (controller == null) {
      return Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          for (var i = 0; i < 3; i++) ...[
            if (i > 0) const SizedBox(width: 3),
            CircleAvatar(radius: 2.5, backgroundColor: widget.color),
          ],
        ],
      );
    }
    return AnimatedBuilder(
      animation: controller,
      builder: (context, _) {
        return Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            for (var i = 0; i < 3; i++) ...[
              if (i > 0) const SizedBox(width: 3),
              Builder(
                builder: (_) {
                  // 三个圆点按 0.16 周期相位错开，取正半周正弦波驱动上浮位移与不透明度呼吸。
                  final phase = (controller.value - i * 0.16) % 1.0;
                  final wave = math.sin(phase * math.pi * 2);
                  final dy = wave > 0 ? -wave * 3.0 : 0.0;
                  final opacity = 0.4 + (wave > 0 ? wave * 0.6 : 0.0);
                  return Transform.translate(
                    offset: Offset(0, dy),
                    child: Opacity(
                      opacity: opacity,
                      child: CircleAvatar(
                        radius: 2.5,
                        backgroundColor: widget.color,
                      ),
                    ),
                  );
                },
              ),
            ],
          ],
        );
      },
    );
  }
}

/// 单条频道消息气泡组件：封装分组圆角、头像占位、引用条跳转、正文/已编辑/已删除渲染、
/// 链接预览、媒体附件、表情回应、时间戳/置顶标识以及更多菜单与手势快捷操作。
class _ChannelMessageTile extends StatelessWidget {
  const _ChannelMessageTile({
    super.key,
    required this.motionKey,
    required this.enter,
    required this.message,
    required this.revealQuote,
    required this.timeLabel,
    required this.onReply,
    required this.onReact,
    required this.onReactionSelected,
    this.isSelf = false,
    this.samePrev = false,
    this.sameNext = false,
    this.maxWidth = 460,
    this.onPin,
    this.onEdit,
    this.onDelete,
    this.onOpenThread,
    this.readOnly = false,
  });

  /// 绑定到 `ChatMessageMotion` 的全局键，供引用跳转滚动定位与高亮动画使用。
  final GlobalKey motionKey;

  /// 是否播放新消息入场动效。
  final bool enter;

  /// 待渲染的频道消息实体。
  final V2ChatMessage message;

  /// 点击回复引用条时触发定位滚动的回调。
  final ValueChanged<int> revealQuote;

  /// 已格式化的本地发送时间文案。
  final String timeLabel;

  /// 回复、快捷点赞及指定表情切换的交互回调。
  final VoidCallback onReply;
  final VoidCallback onReact;
  final ValueChanged<String> onReactionSelected;

  /// 消息发送方归属与相邻连续分组标志（用于控制对齐、头像占位、昵称显隐及气泡圆角）。
  final bool isSelf;
  final bool samePrev;
  final bool sameNext;

  /// 气泡最大可用宽度约束。
  final double maxWidth;

  /// 可选的管理与作者操作回调（置顶、编辑、删除、打开话题线程），为空时隐藏对应菜单项。
  final VoidCallback? onPin;
  final VoidCallback? onEdit;
  final VoidCallback? onDelete;
  final VoidCallback? onOpenThread;

  /// 只读模式标志（搜索态为 true），禁用消息更多菜单、快捷手势与表情点击。
  final bool readOnly;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final isDark = theme.brightness == Brightness.dark;
    final displayName = message.author.displayName.isEmpty
        ? message.author.username
        : message.author.displayName;
    // 深色模式下己方气泡以主色叠加卡片底色降低刺眼度，浅色模式下直接使用主题主色。
    final bubbleColor = isSelf
        ? (isDark
              ? Color.alphaBlend(
                  scheme.primary.withValues(alpha: 0.22),
                  social.surfaceCard,
                )
              : scheme.primary)
        : scheme.surfaceContainerHigh;
    final textColor = isSelf
        ? (isDark ? scheme.onSurface : scheme.onPrimary)
        : scheme.onSurface;
    final mutedColor = isSelf
        ? (isDark
              ? scheme.onSurfaceVariant
              : scheme.onPrimary.withValues(alpha: 0.78))
        : scheme.onSurfaceVariant;
    // 连续同作者消息收紧靠外侧的顶部圆角（4px），形成紧凑的对话消息簇视觉。
    final radius = BorderRadius.only(
      topLeft: Radius.circular(isSelf ? 18 : (samePrev ? 4 : 18)),
      topRight: Radius.circular(isSelf ? (samePrev ? 4 : 18) : 18),
      bottomLeft: Radius.circular(isSelf ? 18 : 4),
      bottomRight: Radius.circular(isSelf ? 4 : 18),
    );
    final menuButton = !readOnly
        ? PopupMenuButton<_ChannelMessageAction>(
            key: Key('chat-channel-more-${message.messageId}'),
            tooltip: l10n.t('common.more'),
            icon: Icon(
              Icons.more_horiz,
              size: 18,
              color: scheme.onSurfaceVariant,
            ),
            onSelected: (action) {
              switch (action) {
                case _ChannelMessageAction.reply:
                  onReply();
                  break;
                case _ChannelMessageAction.thread:
                  onOpenThread?.call();
                  break;
                case _ChannelMessageAction.react:
                  onReact();
                  break;
                case _ChannelMessageAction.pin:
                  onPin?.call();
                  break;
                case _ChannelMessageAction.edit:
                  onEdit?.call();
                  break;
                case _ChannelMessageAction.delete:
                  onDelete?.call();
                  break;
              }
            },
            itemBuilder: (context) => [
              PopupMenuItem(
                key: Key('chat-channel-reply-${message.messageId}'),
                value: _ChannelMessageAction.reply,
                child: ListTile(
                  dense: true,
                  leading: const Icon(Icons.reply_rounded),
                  title: Text(l10n.t('chat.reply')),
                ),
              ),
              if (onOpenThread != null)
                PopupMenuItem(
                  key: Key('chat-channel-thread-${message.messageId}'),
                  value: _ChannelMessageAction.thread,
                  child: ListTile(
                    dense: true,
                    leading: const Icon(Icons.forum_outlined),
                    title: Text(l10n.t('b22.thread.open_action')),
                  ),
                ),
              const PopupMenuItem(
                value: _ChannelMessageAction.react,
                child: ListTile(
                  dense: true,
                  leading: Icon(Icons.thumb_up_alt_outlined),
                  title: Text('👍'),
                ),
              ),
              if (onPin != null)
                PopupMenuItem(
                  value: _ChannelMessageAction.pin,
                  child: ListTile(
                    dense: true,
                    leading: Icon(
                      message.isPinned
                          ? Icons.push_pin
                          : Icons.push_pin_outlined,
                    ),
                    title: Text(
                      message.isPinned
                          ? l10n.t('chat.unpin')
                          : l10n.t('chat.pin'),
                    ),
                  ),
                ),
              if (onEdit != null)
                PopupMenuItem(
                  key: Key('chat-channel-edit-${message.messageId}'),
                  value: _ChannelMessageAction.edit,
                  child: ListTile(
                    dense: true,
                    leading: const Icon(Icons.edit_outlined),
                    title: Text(l10n.t('common.edit')),
                  ),
                ),
              if (onDelete != null)
                PopupMenuItem(
                  key: Key('chat-channel-delete-${message.messageId}'),
                  value: _ChannelMessageAction.delete,
                  child: ListTile(
                    dense: true,
                    leading: const Icon(Icons.delete_outline),
                    title: Text(l10n.t('common.delete')),
                  ),
                ),
            ],
          )
        : null;

    return ChatMessageMotion(key: motionKey, enter: enter, actions: readOnly || message.isDeleted ? [] : [
      (icon: Icons.reply_rounded, label: l10n.t('chat.reply'), run: onReply),
      (icon: Icons.forum_outlined, label: l10n.t('b22.thread.open_action'), run: onOpenThread),
      (icon: Icons.thumb_up_outlined, label: '👍', run: onReact),
      (icon: Icons.push_pin, label: l10n.t(message.isPinned ? 'chat.unpin' : 'chat.pin'), run: onPin),
      (icon: Icons.edit_outlined, label: l10n.t('common.edit'), run: onEdit),
      (icon: Icons.delete_outline, label: l10n.t('common.delete'), run: onDelete),
    ], child: Align(
      alignment: isSelf ? Alignment.centerRight : Alignment.centerLeft,
      child: Padding(
        padding: EdgeInsets.only(
          top: samePrev ? 1.5 : 6,
          bottom: sameNext ? 1.5 : 4,
        ),
        child: ConstrainedBox(
          constraints: BoxConstraints(maxWidth: maxWidth),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.end,
            children: [
              if (!isSelf) ...[
                if (!sameNext)
                  AppAvatar(
                    url: message.author.avatarUrl,
                    size: 32,
                    name: displayName,
                    seed: message.author.userId,
                  )
                else
                  const SizedBox(width: 32),
                const SizedBox(width: 8),
              ],
              if (isSelf && menuButton != null) menuButton,
              Flexible(
                child: Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 15,
                    vertical: 10,
                  ),
                  decoration: BoxDecoration(
                    color: bubbleColor,
                    borderRadius: radius,
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      if (!isSelf && !samePrev)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 3),
                          child: Text(
                            displayName,
                            style: theme.textTheme.bodySmall?.copyWith(
                              color: scheme.primary,
                              fontWeight: FontWeight.w700,
                            ),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                      if (message.replyTo != null) ...[
                        ChatReplyQuote(replyTo: message.replyTo!, onTap: () => revealQuote(message.replyTo!.messageId)),
                        const SizedBox(height: 6),
                      ],
                      if (message.isDeleted)
                        Text(
                          l10n.t('chat.deleted_message'),
                          style: theme.textTheme.bodyMedium?.copyWith(
                            fontStyle: FontStyle.italic,
                            color: mutedColor,
                          ),
                        )
                      else if (message.content.isNotEmpty)
                        Text.rich(
                          TextSpan(
                            children: [
                              TextSpan(text: message.content),
                              if (message.editedAt != null)
                                TextSpan(
                                  text: ' (${l10n.t('chat.edited')})',
                                  style: theme.textTheme.bodySmall?.copyWith(
                                    color: mutedColor,
                                  ),
                                ),
                            ],
                          ),
                          style: theme.textTheme.bodyMedium?.copyWith(
                            color: textColor,
                          ),
                        )
                      else if (message.media.isEmpty)
                        Text(
                          l10n.t('chat.message_hint'),
                          style: theme.textTheme.bodyMedium?.copyWith(
                            color: mutedColor,
                            fontStyle: FontStyle.italic,
                          ),
                        ),
                      if (!message.isDeleted)
                        ContentLinkPreview(content: message.content),
                      if (message.media.isNotEmpty) ...[
                        const SizedBox(height: 6),
                        Wrap(
                          spacing: 8,
                          runSpacing: 8,
                          children: [
                            for (var i = 0; i < message.media.length; i++)
                              _MessageAttachment(
                                heroOwner: context,
                                media: message.media[i],
                                allMedia: message.media,
                                index: i,
                              ),
                          ],
                        ),
                      ],
                      if (message.reactions.isNotEmpty) ...[
                        const SizedBox(height: 6),
                        Wrap(
                          spacing: 6,
                          runSpacing: 6,
                          children: [
                            for (final reaction in message.reactions)
                              ChatReactionChip(
                                key: Key(
                                  'chat-channel-reaction-${message.messageId}-${reaction.emoji}',
                                ),
                                reaction: reaction,
                                onPressed: readOnly
                                    ? null
                                    : () => onReactionSelected(reaction.emoji),
                              ),
                          ],
                        ),
                      ],
                      const SizedBox(height: 3),
                      Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Text(
                            timeLabel,
                            style: theme.textTheme.labelSmall?.copyWith(
                              color: mutedColor,
                              fontSize: 10.5,
                            ),
                          ),
                          if (message.isPinned) ...[
                            const SizedBox(width: 5),
                            Icon(
                              Icons.push_pin,
                              size: 12,
                              color: isSelf ? scheme.onPrimary : scheme.primary,
                            ),
                          ],
                        ],
                      ),
                    ],
                  ),
                ),
              ),
              if (!isSelf && menuButton != null) menuButton,
            ],
          ),
        ),
      ),
    ));
  }
}

/// 频道消息溢出操作菜单支持的动作类型。
enum _ChannelMessageAction { reply, thread, react, pin, edit, delete }

/// 频道消息单个媒体附件展示组件：私有鉴权文件交由 `PrivateAttachmentButton` 处理，
/// 公开图片聚合为可滑动灯箱并支持 Hero 转场，其余类型渲染为通用文件名卡片。
class _MessageAttachment extends StatelessWidget {
  const _MessageAttachment({
    required this.heroOwner,
    required this.media,
    this.allMedia = const [],
    this.index = 0,
  });

  /// 当前渲染的媒体资源。
  final V2MediaAsset media;

  /// 用于构造唯一 Hero 标签的宿主 `BuildContext`，避免同一媒体在不同消息或页面冲突。
  final BuildContext heroOwner;

  /// 同条消息下的全部媒体列表，用于点击公开图片时构建多图灯箱画廊。
  final List<V2MediaAsset> allMedia;

  /// 当前媒体在 `allMedia` 中的兜底索引。
  final int index;

  @override
  Widget build(BuildContext context) {
    // 需走受鉴权内容路由的私有附件改由专用下载/预览按钮处理。
    if (media.usesContentRoute) {
      return ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 220),
        child: PrivateAttachmentButton(
          key: ValueKey(media.mediaId),
          asset: media,
        ),
      );
    }
    final theme = Theme.of(context);
    final isImage =
        media.mediaType == 'image' || media.mimeType.startsWith('image/');
    if (isImage) {
      // 仅聚合公开图片进入多图灯箱，排除私有附件和非图片文件并重新定位当前索引。
      final images = allMedia
          .where(
            (m) =>
                !m.usesContentRoute &&
                (m.mediaType == 'image' || m.mimeType.startsWith('image/')),
          )
          .toList();
      final imageIndex = images.indexWhere((m) => m.mediaId == media.mediaId);
      return GestureDetector(
        onTap: () {
          if (images.isEmpty) return;
          showMediaLightbox(
            context: context,
            items: [
              for (final m in images)
                MediaLightboxItem(url: m.publicUrl, altText: m.fileName, heroTag: (heroOwner, m.mediaId)),
            ],
            initialIndex: imageIndex >= 0 ? imageIndex : index,
          );
        },
        child: AppMediaImage(
          heroTag: (heroOwner, media.mediaId),
          url: media.publicUrl,
          width: 140,
          height: 104,
          borderRadius: BorderRadius.circular(12),
        ),
      );
    }
    return Container(
      constraints: const BoxConstraints(maxWidth: 220),
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      decoration: BoxDecoration(
        border: Border.all(color: theme.dividerColor),
        borderRadius: BorderRadius.circular(12),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          const Icon(Icons.insert_drive_file_outlined, size: 18),
          const SizedBox(width: 8),
          Flexible(
            child: Text(
              media.fileName,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: theme.textTheme.bodySmall,
            ),
          ),
        ],
      ),
    );
  }
}
