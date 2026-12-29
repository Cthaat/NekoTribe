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
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/safe_back_button.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../core/network/api_exception.dart';
import '../../calls/presentation/call_widgets.dart';
import '../../links/presentation/content_link_preview.dart';
import '../../realtime/data/realtime_service.dart';
import '../data/chat_attachment_upload.dart';
import '../domain/chat_models.dart';
import 'chat_attachment_preview.dart';
import 'chat_composer_bar.dart';
import 'chat_message_bubble.dart';
import 'chat_message_extras.dart';
import 'chat_message_search.dart';
import 'chat_realtime_binding.dart';
import 'chat_reconnect_controller.dart';
import 'chat_typing.dart';

part 'conversation_controller.dart';
part 'conversation_history.dart';
part 'conversation_composer.dart';
part 'conversation_message_tile.dart';

class ConversationScreen extends ConsumerStatefulWidget {
  const ConversationScreen({
    super.key,
    required this.conversationId,
    this.title,
    this.embedded = false,
  });
  final int conversationId;
  final String? title;
  final bool embedded;

  @override
  ConsumerState<ConversationScreen> createState() => _ConversationScreenState();
}

class _ConversationScreenState extends _ConversationController
    with _ConversationHistory, _ConversationComposer {
  String get _appBarTitle {
    final title = widget.title?.trim();
    if (title != null && title.isNotEmpty) return title;
    return AppLocalizations.of(context).t('chat.conversation');
  }

  @override
  Widget build(BuildContext context) {
    _observeDisplayedMessages();
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final topInset = kToolbarHeight + MediaQuery.paddingOf(context).top;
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
                    child: SkeletonCrossFade(
                      loading: _loading,
                      child: _loading
                          ? LoadingView(
                              layout: SkeletonLayout.conversation,
                              top: _searchOpen ? 12 : topInset + 12,
                              bottom: _searchOpen ? 12 : _composerHeight + 12,
                            )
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
                                      return TextButton(
                                        onPressed: _loadingOlder
                                            ? null
                                            : _loadOlder,
                                        child: Text(
                                          l10n.t('chat.dm.load_older'),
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
                                    final bubble = _MessageBubble(
                                      key: ValueKey(message.messageId),
                                      revealQuote: _revealQuote,
                                      motionKey: _bubbleKeys.putIfAbsent(
                                        message.messageId,
                                        GlobalKey.new,
                                      ),
                                      message: message,
                                      formatTime: formatChatTime,
                                      isSelf:
                                          message.author.userId == _viewerId,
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
                                        bubble,
                                      ],
                                    );
                                  },
                                );
                              },
                            ),
                    ),
                  ),
                ],
              ),
              if (!_searchOpen) _buildComposer(l10n, theme),
            ],
          ),
        ),
      ),
    );
  }
}
