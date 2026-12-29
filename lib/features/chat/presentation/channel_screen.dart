import 'dart:async';
import 'dart:math' as math;

import 'package:dio/dio.dart';
import 'package:file_picker/file_picker.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/motion/skeleton.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/app_avatar.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/safe_back_button.dart';
import '../../../shared/widgets/status_views.dart';
import '../../ai/presentation/b23_ai_reading_sheets.dart';
import '../../calls/data/call_signaling.dart';
import '../../calls/presentation/call_widgets.dart';
import '../../links/presentation/content_link_preview.dart';
import '../../posts/domain/post_models.dart';
import '../../realtime/data/realtime_service.dart'
    show realtimeUserIdFromAccessToken;
import '../data/chat_attachment_upload.dart';
import '../domain/chat_models.dart';
import 'b22_call_history_sheet.dart';
import 'b22_chat_global_search_sheet.dart';
import 'b22_chat_thread_sheet.dart';
import 'chat_attachment_preview.dart';
import 'chat_composer_bar.dart';
import 'chat_message_bubble.dart';
import 'chat_realtime_binding.dart';
import 'chat_message_extras.dart';
import 'chat_message_search.dart';
import 'chat_reconnect_controller.dart';
import 'chat_typing.dart';

part 'channel_controller.dart';
part 'channel_history.dart';
part 'channel_message_actions.dart';
part 'channel_composer.dart';
part 'channel_message_tile.dart';

class ChannelScreen extends ConsumerStatefulWidget {
  const ChannelScreen({
    super.key,
    required this.groupId,
    required this.channelId,
    this.channelName,
    this.embedded = false,
  });

  final int groupId;
  final int channelId;
  final String? channelName;
  final bool embedded;

  @override
  ConsumerState<ChannelScreen> createState() => _ChannelScreenState();
}

class _ChannelScreenState extends _ChannelController
    with _ChannelHistory, _ChannelMessageActions, _ChannelComposer {
  @override
  Widget build(BuildContext context) {
    if (ModalRoute.isCurrentOf(context) == true) _scheduleRead();
    final l10n = AppLocalizations.of(context);
    final members = _members;
    if (members != null) return _buildMembers(members, l10n);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final topInset = kToolbarHeight + MediaQuery.paddingOf(context).top;
    final width = MediaQuery.sizeOf(context).width;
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
          if (ref.watch(b22ChatDiscoveryEnabledProvider)) ...[
            IconButton(
              key: const Key('b22-channel-global-search'),
              tooltip: l10n.t('b22.search.open_action'),
              onPressed: () =>
                  unawaited(showB22GlobalSearchSheet(context: context)),
              icon: const Icon(Icons.manage_search_rounded),
            ),
            IconButton(
              key: const Key('b22-channel-call-history'),
              tooltip: l10n.t('b22.call_history.open_action'),
              onPressed: () =>
                  unawaited(showB22CallHistorySheet(context: context)),
              icon: const Icon(Icons.history_rounded),
            ),
          ],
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
                    child: SkeletonCrossFade(
                      loading: _loading,
                      child: _loading
                          ? LoadingView(
                              layout: SkeletonLayout.conversation,
                              top: _searchOpen ? 12 : topInset + 12,
                              bottom: _searchOpen ? 12 : _composerHeight + 12,
                            )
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
                                      _messages.length +
                                      (_loadingOlder ? 1 : 0),
                                  itemBuilder: (_, i) {
                                    if (_loadingOlder &&
                                        i == _messages.length) {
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
                                    final prev = i + 1 < _messages.length
                                        ? _messages[i + 1]
                                        : null;
                                    final next = i - 1 >= 0
                                        ? _messages[i - 1]
                                        : null;
                                    final day = chatCalendarDay(
                                      message.createdAt,
                                    );
                                    final prevDay = prev == null
                                        ? null
                                        : chatCalendarDay(prev.createdAt);
                                    final showDatePill =
                                        day != null && day != prevDay;
                                    final samePrev =
                                        prev != null &&
                                        !message.isDeleted &&
                                        !prev.isDeleted &&
                                        prev.author.userId ==
                                            message.author.userId &&
                                        day == prevDay &&
                                        chatWithinFiveMinutes(
                                          prev.createdAt,
                                          message.createdAt,
                                        );
                                    final sameNext =
                                        next != null &&
                                        !message.isDeleted &&
                                        !next.isDeleted &&
                                        next.author.userId ==
                                            message.author.userId &&
                                        chatCalendarDay(next.createdAt) ==
                                            day &&
                                        chatWithinFiveMinutes(
                                          message.createdAt,
                                          next.createdAt,
                                        );
                                    final isSelf =
                                        _currentUserId != null &&
                                        message.author.userId == _currentUserId;
                                    final tile = _ChannelMessageTile(
                                      key: ValueKey(message.messageId),
                                      revealQuote: _revealQuote,
                                      motionKey: _bubbleKeys.putIfAbsent(
                                        message.messageId,
                                        GlobalKey.new,
                                      ),
                                      enter: _animateIds.remove(
                                        message.messageId,
                                      ),
                                      message: message,
                                      isSelf: isSelf,
                                      samePrev: samePrev,
                                      sameNext: sameNext,
                                      maxWidth: maxBubbleWidth,
                                      readOnly: _searchOpen,
                                      timeLabel: formatChatTime(
                                        message.createdAt,
                                      ),
                                      onReply: () => _startReply(message),
                                      onOpenThread:
                                          ref.watch(
                                                b22ChatDiscoveryEnabledProvider,
                                              ) &&
                                              !_searchOpen
                                          ? () => unawaited(
                                              showB22ChannelThreadSheet(
                                                context: context,
                                                channelId: widget.channelId,
                                                rootMessageId:
                                                    message.messageId,
                                                canSend: !_searchOpen,
                                                onReplySent: (created) {
                                                  if (!mounted || _searchOpen) {
                                                    return;
                                                  }
                                                  setState(
                                                    () =>
                                                        _upsertMessage(created),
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
                                              color:
                                                  scheme.surfaceContainerHigh,
                                              borderRadius:
                                                  BorderRadius.circular(999),
                                            ),
                                            child: Text(
                                              formatChatDayLabel(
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
                            ),
                    ),
                  ),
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
              if (!_searchOpen) _buildComposer(l10n, compactTools),
            ],
          ),
        ),
      ),
    );
  }
}
