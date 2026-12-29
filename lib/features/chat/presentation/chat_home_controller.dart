part of 'chat_home_screen.dart';

abstract class _ChatHomeController extends ConsumerState<ChatHomeScreen>
    with TickerProviderStateMixin {
  late final TabController _tabController;
  late final ChatRealtimeBinding _realtime;
  Timer? _conversationRefresh;
  int _homeRequest = 0;
  int _conversationRequest = 0;
  bool _groupPickerOpen = false;
  final _channelMutes = <int, ({int groupId, Future<bool> receipt})>{};
  List<V2DirectConversation> _conversations = [];
  int _conversationPage = 1, _requestedConversationPage = 1;
  bool _hasMoreConversations = false, _loadingConversationPage = false;
  Object? _conversationError;
  List<V2ChatGroup> _groups = [];
  int _groupPage = 1;
  bool _hasMoreGroups = false, _loadingMoreGroups = false;
  bool _loading = true;
  Object? _error;
  ({int conversationId, String title})? _selectedDm;
  ({int groupId, int channelId, String name})? _selectedChannel;

  @override
  void initState() {
    super.initState();
    _tabController = TabController(length: 2, vsync: this);
    enableTabHaptics(_tabController);
    _realtime = ChatRealtimeBinding(
      tokenStore: ref.read(tokenStoreProvider),
      onEvent: _onRealtime,
      onReset: _reset,
      onReload: () => unawaited(_load()),
    );
    _realtime.bind(ref.read(realtimeServiceProvider));
    ref.listenManual(
      realtimeServiceProvider,
      (_, next) => _realtime.bind(next),
    );
    unawaited(_load());
  }

  @override
  void dispose() {
    _conversationRefresh?.cancel();
    _realtime.dispose();
    _tabController.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    final ownsPage = _realtime.capture();
    if (!ownsPage()) return;
    final request = ++_homeRequest;
    bool current() => mounted && ownsPage() && request == _homeRequest;
    setState(() {
      _loading = true;
      _loadingMoreGroups = false;
      _error = null;
    });
    try {
      final api = ref.read(chatApiProvider);
      await _refreshConversations();
      if (!current()) return;
      final groups = await api.listChatGroups();
      if (!current()) return;
      setState(() {
        _groups = groups.items;
        _groupPage = 1;
        _hasMoreGroups = groups.page == 1 && groups.hasNext;
        _loading = false;
      });
    } catch (e) {
      if (!current()) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  Future<void> _loadMoreGroups() async {
    if (_loading || _loadingMoreGroups || !_hasMoreGroups) return;
    final ownsPage = _realtime.capture();
    final request = _homeRequest;
    bool current() => mounted && ownsPage() && _homeRequest == request;
    if (!current()) return;
    final next = _groupPage + 1;
    setState(() => _loadingMoreGroups = true);
    try {
      final result = await ref.read(chatApiProvider).listChatGroups(page: next);
      if (!current()) return;
      if (result.page != next) {
        throw const FormatException('Unexpected chat group page');
      }
      setState(() {
        _groups = {
          for (final group in _groups) group.groupId: group,
          for (final group in result.items) group.groupId: group,
        }.values.toList();
        _groupPage = next;
        _hasMoreGroups = result.hasNext;
      });
    } catch (error) {
      if (current()) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(ErrorView.describe(context, error))),
        );
      }
    } finally {
      if (current()) setState(() => _loadingMoreGroups = false);
    }
  }

  void _reset() {
    _conversationRefresh?.cancel();
    _conversationRefresh = null;
    _homeRequest++;
    _conversationRequest++;
    _channelMutes.clear();
    setState(() {
      _conversations = [];
      _conversationPage = _requestedConversationPage = 1;
      _hasMoreConversations = _loadingConversationPage = false;
      _conversationError = null;
      _groups = [];
      _groupPage = 1;
      _hasMoreGroups = _loadingMoreGroups = false;
      _loading = true;
      _error = null;
      _selectedDm = null;
      _selectedChannel = null;
    });
  }

  void _onRealtime(Map<String, dynamic> event) {
    final type = event['type'];
    if (type != 'direct_message' &&
        type != 'direct_message_deleted' &&
        type != 'direct_read_updated') {
      return;
    }
    final data = event['data'];
    if (data is! Map || data['conversation_id'] is! int) return;
    final conversation = data['conversation_id'] as int;
    if (conversation <= 0 || conversation > 9007199254740991) return;
    if (type == 'direct_read_updated') {
      final reader = data['reader_id'], cursor = data['last_read_message_id'];
      if (reader is int &&
          reader > 0 &&
          reader <= 9007199254740991 &&
          cursor is int &&
          cursor > 0 &&
          cursor <= 9007199254740991) {
        unawaited(_refreshOwnRead(reader));
      }
      return;
    }
    if (type == 'direct_message_deleted') {
      final message = data['message_id'];
      if (message is! int || message <= 0 || message > 9007199254740991) return;
      final index = _conversations.indexWhere(
        (item) =>
            item.conversationId == conversation &&
            item.lastMessage?.messageId == message,
      );
      if (index >= 0) {
        final previous = _conversations[index];
        final redacted = V2DirectConversation(
          conversationId: previous.conversationId,
          participant: previous.participant,
          unreadCount: previous.unreadCount,
          createdAt: previous.createdAt,
          updatedAt: previous.updatedAt,
        );
        setState(
          () => _conversations = [..._conversations]..[index] = redacted,
        );
      }
    }
    _queueConversationRefresh();
  }

  Future<void> _refreshOwnRead(int readerId) async {
    final current = _realtime.capture();
    if (!current()) return;
    try {
      final pair = await ref.read(tokenStoreProvider).read();
      if (mounted &&
          current() &&
          pair != null &&
          realtimeUserIdFromAccessToken(pair.accessToken) == readerId) {
        _queueConversationRefresh();
      }
    } catch (_) {
      // Leave existing unread data intact if the viewer cannot be identified.
    }
  }

  void _queueConversationRefresh() {
    _conversationRequest++;
    _conversationRefresh ??= Timer(const Duration(milliseconds: 150), () {
      _conversationRefresh = null;
      unawaited(_refreshConversations());
    });
  }

  Future<void> _refreshConversations({
    int? page,
    bool userInitiated = false,
  }) async {
    final ownsPage = _realtime.capture();
    if (!ownsPage()) return;
    final request = ++_conversationRequest;
    bool current() => mounted && ownsPage() && request == _conversationRequest;
    var target = page ?? _requestedConversationPage;
    _requestedConversationPage = target;
    if (userInitiated) setState(() => _loadingConversationPage = true);
    try {
      final api = ref.read(chatApiProvider);
      var result = await api.listConversations(page: target);
      if (!current()) return;
      if (target > 1 && result.items.isEmpty) {
        target = 1;
        result = await api.listConversations();
        if (!current()) return;
      }
      if (result.page != target) {
        throw const FormatException('Unexpected conversation page');
      }
      setState(() {
        _conversations = result.items;
        _conversationError = null;
        _conversationPage = _requestedConversationPage = target;
        _hasMoreConversations = result.hasNext;
      });
    } catch (error) {
      if (!current()) return;
      _requestedConversationPage = _conversationPage;
      if (_conversations.isEmpty) setState(() => _conversationError = error);
      if (_loadingConversationPage) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(ErrorView.describe(context, error))),
        );
      }
    } finally {
      if (current() && _loadingConversationPage) {
        setState(() => _loadingConversationPage = false);
      }
    }
  }

  Future<void> _openGroup(V2ChatGroup group) async {
    if (_groupPickerOpen) return;
    _groupPickerOpen = true;
    try {
      await _showGroupPicker(group);
    } finally {
      _groupPickerOpen = false;
    }
  }

  Future<void> _showGroupPicker(V2ChatGroup group) async {
    final owner = _realtime.capture();
    final api = ref.read(chatApiProvider);
    bool current() =>
        mounted && owner() && identical(api, ref.read(chatApiProvider));
    if (!current()) return;
    List<V2ChatChannel> channels;
    try {
      // A dismissed picker can still have an authorized write in flight.
      await Future.wait([
        for (final write in _channelMutes.values)
          if (write.groupId == group.groupId)
            write.receipt.then<void>(
              (_) {},
              onError: (Object _, StackTrace _) {},
            ),
      ]);
      if (!mounted || !current()) return;
      channels = await api.listChannels(group.groupId);
    } catch (e) {
      if (!mounted || !current()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
      return;
    }
    if (!mounted || !current()) return;
    if (channels.isEmpty) {
      if (!group.canManage) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(AppLocalizations.of(context).t('chat.no_channels')),
          ),
        );
        return;
      }
      // Managers can open the picker empty and create the first channel.
    }

    final selected = await showLiquidGlassBottomSheet<V2ChatChannel>(
      context: context,
      builder: (_) => _GroupChannelPicker(
        group: group,
        channels: channels,
        isCurrent: current,
        onMute: _writeChannelMute,
        onCreate: group.canManage ? () => _createChannel(group, current) : null,
      ),
    );
    if (!mounted || !current() || selected == null) return;
    _openChannel(selected);
  }

  Future<bool> _writeChannelMute(V2ChatChannel channel, bool muted) async {
    final receipt = ref
        .read(chatApiProvider)
        .setChannelMuteStatus(channelId: channel.channelId, isMuted: muted);
    _channelMutes[channel.channelId] = (
      groupId: channel.groupId,
      receipt: receipt,
    );
    try {
      return await receipt;
    } finally {
      if (_channelMutes[channel.channelId]?.receipt == receipt) {
        _channelMutes.remove(channel.channelId);
      }
    }
  }

  void _openB22Search() {
    final l10n = AppLocalizations.of(context);
    unawaited(
      showB22GlobalSearchSheet(
        context: context,
        onSelectHit: (hit) {
          if (hit.kind == B22ChatSearchKind.direct &&
              hit.conversationId != null) {
            final match = _conversations
                .where((c) => c.conversationId == hit.conversationId)
                .firstOrNull;
            if (match != null) {
              unawaited(_openConversation(match));
              return;
            }
          }
          ScaffoldMessenger.of(context).showSnackBar(
            liquidGlassSnackBar(context, l10n.t('b22.search.jump_notice')),
          );
        },
      ),
    );
  }

  void _openB22CallHistory() {
    final l10n = AppLocalizations.of(context);
    unawaited(
      showB22CallHistorySheet(
        context: context,
        onSelectConversation: (conversationId) {
          final match = _conversations
              .where((c) => c.conversationId == conversationId)
              .firstOrNull;
          if (match != null) {
            unawaited(_openConversation(match));
            return;
          }
          ScaffoldMessenger.of(context).showSnackBar(
            liquidGlassSnackBar(context, l10n.t('b22.search.jump_notice')),
          );
        },
      ),
    );
  }

  void _openChannel(V2ChatChannel channel) {
    final wide = MediaQuery.sizeOf(context).width >= 900;
    if (wide) {
      setState(() {
        _selectedDm = null;
        _selectedChannel = (
          groupId: channel.groupId,
          channelId: channel.channelId,
          name: channel.name,
        );
      });
      return;
    }
    context.push(
      '/chat/groups/${channel.groupId}/channels/${channel.channelId}',
      extra: {
        'name': channel.name,
        'groupId': channel.groupId,
        'channelId': channel.channelId,
      },
    );
  }

  Future<void> _openConversation(V2DirectConversation c) async {
    final title = c.participant.displayName.isEmpty
        ? c.participant.username
        : c.participant.displayName;
    final wide = MediaQuery.sizeOf(context).width >= 900;
    if (wide) {
      setState(() {
        _selectedChannel = null;
        _selectedDm = (conversationId: c.conversationId, title: title);
      });
      return;
    }
    await context.push(
      '/chat/conversation/${c.conversationId}',
      extra: {'title': title, 'name': title},
    );
    if (mounted) await _refreshConversations();
  }

  Future<V2ChatChannel?> _createChannel(
    V2ChatGroup group,
    bool Function() current,
  ) async {
    if (!current()) return null;
    final draft = await _showCreateChannelDialog();
    if (draft == null || !current()) return null;
    try {
      return await ref
          .read(chatApiProvider)
          .createChannel(
            groupId: group.groupId,
            name: draft.name,
            category: draft.category,
            isPrivate: draft.isPrivate,
          );
    } catch (e) {
      if (!current()) return null;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
      return null;
    }
  }

  Future<_ChannelDraft?> _showCreateChannelDialog() async {
    return showDialog<_ChannelDraft>(
      context: context,
      builder: (_) => const _CreateChannelDialog(),
    );
  }
}
