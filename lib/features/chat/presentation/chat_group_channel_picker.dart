part of 'chat_home_screen.dart';

class _GroupChannelPicker extends ConsumerStatefulWidget {
  const _GroupChannelPicker({
    required this.group,
    required this.channels,
    required this.isCurrent,
    required this.onMute,
    this.onCreate,
  });

  final V2ChatGroup group;
  final List<V2ChatChannel> channels;
  final bool Function() isCurrent;
  final Future<bool> Function(V2ChatChannel, bool) onMute;
  final Future<V2ChatChannel?> Function()? onCreate;

  @override
  ConsumerState<_GroupChannelPicker> createState() =>
      _GroupChannelPickerState();
}

class _GroupChannelPickerState extends ConsumerState<_GroupChannelPicker> {
  late List<V2ChatChannel> _channels;
  late final VoidCallback _stopSessionListener;
  bool _creating = false;
  bool _expired = false;
  final _pendingMute = <int>{};

  @override
  void initState() {
    super.initState();
    _channels = List.of(widget.channels);
    _stopSessionListener = ref.read(tokenStoreProvider).listenSessionChanges(
      () {
        if (!widget.isCurrent()) _expire();
      },
    );
    ref.listenManual(chatApiProvider, (previous, next) {
      if (!identical(previous, next)) _expire();
    });
  }

  void _expire() {
    if (!mounted || _expired) return;
    setState(() {
      _expired = true;
      _channels.clear();
      _pendingMute.clear();
    });
  }

  @override
  void dispose() {
    _stopSessionListener();
    super.dispose();
  }

  Future<void> _handleCreate() async {
    final onCreate = widget.onCreate;
    if (onCreate == null || _creating || !widget.isCurrent()) return;
    setState(() => _creating = true);
    final channel = await onCreate();
    if (!mounted || !widget.isCurrent()) return;
    if (channel == null) {
      setState(() => _creating = false);
      return;
    }
    Navigator.of(context).pop(channel);
  }

  Future<void> _handleMute(V2ChatChannel channel) async {
    final id = channel.channelId;
    if (!widget.isCurrent() || _pendingMute.contains(id)) return;
    setState(() => _pendingMute.add(id));
    final nextMuted = !channel.isMutedByMe;
    try {
      final muted = await widget.onMute(channel, nextMuted);
      if (!mounted || !widget.isCurrent()) return;
      setState(() {
        final index = _channels.indexWhere((item) => item.channelId == id);
        if (index >= 0) {
          _channels[index] = _copyChannel(_channels[index], isMutedByMe: muted);
        }
      });
    } catch (e) {
      if (!mounted || !widget.isCurrent()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (mounted && widget.isCurrent()) {
        setState(() => _pendingMute.remove(id));
      }
    }
  }

  Future<void> _handleEdit(V2ChatChannel channel) async {
    if (!widget.isCurrent()) return;
    final draft = await showDialog<_ChannelDraft>(
      context: context,
      builder: (_) => _CreateChannelDialog(
        initial: _ChannelDraft(
          name: channel.name,
          category: channel.category,
          isPrivate: channel.isPrivate,
        ),
      ),
    );
    if (draft == null || !mounted || !widget.isCurrent()) return;
    try {
      final updated = await ref
          .read(chatApiProvider)
          .updateChannel(
            channelId: channel.channelId,
            name: draft.name,
            category: draft.category,
            isPrivate: draft.isPrivate,
          );
      if (!mounted || !widget.isCurrent()) return;
      if (updated.groupId != widget.group.groupId ||
          updated.channelId != channel.channelId) {
        throw const FormatException('Invalid chat channel update response');
      }
      setState(() => _replaceChannel(updated));
    } catch (e) {
      if (!mounted || !widget.isCurrent()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  Future<void> _handleDelete(V2ChatChannel channel) async {
    if (!widget.isCurrent()) return;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) {
        final l10n = AppLocalizations.of(context);
        return AlertDialog(
          title: Text(l10n.t('chat.delete_channel')),
          content: Text(l10n.t('chat.delete_channel_body')),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(context).pop(false),
              child: Text(l10n.t('common.cancel')),
            ),
            FilledButton(
              key: const Key('chat-channel-delete-confirm'),
              onPressed: () => Navigator.of(context).pop(true),
              child: Text(l10n.t('common.delete')),
            ),
          ],
        );
      },
    );
    if (confirmed != true || !mounted || !widget.isCurrent()) return;
    try {
      await ref.read(chatApiProvider).deleteChannel(channel.channelId);
      if (!mounted || !widget.isCurrent()) return;
      setState(() {
        _channels.removeWhere((item) => item.channelId == channel.channelId);
      });
    } catch (e) {
      if (!mounted || !widget.isCurrent()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  void _replaceChannel(V2ChatChannel channel) {
    final index = _channels.indexWhere(
      (item) => item.channelId == channel.channelId,
    );
    if (index >= 0) {
      _channels[index] = _copyChannel(
        channel,
        isMutedByMe: _channels[index].isMutedByMe,
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    if (_expired) {
      return SafeArea(
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Text(l10n.t('chat.channel_context_changed')),
        ),
      );
    }
    final theme = Theme.of(context);
    final maxListHeight = MediaQuery.sizeOf(context).height * 0.55;
    return SafeArea(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              l10n.t('chat.choose_channel'),
              style: theme.textTheme.titleLarge,
            ),
            const SizedBox(height: 4),
            Text(widget.group.name, style: theme.textTheme.bodyMedium),
            const SizedBox(height: 12),
            ConstrainedBox(
              constraints: BoxConstraints(maxHeight: maxListHeight),
              child: ListView.separated(
                shrinkWrap: true,
                itemCount: _channels.length,
                separatorBuilder: (_, _) => const SizedBox(height: 6),
                itemBuilder: (context, index) {
                  final channel = _channels[index];
                  return ListTile(
                    leading: const Icon(Icons.tag),
                    title: Text('#${channel.name}'),
                    trailing: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        if (channel.isPrivate)
                          Tooltip(
                            message: l10n.t('chat.private_channel'),
                            child: const Icon(Icons.lock_outline, size: 18),
                          ),
                        if (channel.isMutedByMe) ...[
                          if (channel.isPrivate) const SizedBox(width: 8),
                          Tooltip(
                            message: l10n.t('chat.muted'),
                            child: const Icon(
                              Icons.notifications_off_outlined,
                              size: 18,
                            ),
                          ),
                        ],
                        if (channel.unreadCount > 0 &&
                            !channel.isMutedByMe) ...[
                          if (channel.isPrivate) const SizedBox(width: 8),
                          Badge(label: Text('${channel.unreadCount}')),
                        ],
                        PopupMenuButton<String>(
                          key: Key('chat-channel-actions-${channel.channelId}'),
                          onSelected: (value) {
                            if (value == 'mute') {
                              unawaited(_handleMute(channel));
                            } else if (value == 'edit') {
                              unawaited(_handleEdit(channel));
                            } else if (value == 'delete') {
                              unawaited(_handleDelete(channel));
                            }
                          },
                          itemBuilder: (_) => [
                            PopupMenuItem(
                              key: Key(
                                'chat-channel-mute-${channel.channelId}',
                              ),
                              value: 'mute',
                              enabled: !_pendingMute.contains(
                                channel.channelId,
                              ),
                              child: Text(
                                channel.isMutedByMe
                                    ? l10n.t('chat.unmute_channel')
                                    : l10n.t('chat.mute_channel'),
                              ),
                            ),
                            if (channel.canManage) ...[
                              PopupMenuItem(
                                key: Key(
                                  'chat-channel-edit-${channel.channelId}',
                                ),
                                value: 'edit',
                                child: Text(l10n.t('chat.edit_channel')),
                              ),
                              PopupMenuItem(
                                key: Key(
                                  'chat-channel-delete-${channel.channelId}',
                                ),
                                value: 'delete',
                                child: Text(l10n.t('chat.delete_channel')),
                              ),
                            ],
                          ],
                        ),
                      ],
                    ),
                    onTap: () => Navigator.of(context).pop(channel),
                  );
                },
              ),
            ),
            if (widget.onCreate != null) ...[
              const SizedBox(height: 12),
              FilledButton.icon(
                onPressed: _creating ? null : _handleCreate,
                icon: _creating
                    ? const SizedBox.square(
                        dimension: 18,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : const Icon(Icons.add),
                label: Text(l10n.t('chat.create_channel')),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

V2ChatChannel _copyChannel(
  V2ChatChannel channel, {
  String? name,
  String? category,
  bool? isPrivate,
  bool? isMutedByMe,
}) {
  return V2ChatChannel(
    channelId: channel.channelId,
    groupId: channel.groupId,
    name: name ?? channel.name,
    type: channel.type,
    category: category ?? channel.category,
    position: channel.position,
    isPrivate: isPrivate ?? channel.isPrivate,
    isMutedByMe: isMutedByMe ?? channel.isMutedByMe,
    unreadCount: channel.unreadCount,
    lastMessage: channel.lastMessage,
    createdAt: channel.createdAt,
    updatedAt: channel.updatedAt,
    canManage: channel.canManage,
  );
}
