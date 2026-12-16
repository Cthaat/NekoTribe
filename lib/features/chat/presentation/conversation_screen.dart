// 一对一私聊会话页面：负责私聊消息流展示、页码历史加载、实时 WebSocket 事件同步
// （新消息、更新补拉、删除与已读回执）、基于视口几何曝光检测的精确已读上报、输入状态广播、
// 站内消息搜索筛选、私有受鉴权附件上传发送、回复引用定位、表情回应与删除，以及音视频通话发起。
// 列表采用 `reverse: true` 倒序排列（索引 0 为最新消息），并通过 `ChatRealtimeBinding.capture()`、
// `_readRevision` 与按消息粒度管理的 `CancelToken` 映射隔离并发竞态与过期回写。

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
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/glass/liquid_glass_surface.dart';
import '../../../shared/widgets/glass/liquid_glass_tokens.dart';
import '../../../shared/widgets/safe_back_button.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../core/network/api_exception.dart';
import '../../calls/presentation/call_widgets.dart';
import '../../links/presentation/content_link_preview.dart';
import '../../media/presentation/private_attachment_button.dart';
import '../../realtime/data/realtime_service.dart';
import '../data/chat_attachment_upload.dart';
import '../domain/chat_models.dart';
import 'chat_message_extras.dart';
import 'chat_message_search.dart';
import 'chat_realtime_binding.dart';
import 'chat_typing.dart';

/// 一对一私聊会话页面组件，支持独立路由展示与分栏嵌入式（`embedded`）展示。
class ConversationScreen extends ConsumerStatefulWidget {
  const ConversationScreen({
    super.key,
    required this.conversationId,
    this.title,
    this.embedded = false,
  });

  /// 当前私聊会话 ID。
  final int conversationId;

  /// 可选的会话标题（通常为对端昵称）；为空时回退使用本地化默认标题。
  final String? title;

  /// 是否嵌入在宽屏分栏容器中；为 true 时隐藏默认返回按钮。
  final bool embedded;

  @override
  ConsumerState<ConversationScreen> createState() => _ConversationScreenState();
}

/// `ConversationScreen` 的状态管理类，协调私聊实时推送、视口曝光已读上报、分页合并与消息交互。
class _ConversationScreenState extends ConsumerState<ConversationScreen> {
  /// 消息列表滚动控制器、底部输入框控制器与悬浮输入栏实测高度（用于列表底部留白）。
  final _scrollController = ScrollController();
  final _composer = TextEditingController();
  double _composerHeight = 84;

  /// 实时 WebSocket 绑定器、私聊输入状态管理器与应用前后台生命周期监听器。
  late final ChatRealtimeBinding _binding;
  late final ChatTyping _typing;
  late final AppLifecycleListener _lifecycle;

  /// 列表视口容器键与按消息 ID 映射的气泡键，用于曝光可见性检测与引用消息滚动定位。
  final _viewport = GlobalKey();
  final _bubbleKeys = <int, GlobalKey>{};

  /// 已读游标防抖定时器、已读状态拉取/提交取消令牌、服务端已读基线就绪标志与同帧测量合并标志。
  Timer? _readSyncTimer;
  CancelToken? _readStatusRequest, _readCommit;
  bool _readReady = false, _measureQueued = false;

  /// 视口内已曝光的最大消息 ID、己方已确认已读游标、对端已读游标（驱动“已读”回执）及加载修订号。
  int _seenThrough = 0, _lastRead = 0, _peerRead = 0;
  int _readRevision = 0;

  /// 搜索面板开关、生效中的筛选条件、倒序消息列表、在途拉取实时变更缓冲与永久删除墓碑集合。
  bool _searchOpen = false;
  var _filters = const ChatMessageFilters();
  List<V2DirectMessage> _messages = [];
  Map<int, V2DirectMessage?>? _liveDirectChanges;
  final _deletedMessages = <int>{};

  /// 按消息 ID 管理的单条补拉令牌、表情回应令牌，以及因回应在途被延后的消息补拉集合。
  final _messageFetches = <int, CancelToken>{};
  final _reactionRequests = <int, CancelToken>{};
  final _deferredUpdates = <int>{};

  /// 待发本地附件列表、按对象引用（`Map.identity`）缓存的已上传媒体 ID、入场动效集、回复目标与发送取消令牌。
  final _attachments = <PlatformFile>[];
  final _uploadedAttachments = Map<PlatformFile, int>.identity();
  final _animateIds = <int>{};
  V2DirectMessage? _replyTo;
  CancelToken? _sendRequest;

  /// 当前登录用户 ID、删除互斥锁与列表加载/翻页/发送/选文件/错误状态。
  int? _viewerId;
  int? _deletingMessageId;
  bool _loading = true;
  bool _loadingLatest = false;
  bool _loadingOlder = false;
  bool _hasNext = false;
  bool _sending = false;
  bool _pickingAttachment = false;
  int _page = 1;
  Object? _error;

  /// 初始化实时事件订阅、输入状态管理器、应用生命周期可见性监听与滚动监听，并触发首屏加载。
  @override
  void initState() {
    super.initState();
    _binding = ChatRealtimeBinding(
      tokenStore: ref.read(tokenStoreProvider),
      onEvent: _onRealtime,
      onReset: _reset,
      onReload: _reload,
    );
    _typing = ChatTyping(
      scope: ChatTypingScope.direct,
      scopeId: () => widget.conversationId,
      ownId: () => _viewerId,
      send: _binding.sendTyping,
      onChange: () {
        if (mounted) setState(() {});
      },
    );
    _binding.bind(ref.read(realtimeServiceProvider));
    _lifecycle = AppLifecycleListener(
      onStateChange: (_) => _updateVisibility(),
    );
    // 实时连接实例变更（重连或切换账号）时重新挂载当前会话的事件监听。
    ref.listenManual(realtimeServiceProvider, (_, next) => _binding.bind(next));
    _scrollController.addListener(_onScroll);
    _reload();
  }

  /// 路由栈或环境依赖变更时刷新页面可见性并按需触发视口已读曝光检测。
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _updateVisibility();
  }

  /// 分栏复用同一 State 切换至另一会话时，通过 `changeRoute` 触发重置并重新拉取目标会话。
  @override
  void didUpdateWidget(covariant ConversationScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.conversationId != widget.conversationId) {
      _binding.changeRoute();
    }
  }

  /// 重置会话全部运行时状态：递增 `_readRevision` 作废过期请求，取消所有在途网络调用，
  /// 清空已读游标、消息、墓碑、筛选与输入草稿并回到加载态。
  void _reset() {
    _readRevision++;
    _readSyncTimer?.cancel();
    _readSyncTimer = null;
    _readStatusRequest?.cancel();
    _readCommit?.cancel();
    _readStatusRequest = _readCommit = null;
    _readReady = false;
    _seenThrough = _lastRead = _peerRead = 0;
    _bubbleKeys.clear();
    _typing.reset(notify: false);
    _liveDirectChanges = null;
    _viewerId = _deletingMessageId = null;
    _cancelDraftRequests();
    setState(() {
      _messages = [];
      _searchOpen = false;
      _filters = const ChatMessageFilters();
      _deletedMessages.clear();
      _attachments.clear();
      _uploadedAttachments.clear();
      _animateIds.clear();
      _replyTo = null;
      _composer.clear();
      _page = 1;
      _error = null;
      _loading = true;
      _loadingLatest = false;
      _hasNext = _loadingOlder = _sending = false;
      _pickingAttachment = false;
    });
  }

  /// 释放页面前取消所有定时器与在途请求，停止输入态广播并销毁监听器与控制器。
  @override
  void dispose() {
    _readSyncTimer?.cancel();
    _readStatusRequest?.cancel();
    _readCommit?.cancel();
    _typing.stop();
    _typing.reset(notify: false);
    _cancelDraftRequests();
    _lifecycle.dispose();
    _binding.dispose();
    _scrollController.removeListener(_onScroll);
    _composer.dispose();
    _scrollController.dispose();
    super.dispose();
  }

  /// 集中取消在途发送、单条消息补拉与表情回应请求，并清空延后更新队列。
  void _cancelDraftRequests() {
    _sendRequest?.cancel();
    _sendRequest = null;
    for (final request in [
      ..._messageFetches.values,
      ..._reactionRequests.values,
    ]) {
      request.cancel();
    }
    _messageFetches.clear();
    _reactionRequests.clear();
    _deferredUpdates.clear();
  }

  /// 滚动时持续检测新曝光进视口的消息以推进已读游标，并在接近倒序列表顶部时触发更早历史分页。
  void _onScroll() {
    _observeDisplayedMessages();
    if (!_scrollController.hasClients || _loadingOlder || !_hasNext) return;
    // reverse:true — older messages load near maxScrollExtent.
    if (_scrollController.position.pixels >=
        _scrollController.position.maxScrollExtent - 80) {
      _loadOlder();
    }
  }

  /// 校验事件中的整型 ID 为正且不超过 JS 安全整数上限（`2^53 - 1`）。
  int? _eventInt(Object? value) {
    return value is int && value > 0 && value <= 9007199254740991
        ? value
        : null;
  }

  /// 处理私聊 WebSocket 实时事件，涵盖输入态、消息删除、已读回执更新、单条消息更新补拉与新消息插入。
  void _onRealtime(Map<String, dynamic> event) {
    if (!mounted || _typing.receive(event)) return;
    final type = event['type'];
    final data = event['data'];
    if (!mounted ||
        data is! Map ||
        _eventInt(data['conversation_id']) != widget.conversationId) {
      return;
    }
    // 删除事件无视搜索筛选状态，确保消息在任意模式下立即移除并清理关联引用。
    if (type == 'direct_message_deleted') {
      final messageId = _eventInt(data['message_id']);
      if (messageId == null) return;
      setState(() => _removeMessage(messageId));
      return;
    }
    if (type == 'direct_read_updated') {
      final readerId = _eventInt(data['reader_id']);
      final cursor = _eventInt(data['last_read_message_id']);
      if (readerId == null || cursor == null) return;
      // 尚未解析当前用户 ID 时无法区分己方/对端回执，改由全量接口刷新已读状态；否则仅单调前进游标。
      if (_viewerId == null) {
        unawaited(_loadReadStatus());
      } else if (readerId == _viewerId) {
        if (cursor > _lastRead) setState(() => _lastRead = cursor);
      } else if (cursor > _peerRead) {
        setState(() => _peerRead = cursor);
      }
      return;
    }
    // 搜索筛选开启期间忽略其余实时推送，避免破坏当前搜索结果集。
    if (_filters.active) return;
    if (type == 'direct_message_updated') {
      final messageId = _eventInt(data['message_id']);
      if (messageId == null) return;
      // 若该消息正处于表情回应请求中，将刷新延后到回应完成后执行，避免旧快照覆盖回应结果。
      if (_reactionRequests.containsKey(messageId)) {
        _deferredUpdates.add(messageId);
      } else {
        unawaited(_refreshMessage(messageId));
      }
      return;
    }

    if (type != 'direct_message') return;
    // 严格校验实时消息载荷关键字段，防止不完整或已删除的消息进入渲染列表。
    final rawMessage = data['direct_message'];
    if (rawMessage is! Map<String, dynamic> ||
        _eventInt(rawMessage['conversation_id']) != widget.conversationId ||
        _eventInt(rawMessage['message_id']) == null ||
        rawMessage['content'] is! String ||
        rawMessage['created_at'] is! String ||
        rawMessage['is_deleted'] != false) {
      return;
    }
    final author = rawMessage['author'];
    if (author is! Map || _eventInt(author['user_id']) == null) return;

    try {
      final message = V2DirectMessage.fromJson(rawMessage);
      if (_deletedMessages.contains(message.messageId)) return;
      final atLatest =
          !_scrollController.hasClients || _scrollController.offset < 80;
      setState(() {
        _animateIds.add(message.messageId);
        _upsertMessage(message);
      });
      // 仅当用户当前停留在列表底部附近且页面可见时自动吸底，避免打断向上翻阅历史。
      if (atLatest && _visibleView) {
        WidgetsBinding.instance.addPostFrameCallback((_) => _scrollToBottom());
      }
    } catch (_) {
      // Ignore malformed realtime payloads.
    }
  }

  /// 若消息引用的目标已处于删除墓碑集中，剥离其 `replyTo` 防止展示失效引用预览。
  V2DirectMessage _withoutDeletedQuote(V2DirectMessage message) =>
      _deletedMessages.contains(message.replyTo?.messageId)
      ? message.withoutReply()
      : message;

  /// 将单条私聊消息合并写入倒序列表并同步记录到 `_liveDirectChanges`；
  /// `insert` 为 false 时仅就地更新已存在消息，不插入新条目。
  void _upsertMessage(V2DirectMessage message, {bool insert = true}) {
    if (_filters.active ||
        message.conversationId != widget.conversationId ||
        _deletedMessages.contains(message.messageId)) {
      return;
    }
    final index = _messages.indexWhere((m) => m.messageId == message.messageId);
    if (index < 0 && !insert) return;
    final refreshed = _withoutDeletedQuote(message);
    _liveDirectChanges?[message.messageId] = refreshed;
    if (index >= 0) {
      _messages[index] = refreshed;
    } else {
      // reverse:true list expects newest-first.
      _messages.insert(0, refreshed);
    }
  }

  /// 删除指定消息，记录删除墓碑并从当前列表其余消息中剥离对该消息的回复引用。
  void _removeMessage(int messageId) {
    _trackDeletion(messageId);
    _messages = _messages
        .where((item) => item.messageId != messageId)
        .map(_withoutDeletedQuote)
        .toList();
  }

  /// 登记消息删除墓碑并清理与之关联的全部在途请求、气泡键、曝光游标和待回复引用。
  void _trackDeletion(int messageId) {
    _deletedMessages.add(messageId);
    _liveDirectChanges?[messageId] = null;
    _messageFetches.remove(messageId)?.cancel();
    _reactionRequests.remove(messageId)?.cancel();
    _deferredUpdates.remove(messageId);
    _bubbleKeys.remove(messageId);
    if (_seenThrough == messageId) _seenThrough = 0;
    if (_replyTo?.messageId == messageId) _replyTo = null;
  }

  /// 在当前列表中查找指定 ID 且未被软删的可见消息。
  V2DirectMessage? _visibleMessage(int messageId) => _messages
      .where((item) => item.messageId == messageId && !item.isDeleted)
      .firstOrNull;

  /// 按消息 ID 补拉最新私聊消息详情（响应更新推送或延后刷新）；服务端返回 404 时同步按删除处理。
  Future<void> _refreshMessage(int messageId) async {
    final ownsPage = _binding.capture();
    if (!ownsPage() || _visibleMessage(messageId) == null) return;
    // 取消同一消息更早的补拉请求，仅保留最新一次令牌。
    _messageFetches.remove(messageId)?.cancel();
    final cancel = CancelToken();
    _messageFetches[messageId] = cancel;
    bool current() =>
        ownsPage() && identical(_messageFetches[messageId], cancel);
    try {
      final message = await ref
          .read(chatApiProvider)
          .getDirectMessage(
            conversationId: widget.conversationId,
            messageId: messageId,
            cancelToken: cancel,
          );
      if (current() && message.messageId == messageId && !message.isDeleted) {
        setState(() => _upsertMessage(message, insert: false));
      }
    } on ApiException catch (error) {
      if (current() && error.isNotFound) {
        setState(() => _removeMessage(messageId));
      }
    } catch (_) {
      // An unavailable optional update leaves the current visible history intact.
    } finally {
      if (current()) _messageFetches.remove(messageId);
    }
  }

  /// 切换指定私聊消息的表情回应；请求期间暂停并延后该消息的更新补拉以消除写回竞态。
  Future<void> _react(int messageId, String emoji) async {
    final ownsPage = _binding.capture();
    final message = _visibleMessage(messageId);
    if (!ownsPage() ||
        message == null ||
        _reactionRequests.containsKey(messageId)) {
      return;
    }
    // 取消在途单条补拉并记入 `_deferredUpdates`，待本次回应落定后再重新拉取最新态。
    final inFlight = _messageFetches.remove(messageId);
    if (inFlight != null) {
      inFlight.cancel();
      _deferredUpdates.add(messageId);
    }
    final cancel = CancelToken();
    setState(() => _reactionRequests[messageId] = cancel);
    bool current() =>
        ownsPage() && identical(_reactionRequests[messageId], cancel);
    try {
      final reacted = !message.reactions.any(
        (reaction) => reaction.emoji == emoji && reaction.reactedByMe,
      );
      final updated = await ref
          .read(chatApiProvider)
          .setDirectMessageReaction(
            conversationId: widget.conversationId,
            messageId: messageId,
            emoji: emoji,
            reacted: reacted,
            cancelToken: cancel,
          );
      if (current() && updated.messageId == messageId && !updated.isDeleted) {
        setState(() => _upsertMessage(updated, insert: false));
      }
    } catch (error) {
      if (current()) _showMessage(ErrorView.describe(context, error));
    } finally {
      if (current()) {
        setState(() => _reactionRequests.remove(messageId));
        if (_deferredUpdates.remove(messageId)) {
          unawaited(_refreshMessage(messageId));
        }
      }
    }
  }

  /// 当前私聊视图是否处于用户真实可视前台（已挂载、未开启搜索、顶层当前路由且 App 在前台）。
  bool get _visibleView {
    final state = WidgetsBinding.instance.lifecycleState;
    return mounted &&
        !_searchOpen &&
        ModalRoute.of(context)?.isCurrent == true &&
        (state == null || state == AppLifecycleState.resumed);
  }

  /// 根据前台可见性同步输入状态，并在恢复可见时触发曝光检测、离开前台时取消已读防抖定时器。
  void _updateVisibility() {
    final visible = _visibleView;
    _typing.setVisible(visible);
    if (visible) {
      _observeDisplayedMessages();
    } else {
      _readSyncTimer?.cancel();
      _readSyncTimer = null;
    }
  }

  /// 在下一帧渲染完成后测量实际落入可视区域内的消息气泡，推进 `_seenThrough` 并触发已读同步。
  void _observeDisplayedMessages() {
    if (_measureQueued || !_visibleView || _loading || _error != null) return;
    _measureQueued = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _measureQueued = false;
      if (!_visibleView || _loading || _error != null) return;
      // Measure the visible list once the loading dissolve has finished.
      // 骨架屏淡入过渡尚未完成时延后一帧重测，避免过渡期布局未稳定导致误判曝光。
      final viewportContext = _viewport.currentContext;
      final fade = viewportContext?.findAncestorWidgetOfExactType<FadeTransition>();
      if (fade?.opacity.status == AnimationStatus.forward) {
        _observeDisplayedMessages();
        return;
      }
      final bounds = _globalBounds(_viewport);
      if (bounds == null) return;
      // 扣除顶部透明 AppBar 与底部悬浮输入栏所占区域，计算列表净可见矩形。
      final viewport = Rect.fromLTRB(
        bounds.left,
        bounds.top +
            (_searchOpen
                ? 0
                : kToolbarHeight + MediaQuery.paddingOf(context).top),
        bounds.right,
        bounds.bottom - (_searchOpen ? 0 : _composerHeight),
      );
      if (viewport.isEmpty) return;
      for (final message in _messages) {
        if (message.isDeleted || message.messageId <= _seenThrough) continue;
        final bounds = _globalBounds(_bubbleKeys[message.messageId]);
        if (bounds != null && viewport.overlaps(bounds)) {
          _seenThrough = message.messageId;
        }
      }
      _scheduleReadSync();
    });
    WidgetsBinding.instance.ensureVisualUpdate();
  }

  /// 计算指定 `GlobalKey` 对应渲染盒在全局坐标系中的矩形边界，未挂载或无尺寸时返回 null。
  Rect? _globalBounds(GlobalKey? key) {
    final object = key?.currentContext?.findRenderObject();
    if (object is! RenderBox || !object.attached || !object.hasSize) {
      return null;
    }
    return object.localToGlobal(Offset.zero) & object.size;
  }

  /// 当服务端已读基线就绪且视口曝光游标领先于 `_lastRead` 时，防抖 250ms 串行提交已读游标。
  void _scheduleReadSync() {
    if (!_readReady ||
        _seenThrough <= _lastRead ||
        _readSyncTimer != null ||
        _readCommit != null ||
        !_visibleView ||
        _loading ||
        _error != null) {
      return;
    }
    final ownsPage = _binding.capture();
    _readSyncTimer = Timer(const Duration(milliseconds: 250), () async {
      _readSyncTimer = null;
      final through = _seenThrough;
      if (!ownsPage() ||
          !_visibleView ||
          _loading ||
          _error != null ||
          through <= _lastRead ||
          _visibleMessage(through) == null) {
        return;
      }
      final cancel = CancelToken();
      _readCommit = cancel;
      bool current() => ownsPage() && identical(_readCommit, cancel);
      var committed = false;
      try {
        final status = await ref
            .read(chatApiProvider)
            .setDirectReadStatus(
              conversationId: widget.conversationId,
              lastReadMessageId: through,
              cancelToken: cancel,
            );
        if (!current()) return;
        _applyReadStatus(status);
        committed = true;
      } catch (_) {
        // A display update or reconnection can retry without changing the visible history.
      } finally {
        if (current()) {
          _readCommit = null;
          // 提交期间若用户继续滚动曝光了更新的消息，则在本次提交成功后自动续调。
          if (committed) _scheduleReadSync();
        }
      }
    });
  }

  /// 并行刷新已读状态与最新一页消息；常态已有数据时以静默后台模式刷新避免闪烁骨架屏。
  void _reload() {
    unawaited(_loadReadStatus());
    unawaited(
      _load(background: !_filters.active && !_loading && _error == null),
    );
  }

  /// 打开私聊消息搜索面板，取消在途已读提交并重置本地曝光游标以暂停已读上报。
  void _openMessageSearch() {
    _readCommit?.cancel();
    _readCommit = null;
    _seenThrough = 0;
    setState(() => _searchOpen = true);
    _updateVisibility();
  }

  /// 加载私聊会话参与者列表（自己与对端），供搜索过滤面板按发送者筛选。
  Future<List<ChatSearchSender>> _loadSearchSenders() async {
    final current = _binding.capture();
    if (!current()) return [];
    final self = AppLocalizations.of(context).t('chat.search_self');
    final conversationId = widget.conversationId;
    final conversation = await ref
        .read(chatApiProvider)
        .getDirectConversation(conversationId);
    if (!current()) return [];
    final peer = conversation?.participant;
    final viewer = _viewerId;
    return [
      if (viewer != null) (id: viewer, name: self),
      if (peer != null && peer.userId > 0 && peer.userId != viewer)
        (
          id: peer.userId,
          name: peer.displayName.isEmpty ? peer.username : peer.displayName,
        ),
    ];
  }

  /// 应用消息搜索条件：取消单条刷新/回应在途请求，重置消息列表并重新从第 1 页查询。
  void _searchMessages(ChatMessageFilters filters) {
    for (final request in [
      ..._messageFetches.values,
      ..._reactionRequests.values,
    ]) {
      request.cancel();
    }
    _messageFetches.clear();
    _reactionRequests.clear();
    _deferredUpdates.clear();
    setState(() {
      _filters = filters;
      _messages = [];
      _hasNext = false;
    });
    unawaited(_load());
  }

  /// 关闭搜索面板并恢复无筛选的常态私聊消息流与前台可见性检测。
  void _closeMessageSearch() {
    setState(() => _searchOpen = false);
    _searchMessages(const ChatMessageFilters());
    _updateVisibility();
  }

  /// 拉取服务端双方已读游标基线，完成后解锁本地曝光已读上报。
  Future<void> _loadReadStatus() async {
    final ownsPage = _binding.capture();
    if (!ownsPage()) return;
    _readStatusRequest?.cancel();
    final cancel = CancelToken();
    _readStatusRequest = cancel;
    bool current() => ownsPage() && identical(_readStatusRequest, cancel);
    try {
      final status = await ref
          .read(chatApiProvider)
          .getDirectReadStatus(
            conversationId: widget.conversationId,
            cancelToken: cancel,
          );
      if (current()) _applyReadStatus(status);
    } catch (_) {
      // Legacy servers or temporary failures can still display the conversation.
    } finally {
      if (current()) {
        _readStatusRequest = null;
        _scheduleReadSync();
      }
    }
  }

  /// 单调合并服务端返回的己方与对端已读游标，并置 `_readReady = true`。
  void _applyReadStatus(V2DirectReadStatus status) {
    if (status.conversationId != widget.conversationId) return;
    setState(() {
      _readReady = true;
      final own = status.lastReadMessageId ?? 0;
      final peer = status.participantLastReadMessageId ?? 0;
      if (own > _lastRead) _lastRead = own;
      if (peer > _peerRead) _peerRead = peer;
    });
  }

  /// 拉取私聊第 1 页消息；`background` 为 true 时保留已翻出的更早历史并静默合并最新窗口。
  Future<void> _load({bool background = false}) async {
    final ownsPage = _binding.capture();
    if (!ownsPage()) return;
    if (!background) unawaited(_loadViewer(ownsPage));
    // 递增修订号，作废此前尚未返回的加载或翻页请求。
    final revision = ++_readRevision;
    final filters = _filters;
    final changes = <int, V2DirectMessage?>{};
    _liveDirectChanges = changes;
    _loadingLatest = true;
    bool current() => ownsPage() && revision == _readRevision;
    if (!background || _loadingOlder) {
      setState(() {
        _loadingOlder = false;
        if (!background) {
          _loading = true;
          _error = null;
        }
      });
    }
    try {
      // 显式传 `markRead: false`，由视口几何曝光检测精确控制已读上报时机。
      final page = await ref
          .read(chatApiProvider)
          .listDirectMessages(
            conversationId: widget.conversationId,
            page: 1,
            size: 20,
            markRead: false,
            search: filters.query,
            senderId: filters.senderId,
            startAt: filters.startAt,
            endAt: filters.endAt,
          );
      if (!current()) return;
      setState(() {
        final oldestRefreshed = page.items.firstOrNull;
        // 后台刷新时仅保留比本页最旧消息更早的既有历史，最新窗口由服务端最新页全量覆盖。
        final byId = {
          if (background && page.hasNext && oldestRefreshed != null)
            for (final message in _messages)
              if (_newestFirst(message, oldestRefreshed) > 0)
                message.messageId: message,
          for (final message in page.items) message.messageId: message,
        };
        // 重放拉取在途期间抵达的实时新增、更新与删除墓碑。
        for (final entry in changes.entries) {
          final message = entry.value;
          if (message == null) {
            byId.remove(entry.key);
          } else {
            byId[entry.key] = message;
          }
        }
        // 后台刷新窗口中原本存在但已从服务端消失的消息，按删除墓碑处理以同步清理引用。
        if (background) {
          for (final message in _messages) {
            if (!byId.containsKey(message.messageId)) {
              _trackDeletion(message.messageId);
            }
          }
        }
        _messages =
            byId.values
                .where(
                  (message) => !_deletedMessages.contains(message.messageId),
                )
                .map(_withoutDeletedQuote)
                .toList()
              ..sort(_newestFirst);
        if (!background || _page == 1 || !page.hasNext) {
          _page = 1;
          _hasNext = page.hasNext;
        }
        _loading = false;
      });
    } catch (e) {
      if (!current() || background) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    } finally {
      if (identical(_liveDirectChanges, changes)) _liveDirectChanges = null;
      if (current()) {
        _loadingLatest = false;
        _scheduleReadSync();
      }
    }
  }

  /// 倒序列表比较器：按创建时间降序排列，时间戳相同时按 `messageId` 降序兜底。
  int _newestFirst(V2DirectMessage left, V2DirectMessage right) {
    final leftTime =
        DateTime.tryParse(left.createdAt)?.millisecondsSinceEpoch ?? 0;
    final rightTime =
        DateTime.tryParse(right.createdAt)?.millisecondsSinceEpoch ?? 0;
    final byTime = rightTime.compareTo(leftTime);
    return byTime == 0 ? right.messageId.compareTo(left.messageId) : byTime;
  }

  /// 从本地访问令牌解析当前登录用户 ID，用于判定消息归属、删除权限与已读回执归属。
  Future<void> _loadViewer(bool Function() current) async {
    try {
      final pair = await ref.read(tokenStoreProvider).read();
      final userId = pair == null
          ? null
          : realtimeUserIdFromAccessToken(pair.accessToken);
      if (current() && _viewerId != userId) setState(() => _viewerId = userId);
    } catch (_) {
      // The backend still authenticates every request. Keep actions hidden if ownership is unknown.
      if (current() && _viewerId != null) setState(() => _viewerId = null);
    }
  }

  /// 判断当前用户是否具备删除指定私聊消息的前端展示权限。
  bool _canDelete(V2DirectMessage message) =>
      message.conversationId == widget.conversationId &&
      message.author.userId == _viewerId &&
      message.canDelete &&
      !message.isDeleted;

  /// 弹出二次确认对话框后删除己方私聊消息，期间以 `_deletingMessageId` 防止并发重复删除。
  Future<void> _deleteDirectMessage(V2DirectMessage message) async {
    final current = _binding.capture();
    if (!current() || !_canDelete(message) || _deletingMessageId != null) {
      return;
    }
    setState(() => _deletingMessageId = message.messageId);
    final l10n = AppLocalizations.of(context);
    try {
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
          title: Text(l10n.t('chat.delete_message')),
          content: Text(l10n.t('chat.delete_direct_message_body')),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(context).pop(false),
              child: Text(l10n.t('common.cancel')),
            ),
            FilledButton(
              key: const Key('dm-delete-confirm-button'),
              onPressed: () => Navigator.of(context).pop(true),
              child: Text(l10n.t('common.delete')),
            ),
          ],
        ),
      );
      if (confirmed != true || !current() || !_canDelete(message)) return;
      await ref
          .read(chatApiProvider)
          .deleteDirectMessage(
            conversationId: message.conversationId,
            messageId: message.messageId,
          );
      if (!current()) return;
      setState(() => _removeMessage(message.messageId));
    } catch (error) {
      if (current()) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(ErrorView.describe(context, error))),
        );
      }
    } finally {
      if (current()) setState(() => _deletingMessageId = null);
    }
  }

  /// 按递增页码拉取更早的私聊历史，校验页码一致性后过滤重复与墓碑并追加到倒序列表末尾。
  Future<void> _loadOlder() async {
    if (_loading || _loadingLatest || _loadingOlder || !_hasNext) return;
    final ownsPage = _binding.capture();
    if (!ownsPage()) return;
    final revision = _readRevision;
    final filters = _filters;
    bool current() => ownsPage() && revision == _readRevision;
    final changes = <int, V2DirectMessage?>{};
    _liveDirectChanges = changes;
    setState(() => _loadingOlder = true);
    final nextPage = _page + 1;
    try {
      // Page-based history only — server has no reliable `before` cursor.
      final page = await ref
          .read(chatApiProvider)
          .listDirectMessages(
            conversationId: widget.conversationId,
            page: nextPage,
            size: 20,
            markRead: false,
            search: filters.query,
            senderId: filters.senderId,
            startAt: filters.startAt,
            endAt: filters.endAt,
          );
      if (!current()) return;
      // 校验服务端返回的页码与请求一致，避免后端越界回退导致重复拼接历史页。
      if (page.page != nextPage) {
        throw const FormatException('Unexpected direct history page');
      }
      final existing = _messages.map((m) => m.messageId).toSet();
      final older = page.items.reversed
          .where(
            (m) =>
                !existing.contains(m.messageId) &&
                !_deletedMessages.contains(m.messageId) &&
                !(changes.containsKey(m.messageId) &&
                    changes[m.messageId] == null),
          )
          .map(_withoutDeletedQuote)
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
      if (identical(_liveDirectChanges, changes)) _liveDirectChanges = null;
      if (current()) _scheduleReadSync();
    }
  }

  /// 引用消息跳转定位请求序号，用于取消被新点击取代的翻页回溯。
  int _quoteRequest = 0;

  /// 点击回复引用条时自动向上翻页查找目标私聊消息并滚动高亮展示。
  void _revealQuote(int id) {
    final request = ++_quoteRequest;
    final scope = _binding.capture();
    final revision = _readRevision;
    unawaited(revealChatQuote(id: id, scroll: _scrollController, keys: _bubbleKeys,
      ids: () => [for (final message in _messages) message.messageId],
      loadOlder: _loadOlder, hasOlder: () => _hasNext && !_loadingOlder,
      current: () => scope() && request == _quoteRequest && revision == _readRevision));
  }

  /// 将倒序私聊列表平滑滚动至最新消息处（偏移量 0）。
  void _scrollToBottom() {
    if (!_scrollController.hasClients) return;
    _scrollController.animateTo(
      0,
      duration: const Duration(milliseconds: 200),
      curve: Curves.easeOut,
    );
  }

  /// 在当前页面底部展示文本 SnackBar 提示。
  void _showMessage(String text) =>
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));

  /// 打开系统文件选择器选取私聊附件，校验数量上限（`directMessageMaxMedia`）、单文件大小与非空性。
  Future<void> _pickAttachments() async {
    final current = _binding.capture();
    if (!current() || _sending || _pickingAttachment) return;
    setState(() => _pickingAttachment = true);
    try {
      final picked = await FilePicker.platform.pickFiles(
        allowMultiple: true,
        withData: false,
        withReadStream: kIsWeb,
      );
      if (!current() || picked == null) return;
      final l10n = AppLocalizations.of(context);
      if (_attachments.length + picked.files.length > directMessageMaxMedia) {
        _showMessage(l10n.t('chat.attachment_count'));
      } else if (picked.files.any(
        (file) => file.size > chatAttachmentMaxBytes,
      )) {
        _showMessage(l10n.t('compose.media_size'));
      } else if (picked.files.any((file) => file.size <= 0)) {
        _showMessage(l10n.t('chat.attachment_empty'));
      } else {
        setState(() => _attachments.addAll(picked.files));
      }
    } catch (error) {
      if (current()) _showMessage(ErrorView.describe(context, error));
    } finally {
      if (current()) setState(() => _pickingAttachment = false);
    }
  }

  /// 顺序上传私聊附件并复用 `_uploadedAttachments` 缓存，同时强制校验回执包含私有访问路径。
  Future<List<int>?> _uploadAttachments(
    bool Function() current,
    CancelToken cancel,
  ) async {
    if (_attachments.isEmpty) return const [];
    final api = ref.read(mediaApiProvider);
    final ids = <int>[];
    for (final file in List.of(_attachments)) {
      if (!current()) return null;
      if (_uploadedAttachments[file] case final uploaded?) {
        ids.add(uploaded);
        continue;
      }
      try {
        final asset = await uploadChatAttachment(api, file, cancel);
        if (!current()) return null;
        // 私聊附件必须返回受鉴权的私有内容路由，防止误走公开媒体通道泄露隐私。
        if (asset.privateContentPath == null) {
          throw const FormatException('Invalid private attachment receipt');
        }
        _uploadedAttachments[file] = asset.mediaId;
        ids.add(asset.mediaId);
      } catch (_) {
        if (!current()) return null;
        if (file.bytes != null || file.readStream == null) rethrow;
        // Web 端只读流失败后无法二次消费，移除该附件并提示用户重新选择。
        setState(() => _attachments.remove(file));
        _showMessage(
          '${file.name}: ${AppLocalizations.of(context).t('chat.attachment_reselect')}',
        );
        return null;
      }
    }
    return ids;
  }

  /// 发送私聊消息：校验正文长度，上传私有附件并二次核对被回复消息未删除，成功后合并消息并清理草稿。
  Future<void> _send() async {
    final draft = _composer.text;
    final text = draft.trim();
    if ((text.isEmpty && _attachments.isEmpty) ||
        _sending ||
        _pickingAttachment) {
      return;
    }
    final current = _binding.capture();
    if (!current()) return;
    if (!validDirectMessageContent(text)) {
      _showMessage(AppLocalizations.of(context).t('chat.dm.content_size'));
      return;
    }
    final replyId = _replyTo?.messageId;
    _typing.stop();
    final cancel = CancelToken();
    _sendRequest = cancel;
    setState(() => _sending = true);
    try {
      final ids = await _uploadAttachments(current, cancel);
      if (!current() || ids == null) return;
      // 附件上传耗时期间若目标回复消息已被撤回/删除，中止发送以免产生失效引用。
      if (_deletedMessages.contains(replyId)) {
        _showMessage(AppLocalizations.of(context).t('chat.deleted_message'));
        return;
      }
      final message = await ref
          .read(chatApiProvider)
          .sendDirectMessage(
            conversationId: widget.conversationId,
            content: text,
            mediaIds: ids,
            replyToMessageId: replyId,
            cancelToken: cancel,
          );
      if (!current()) return;
      setState(() {
        _animateIds.add(message.messageId);
        _upsertMessage(message);
        // 仅当发送期间用户未继续编辑输入框文本时才清空，避免误删新输入内容。
        if (_composer.text == draft) _composer.clear();
        _attachments.clear();
        _uploadedAttachments.clear();
        _replyTo = null;
      });
      WidgetsBinding.instance.addPostFrameCallback((_) => _scrollToBottom());
    } catch (e) {
      if (current()) _showMessage(ErrorView.describe(context, e));
    } finally {
      if (current()) {
        _sendRequest = null;
        setState(() => _sending = false);
      }
    }
  }

  /// 将 ISO-8601 时间字符串格式化为本地 24 小时制 `HH:mm`。
  String _formatTime(String iso) {
    final dt = DateTime.tryParse(iso);
    if (dt == null) return iso;
    return DateFormat.Hm().format(dt.toLocal());
  }

  /// 提取消息时间对应的本地自然日（零点 `DateTime`），用于日期分隔分组比较。
  DateTime? _calendarDay(String iso) {
    final dt = DateTime.tryParse(iso)?.toLocal();
    if (dt == null) return null;
    return DateTime(dt.year, dt.month, dt.day);
  }

  /// 判断两条私聊消息的时间间隔是否在 5 分钟（300,000 毫秒）以内，用于连续气泡折叠。
  bool _withinFiveMinutes(V2DirectMessage a, V2DirectMessage b) {
    final da = DateTime.tryParse(a.createdAt);
    final db = DateTime.tryParse(b.createdAt);
    if (da == null || db == null) return false;
    return da.difference(db).inMilliseconds.abs() <= 300000;
  }

  /// 格式化日期分隔胶囊文案：今天、昨天，其余日期按当前区域格式化为月日。
  String _formatDayLabel(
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

  /// 生成顶栏标题：优先使用外部传入的对端会话名，否则回退为本地化默认“对话”文案。
  String get _appBarTitle {
    final title = widget.title?.trim();
    if (title != null && title.isNotEmpty) return title;
    return AppLocalizations.of(context).t('chat.conversation');
  }

  /// 构建底部悬浮输入区：依次包含远端输入指示器、待回复预览条、待发附件芯片条、
  /// 附件选择按钮、自适应多行文本框与带缩放反馈的发送按钮。
  Widget _buildComposer(AppLocalizations l10n, ThemeData theme) {
    final scheme = theme.colorScheme;
    final busy = _sending || _pickingAttachment;
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        // 对端正在输入时展示三点跳动提示。
        if (_typing.hasRemoteTyping)
          Padding(
            padding: const EdgeInsets.only(left: 10, bottom: 6),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                _TypingDots(color: scheme.primary),
                const SizedBox(width: 6),
                Text(
                  l10n.t('chat.dm.typing'),
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: scheme.onSurfaceVariant,
                  ),
                ),
              ],
            ),
          ),
        // 已选定回复目标时展示引用摘要（无正文时回退展示首个附件文件名）与取消按钮。
        if (_replyTo case final reply?)
          Padding(
            padding: const EdgeInsets.only(bottom: 6),
            child: Row(
              children: [
                Expanded(
                  child: ChatReplyQuote(
                    replyTo: V2ChatMessageReply(
                      messageId: reply.messageId,
                      authorName: reply.author.displayName.isEmpty
                          ? reply.author.username
                          : reply.author.displayName,
                      content: reply.content.isEmpty
                          ? reply.media.firstOrNull?.fileName ?? ''
                          : reply.content,
                    ),
                  ),
                ),
                IconButton(
                  tooltip: l10n.t('chat.dm.cancel_reply'),
                  onPressed: busy
                      ? null
                      : () => setState(() => _replyTo = null),
                  icon: const Icon(Icons.close, size: 18),
                ),
              ],
            ),
          ),
        // 待发附件非空时渲染横向滚动的移除芯片列表，移除时同步清理已上传缓存映射。
        if (_attachments.isNotEmpty)
          SizedBox(
            height: 48,
            child: ListView.separated(
              scrollDirection: Axis.horizontal,
              itemCount: _attachments.length,
              separatorBuilder: (_, _) => const SizedBox(width: 6),
              itemBuilder: (_, index) {
                final file = _attachments[index];
                return Center(
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(maxWidth: 224),
                    child: InputChip(
                      label: Text(
                        file.name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                      onDeleted: busy
                          ? null
                          : () => setState(() {
                              _attachments.remove(file);
                              _uploadedAttachments.remove(file);
                            }),
                    ),
                  ),
                );
              },
            ),
          ),
        Row(
          crossAxisAlignment: CrossAxisAlignment.end,
          children: [
            IconButton(
              key: const Key('dm-attach-button'),
              tooltip: l10n.t('chat.upload_attachment'),
              color: scheme.onSurfaceVariant,
              icon: const Icon(Icons.attach_file_rounded),
              onPressed: busy || _attachments.length >= directMessageMaxMedia
                  ? null
                  : _pickAttachments,
            ),
            Expanded(
              child: Container(
                decoration: BoxDecoration(
                  color: SocialColors.of(context).surfaceSubtle,
                  borderRadius: BorderRadius.circular(AppRadius.tile),
                ),
                padding: const EdgeInsets.symmetric(horizontal: 14),
                child: TextField(
                  key: const Key('dm-composer-field'),
                  controller: _composer,
                  maxLines: 5,
                  minLines: 1,
                  textInputAction: TextInputAction.send,
                  onChanged: (text) =>
                      setState(() => _typing.input(text.trim().isNotEmpty)),
                  onSubmitted: (_) => _send(),
                  decoration: InputDecoration(
                    hintText: l10n.t('chat.message_hint'),
                    border: InputBorder.none,
                    enabledBorder: InputBorder.none,
                    focusedBorder: InputBorder.none,
                    isDense: true,
                    filled: false,
                    contentPadding: const EdgeInsets.symmetric(vertical: 10),
                  ),
                ),
              ),
            ),
            const SizedBox(width: 6),
            ValueListenableBuilder<TextEditingValue>(
              valueListenable: _composer,
              builder: (context, value, _) {
                final hasContent =
                    value.text.trim().isNotEmpty || _attachments.isNotEmpty;
                return AnimatedScale(
                  scale: hasContent ? 1.0 : 0.92,
                  duration: AppMotion.resolve(context, const Duration(milliseconds: 480)),
                  curve: const LiquidSnapCurve(),
                  child: IconButton.filled(
                    key: const Key('dm-send-button'),
                    tooltip: l10n.t('chat.dm.send'),
                    style: IconButton.styleFrom(
                      disabledBackgroundColor: scheme.surfaceContainerHigh,
                      disabledForegroundColor: scheme.onSurfaceVariant,
                    ),
                    icon: _sending
                        ? SizedBox.square(
                            dimension: 18,
                            child: CircularProgressIndicator(
                              strokeWidth: 2,
                              color: scheme.onSurfaceVariant,
                            ),
                          )
                        : const Icon(Icons.send_rounded, size: 19),
                    onPressed: busy || !hasContent ? null : _send,
                  ),
                );
              },
            ),
          ],
        ),
      ],
    );
  }

  /// 构建私聊页面主视图：调度帧后视口曝光检测，计算最新已读回执气泡，渲染顶栏（含通话与搜索）、
  /// 可选搜索面板、倒序消息流与底部测量高度的悬浮玻璃输入栏。
  @override
  Widget build(BuildContext context) {
    _observeDisplayedMessages();
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final topInset = kToolbarHeight + MediaQuery.paddingOf(context).top;
    // 在己方未删消息中寻找不超过 `_peerRead` 的最大 ID，仅在该条气泡展示“已读”标记以减少视觉噪音。
    final receipt = _messages.fold(
      0,
      (highest, message) =>
          !message.isDeleted &&
              message.author.userId == _viewerId &&
              message.messageId <= _peerRead &&
              message.messageId > highest
          ? message.messageId
          : highest,
    );
    return Scaffold(
      extendBodyBehindAppBar: true,
      appBar: LiquidGlassAppBar(
        automaticallyImplyLeading: !widget.embedded,
        leading: widget.embedded
            ? null
            : const SafeBackButton(fallbackRoute: '/chat'),
        title: Text(_appBarTitle),
        actions: [
          // 音视频通话入口，附带页面挂载、会话绑定及顶层路由校验以防止切换会话后误拨号。
          CallMenu(
            key: const Key('dm-call-menu'),
            onSelected: (mode) {
              final current = _binding.capture();
              unawaited(
                ref
                    .read(callControllerProvider)
                    .start(
                      conversationId: widget.conversationId,
                      mode: mode,
                      peerName: widget.title,
                      current: () =>
                          mounted &&
                          current() &&
                          ModalRoute.isCurrentOf(context) == true,
                    ),
              );
            },
          ),
          IconButton(
            key: const Key('dm-search-toggle'),
            tooltip: l10n.t(
              _searchOpen ? 'common.close' : 'chat.dm.search_messages',
            ),
            onPressed:
                _sending || _pickingAttachment || _deletingMessageId != null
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
                        inputKey: const Key('dm-search-input'),
                        title: l10n.t('chat.dm.search_messages'),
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
                        ? ErrorView(error: _error!, onRetry: _reload)
                        : _messages.isEmpty && !_hasNext
                        ? EmptyView(
                            message: l10n.t(
                              _filters.active
                                  ? 'chat.search_empty'
                                  : 'chat.dm.empty',
                            ),
                          )
                        : LayoutBuilder(
                            builder: (context, constraints) {
                              final maxBubbleWidth = math.min(
                                constraints.maxWidth * 0.72,
                                460.0,
                              );
                              return ListView.builder(
                                key: _viewport,
                                controller: _scrollController,
                                reverse: true,
                                padding: EdgeInsets.fromLTRB(
                                  12,
                                  _searchOpen ? 12 : topInset + 12,
                                  12,
                                  _searchOpen ? 12 : _composerHeight + 12,
                                ),
                                itemCount:
                                    _messages.length + (_hasNext ? 1 : 0),
                                itemBuilder: (_, i) {
                                  if (i == _messages.length) {
                                    // 倒序列表最末一项作为视觉顶部手动翻页兜底入口。
                                    return TextButton(
                                      onPressed: _loadingOlder
                                          ? null
                                          : _loadOlder,
                                      child: Text(l10n.t('chat.dm.load_older')),
                                    );
                                  }
                                  final message = _messages[i];
                                  // 列表采用 reverse: true（索引 0 最新），i+1 为更早的前一条，i-1 为更新的后一条。
                                  final prev = i + 1 < _messages.length
                                      ? _messages[i + 1]
                                      : null;
                                  final next = i - 1 >= 0
                                      ? _messages[i - 1]
                                      : null;
                                  final day = _calendarDay(message.createdAt);
                                  final prevDay = prev == null
                                      ? null
                                      : _calendarDay(prev.createdAt);
                                  // 与上一条消息跨自然日时在气泡上方插入日期分隔胶囊。
                                  final showDatePill =
                                      day != null && day != prevDay;
                                  // 同自然日 5 分钟内同作者连续未删消息折叠头像/昵称并收紧相邻圆角。
                                  final samePrev =
                                      prev != null &&
                                      !message.isDeleted &&
                                      !prev.isDeleted &&
                                      prev.author.userId ==
                                          message.author.userId &&
                                      day == prevDay &&
                                      _withinFiveMinutes(prev, message);
                                  final sameNext =
                                      next != null &&
                                      !message.isDeleted &&
                                      !next.isDeleted &&
                                      next.author.userId ==
                                          message.author.userId &&
                                      _calendarDay(next.createdAt) == day &&
                                      _withinFiveMinutes(message, next);
                                  final bubble = _MessageBubble(
                                    key: ValueKey(message.messageId),
                                    revealQuote: _revealQuote,
                                    motionKey: _bubbleKeys.putIfAbsent(
                                      message.messageId,
                                      GlobalKey.new,
                                    ),
                                    message: message,
                                    formatTime: _formatTime,
                                    isSelf: message.author.userId == _viewerId,
                                    samePrev: samePrev,
                                    sameNext: sameNext,
                                    maxWidth: maxBubbleWidth,
                                    animateEntrance: _animateIds.remove(
                                      message.messageId,
                                    ),
                                    showReadReceipt:
                                        message.messageId == receipt,
                                    onReply:
                                        _searchOpen ||
                                            message.isDeleted ||
                                            _sending
                                        ? null
                                        : () {
                                            if (_binding.capture()() &&
                                                _visibleMessage(
                                                      message.messageId,
                                                    ) !=
                                                    null) {
                                              setState(
                                                () => _replyTo = message,
                                              );
                                            }
                                          },
                                    onReact:
                                        _searchOpen ||
                                            message.isDeleted ||
                                            _reactionRequests.containsKey(
                                              message.messageId,
                                            )
                                        ? null
                                        : (emoji) => unawaited(
                                            _react(message.messageId, emoji),
                                          ),
                                    onDelete:
                                        !_searchOpen &&
                                            _canDelete(message) &&
                                            _deletingMessageId == null
                                        ? () => unawaited(
                                            _deleteDirectMessage(message),
                                          )
                                        : null,
                                  );
                                  if (!showDatePill) return bubble;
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
                                            _formatDayLabel(context, l10n, day),
                                            style: theme.textTheme.labelSmall
                                                ?.copyWith(
                                                  color:
                                                      scheme.onSurfaceVariant,
                                                  fontWeight: FontWeight.w600,
                                                ),
                                          ),
                                        ),
                                      ),
                                      bubble,
                                    ],
                                  );
                                },
                              );
                            },
                          )),
                  ),
                ],
              ),
              // 非搜索态在底部叠加悬浮玻璃输入栏，实时测量高度以同步列表底部留白与视口曝光检测区域。
              if (!_searchOpen)
                Align(
                  alignment: Alignment.bottomCenter,
                  child: measureGlassOverlay(
                    SafeArea(
                      top: false,
                      child: LiquidGlassSurface(
                        preset: LiquidGlassPreset.floatingIsland,
                        borderRadius: BorderRadius.circular(AppRadius.canvas),
                        margin: const EdgeInsets.fromLTRB(10, 8, 10, 10),
                        padding: const EdgeInsets.all(8),
                        child: _buildComposer(l10n, theme),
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

/// 私聊输入栏上方的三点正弦波弹跳输入中指示器，遵循系统减动效与 `TickerMode` 设置。
class _TypingDots extends StatefulWidget {
  const _TypingDots({required this.color});

  /// 圆点填充色。
  final Color color;

  @override
  State<_TypingDots> createState() => _TypingDotsState();
}

/// `_TypingDots` 的动画状态类，按需启停循环控制器并在减动效模式下退化为静态圆点。
class _TypingDotsState extends State<_TypingDots>
    with TickerProviderStateMixin {
  AnimationController? _controller;

  /// 根据 `TickerMode` 与系统减动效开关动态创建或销毁 `AnimationController`。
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
                  // 三个圆点按 0.16 相位差错开，以正半周正弦波驱动垂直弹跳与透明度渐变。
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

/// 单条私聊消息气泡组件：承载分组圆角、对端头像占位、回复引用跳转、正文/删除占位、
/// 链接预览、受鉴权私有附件列表、表情回应胶囊、发送时间、已读回执、快捷操作与入场动效。
class _MessageBubble extends StatelessWidget {
  const _MessageBubble({
    super.key,
    required this.message,
    required this.revealQuote,
    required this.formatTime,
    required this.isSelf,
    required this.samePrev,
    required this.sameNext,
    required this.maxWidth,
    required this.motionKey,
    required this.animateEntrance,
    required this.showReadReceipt,
    this.onDelete,
    this.onReply,
    this.onReact,
  });

  /// 待渲染的私聊消息实体。
  final V2DirectMessage message;

  /// 点击引用预览条后滚动定位原消息的回调。
  final ValueChanged<int> revealQuote;

  /// 将消息创建时间格式化为展示文案的函数。
  final String Function(String) formatTime;

  /// 是否己方消息以及与前后相邻消息同组折叠标志。
  final bool isSelf;
  final bool samePrev;
  final bool sameNext;

  /// 气泡最大宽度上限。
  final double maxWidth;

  /// 绑定到 `ChatMessageMotion` 的全局键，供视口曝光检测与引用定位共用。
  final GlobalKey motionKey;

  /// 是否播放新到达/刚发送消息的入场动效。
  final bool animateEntrance;

  /// 是否在该消息底部显示“已读”回执（仅己方被对方读到的最新一条消息为 true）。
  final bool showReadReceipt;

  /// 删除、回复与表情回应回调；不可用（如搜索态、已删除或请求进行中）时为 null。
  final VoidCallback? onDelete;
  final VoidCallback? onReply;
  final ValueChanged<String>? onReact;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final isDark = theme.brightness == Brightness.dark;
    final l10n = AppLocalizations.of(context);
    // 深色模式下己方气泡以低透明主色叠合卡片底色保证对比舒适度，浅色模式下采用主题主色。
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
    final secondaryColor = isSelf
        ? (isDark
              ? scheme.onSurfaceVariant
              : scheme.onPrimary.withValues(alpha: 0.78))
        : scheme.onSurfaceVariant;
    final displayName = message.author.displayName.isEmpty
        ? message.author.username
        : message.author.displayName;
    // 相邻连续消息收紧同侧顶部圆角（4px），使连续发言在视觉上成簇呈现。
    final radius = BorderRadius.only(
      topLeft: Radius.circular(isSelf ? 18 : (samePrev ? 4 : 18)),
      topRight: Radius.circular(isSelf ? (samePrev ? 4 : 18) : 18),
      bottomLeft: Radius.circular(isSelf ? 18 : 4),
      bottomRight: Radius.circular(isSelf ? 4 : 18),
    );
    final child = Align(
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
                      if (!isSelf &&
                          !samePrev &&
                          message.author.displayName.isNotEmpty)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 3),
                          child: Text(
                            message.author.displayName,
                            style: theme.textTheme.bodySmall?.copyWith(
                              color: theme.colorScheme.primary,
                              fontWeight: FontWeight.w700,
                            ),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                      if (!message.isDeleted && message.replyTo != null) ...[
                        ChatReplyQuote(replyTo: message.replyTo!, onTap: () => revealQuote(message.replyTo!.messageId)),
                        const SizedBox(height: 6),
                      ],
                      if (message.isDeleted ||
                          message.content.isNotEmpty ||
                          message.media.isEmpty)
                        Text(
                          message.isDeleted
                              ? AppLocalizations.of(
                                  context,
                                ).t('chat.deleted_message')
                              : message.content.isEmpty
                              ? '…'
                              : message.content,
                          style: theme.textTheme.bodyMedium?.copyWith(
                            color: textColor,
                            fontStyle:
                                message.isDeleted || message.content.isEmpty
                                ? FontStyle.italic
                                : null,
                          ),
                        ),
                      if (!message.isDeleted)
                        ContentLinkPreview(content: message.content),
                      // 私聊附件统一走 `PrivateAttachmentButton` 受鉴权访问，防止私有媒体直接暴露公网 URL。
                      if (!message.isDeleted && message.media.isNotEmpty)
                        Wrap(
                          spacing: 6,
                          runSpacing: 4,
                          children: [
                            for (final asset in message.media)
                              ConstrainedBox(
                                constraints: const BoxConstraints(
                                  maxWidth: 220,
                                ),
                                child: PrivateAttachmentButton(
                                  key: ValueKey(asset.mediaId),
                                  asset: asset,
                                ),
                              ),
                          ],
                        ),
                      if (!message.isDeleted && message.reactions.isNotEmpty)
                        Wrap(
                          spacing: 6,
                          children: [
                            for (final reaction in message.reactions)
                              ChatReactionChip(
                                key: ValueKey(
                                  'dm-reaction-${message.messageId}-${reaction.emoji}',
                                ),
                                reaction: reaction,
                                onPressed: onReact == null
                                    ? null
                                    : () => onReact!(reaction.emoji),
                              ),
                          ],
                        ),
                      Wrap(
                        crossAxisAlignment: WrapCrossAlignment.center,
                        children: [
                          Text(
                            formatTime(message.createdAt),
                            style: theme.textTheme.bodySmall?.copyWith(
                              color: secondaryColor,
                              fontSize: 11,
                            ),
                          ),
                          if (showReadReceipt)
                            Padding(
                              padding: const EdgeInsetsDirectional.only(
                                start: 6,
                              ),
                              child: Text(
                                l10n.t('chat.dm.read'),
                                key: ValueKey('dm-read-${message.messageId}'),
                                style: theme.textTheme.bodySmall?.copyWith(
                                  color: secondaryColor,
                                ),
                              ),
                            ),
                          if (!message.isDeleted) ...[
                            IconButton(
                              key: ValueKey('dm-reply-${message.messageId}'),
                              tooltip: l10n.t('chat.reply'),
                              visualDensity: VisualDensity.compact,
                              onPressed: onReply,
                              icon: Icon(
                                Icons.reply_rounded,
                                size: 18,
                                color: secondaryColor,
                              ),
                            ),
                            PopupMenuButton<String>(
                              key: ValueKey(
                                'dm-reaction-menu-${message.messageId}',
                              ),
                              tooltip: l10n.t('chat.dm.react'),
                              enabled: onReact != null,
                              onSelected: onReact,
                              icon: Icon(
                                Icons.add_reaction_outlined,
                                size: 18,
                                color: secondaryColor,
                              ),
                              itemBuilder: (_) => [
                                for (final emoji in const [
                                  '👍',
                                  '❤️',
                                  '😂',
                                  '🎉',
                                  '😮',
                                  '😢',
                                ])
                                  PopupMenuItem(
                                    value: emoji,
                                    child: Text(emoji),
                                  ),
                              ],
                            ),
                          ],
                        ],
                      ),
                    ],
                  ),
                ),
              ),
              if (onDelete != null)
                IconButton(
                  key: ValueKey('dm-delete-${message.messageId}'),
                  tooltip: AppLocalizations.of(
                    context,
                  ).t('chat.delete_message'),
                  onPressed: onDelete,
                  icon: const Icon(Icons.delete_outline, size: 18),
                ),
              if (isSelf) const SizedBox(width: 4),
            ],
          ),
        ),
      ),
    );
    // 外层包裹 `ChatMessageMotion`，提供入场动效、高亮定位目标及长按/快捷操作菜单。
    return ChatMessageMotion(key: motionKey, enter: animateEntrance, actions: [
      (icon: Icons.reply_rounded, label: l10n.t('chat.reply'), run: onReply),
      (icon: Icons.thumb_up_outlined, label: '👍', run: onReact == null ? null : () => onReact!('👍')),
      (icon: Icons.delete_outline, label: l10n.t('chat.delete_message'), run: onDelete),
    ], child: child);
  }
}
