import 'dart:async';
import 'dart:convert';

import 'package:dio/dio.dart' show CancelToken;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../shared/motion/skeleton.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/glass/liquid_glass_surface.dart';
import '../../../shared/widgets/glass/liquid_glass_tokens.dart';
import '../../../shared/widgets/safe_back_button.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../shared/widgets/ui/pill_tag.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../../../core/network/api_exception.dart';
import '../../../core/utils/ai_conversation_link.dart';
import '../../groups/domain/group_models.dart';
import '../../posts/domain/post_draft_metadata.dart' show DiscussionReview;
import '../../posts/domain/post_models.dart';
import '../../posts/presentation/compose_post_screen.dart';
import '../data/ai_conversation_page.dart';
import '../data/ai_writing_api.dart';
import '../data/moderation_rule_catalog.dart';
import 'ai_quota_notice.dart';
import 'ai_skill_metadata.dart';
import 'public_terms_dialog.dart';

part 'ai_session_controller.dart';
part 'ai_conversation_history.dart';
part 'ai_history_dialog.dart';
part 'ai_generation_controller.dart';
part 'ai_trim_post_dialog.dart';
part 'ai_citation_card.dart';
part 'ai_writing_reply.dart';
part 'ai_writing_composer.dart';

const _messageMaxBytes = 65536;

class AiWritingRouteScreen extends StatefulWidget {
  const AiWritingRouteScreen({
    super.key,
    required this.conversationId,
    this.knowledge = false,
  });

  final String? conversationId;
  final bool knowledge;

  @override
  State<AiWritingRouteScreen> createState() => _AiWritingRouteScreenState();
}

class _AiWritingRouteScreenState extends State<AiWritingRouteScreen> {
  int _screenVersion = 0;
  ({String? id})? _localNavigation;

  @override
  void didUpdateWidget(AiWritingRouteScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.conversationId == widget.conversationId) return;
    final local = _localNavigation;
    _localNavigation = null;
    if (local == null || local.id != widget.conversationId) _screenVersion++;
  }

  @override
  Widget build(BuildContext context) => AiWritingScreen(
    key: ValueKey(_screenVersion),
    knowledge: widget.knowledge,
    initialConversationId: widget.conversationId,
    onCurrentConversationLink: (id) => _localNavigation = (id: id),
  );
}

class AiWritingScreen extends ConsumerStatefulWidget {
  const AiWritingScreen({
    super.key,
    this.knowledge = false,
    this.initialConversationId,
    this.discussion,
    this.composerDraft,
    this.onCurrentConversationLink,
  });
  final bool knowledge;
  final String? initialConversationId;
  final DiscussionReview? discussion;
  final String? composerDraft;
  final void Function(String?)? onCurrentConversationLink;
  @override
  ConsumerState<AiWritingScreen> createState() => _AiWritingScreenState();
}

enum _WritingMode { draft, polish, tags, summary }

class _AiWritingScreenState extends _AiSessionController
    with
        _AiConversationHistory,
        _AiGenerationController,
        _AiWritingReply,
        _AiWritingComposer {
  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final social = SocialColors.of(context);
    final topInset = kToolbarHeight + MediaQuery.paddingOf(context).top;
    ref.listen(aiWritingApiProvider, (previous, next) {
      if (!identical(previous, next)) _expire();
    });
    if (_expired) {
      return Scaffold(
        extendBodyBehindAppBar: true,
        backgroundColor: social.surfaceBase,
        appBar: const LiquidGlassAppBar(leading: SafeBackButton()),
        body: Center(child: Text(l10n.t('visibility.sessionChanged'))),
      );
    }
    if (_suspended) {
      return Scaffold(
        body: Center(child: Text(l10n.t('ai.knowledge.scope.checking'))),
      );
    }
    final availability = ref.watch(aiAvailabilityProvider);
    final flags = availability.isLoading || availability.hasError
        ? null
        : availability.asData?.value;
    final skill = flags?.skills[widget.knowledge ? 'knowledge' : 'writing'];
    final modelConfigRevision = flags?.modelConfigRevision;
    final canGenerate = _generationEnabled(availability);
    final availabilityState = availability.isLoading
        ? 'loading'
        : availability.hasError || availability.asData == null
        ? 'unknown'
        : canGenerate
        ? 'enabled'
        : (widget.knowledge
                  ? availability.asData?.value.knowledge
                  : availability.asData?.value.writing) ==
              true
        ? 'unconfigured'
        : 'disabled';
    final loadingHistory =
        _busy && _messages.isEmpty && widget.initialConversationId != null;
    return Scaffold(
      extendBodyBehindAppBar: true,
      backgroundColor: social.surfaceBase,
      appBar: LiquidGlassAppBar(
        leading: const SafeBackButton(),
        title: Text(
          l10n.t(widget.knowledge ? 'ai.knowledge.title' : 'ai.writing.title'),
        ),
        actions: [
          if (_conversation == null)
            IconButton(
              key: const Key('ai-conversation-title'),
              tooltip: l10n.t('ai.writing.conversation_title'),
              onPressed: _busy ? null : _editTitle,
              icon: Icon(
                _titleDraft.isEmpty ? Icons.label_outline : Icons.label,
              ),
            ),
          IconButton(
            key: const Key('ai-writing-history'),
            tooltip: l10n.t('ai.writing.history'),
            onPressed: _busy || !_scopeReady ? null : _openHistory,
            icon: const Icon(Icons.history),
          ),
          if (_discussion != null ||
              _conversation != null ||
              widget.initialConversationId != null)
            IconButton(
              key: const Key('ai-writing-new'),
              tooltip: l10n.t('ai.writing.new'),
              onPressed: _busy
                  ? null
                  : () {
                      _discussion = null;
                      _input.clear();
                      _search.clear();
                      setState(() {
                        _conversation = null;
                        _titleDraft = '';
                        _messages = [];
                        _needsRefresh = false;
                        _savedReplyPending = false;
                        _notice = null;
                      });
                      _updateLocation(null);
                    },
              icon: const Icon(Icons.add_comment_outlined),
            ),
          if (_conversation != null)
            IconButton(
              key: const Key('ai-writing-delete'),
              tooltip: l10n.t('ai.writing.delete'),
              onPressed: _busy ? null : _delete,
              icon: const Icon(Icons.delete_outline),
            ),
        ],
      ),
      body: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 720),
          child: Stack(
            fit: StackFit.expand,
            children: [
              SkeletonCrossFade(
                loading: loadingHistory,
                child: loadingHistory
                    ? LoadingView(
                        layout: SkeletonLayout.conversation,
                        top: topInset + _topControlsHeight,
                        bottom: _composerHeight + 8,
                      )
                    : _messages.isEmpty
                    ? Padding(
                        padding: EdgeInsets.only(
                          top: topInset + _topControlsHeight,
                          bottom: _composerHeight,
                        ),
                        child: LayoutBuilder(
                          builder: (context, constraints) {
                            final emptyMessage = l10n.t(
                              widget.knowledge
                                  ? 'ai.knowledge.empty'
                                  : 'ai.writing.empty',
                            );
                            if (constraints.maxHeight < 180) {
                              return Center(
                                child: SingleChildScrollView(
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 16,
                                    vertical: 8,
                                  ),
                                  child: Text(
                                    emptyMessage,
                                    textAlign: TextAlign.center,
                                    style: theme.textTheme.bodyMedium?.copyWith(
                                      color: theme.colorScheme.onSurfaceVariant,
                                    ),
                                  ),
                                ),
                              );
                            }
                            return Center(
                              child: SingleChildScrollView(
                                child: EmptyView(message: emptyMessage),
                              ),
                            );
                          },
                        ),
                      )
                    : ListView.builder(
                        reverse: true,
                        padding: EdgeInsets.fromLTRB(
                          16,
                          topInset + _topControlsHeight,
                          16,
                          _composerHeight + 8,
                        ),
                        itemCount:
                            _messages.length + (_hasOlderMessages ? 1 : 0),
                        itemBuilder: (context, index) {
                          if (index == _messages.length) {
                            return TextButton(
                              onPressed: _busy || _savedReplyPending
                                  ? null
                                  : _loadOlderMessages,
                              child: Text(l10n.t('chat.dm.load_older')),
                            );
                          }
                          final message =
                              _messages[_messages.length - 1 - index];
                          return _buildMessage(message, l10n, theme);
                        },
                      ),
              ),
              Align(
                alignment: Alignment.topCenter,
                child: Padding(
                  padding: EdgeInsets.only(top: topInset),
                  child: measureGlassOverlay(
                    Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        if (widget.composerDraft != null)
                          Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 16),
                            child: Text(l10n.t('ai.writing.composer_source')),
                          ),
                        if (_discussion != null &&
                            _conversation == null &&
                            _input.text.isNotEmpty &&
                            _writingMode == _WritingMode.summary)
                          Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 16),
                            child: Text(
                              l10n.t('ai.writing.discussion_prefilled'),
                            ),
                          ),
                        if (widget.knowledge)
                          Padding(
                            padding: const EdgeInsets.fromLTRB(12, 8, 12, 4),
                            child: LiquidGlassSurface(
                              preset: LiquidGlassPreset.stickyHeader,
                              borderRadius: BorderRadius.circular(
                                AppRadius.tile,
                              ),
                              padding: const EdgeInsets.all(8),
                              child: Wrap(
                                spacing: 10,
                                runSpacing: 8,
                                crossAxisAlignment: WrapCrossAlignment.center,
                                children: [
                                  Semantics(
                                    label: l10n.t('ai.knowledge.scope.label'),
                                    child: Container(
                                      padding: const EdgeInsets.all(4),
                                      decoration: BoxDecoration(
                                        color: social.surfaceSubtle,
                                        borderRadius: BorderRadius.circular(
                                          AppRadius.pill,
                                        ),
                                      ),
                                      child: SingleChildScrollView(
                                        scrollDirection: Axis.horizontal,
                                        child: Row(
                                          mainAxisSize: MainAxisSize.min,
                                          children: [
                                            for (final scope
                                                in AiKnowledgeScope.values)
                                              _buildKnowledgeScopeOption(scope),
                                          ],
                                        ),
                                      ),
                                    ),
                                  ),
                                  if (_knowledgeScope == AiKnowledgeScope.group)
                                    FilledButton.tonal(
                                      onPressed: _busy
                                          ? null
                                          : _chooseKnowledgeGroup,
                                      style: FilledButton.styleFrom(
                                        backgroundColor: social.primarySoft,
                                        foregroundColor:
                                            theme.colorScheme.primary,
                                        shape: const StadiumBorder(),
                                      ),
                                      child: Text(
                                        _scopeGroupName ??
                                            (_scopeGroupId == null
                                                ? l10n.t(
                                                    'ai.knowledge.scope.choose_group',
                                                  )
                                                : '#$_scopeGroupId'),
                                      ),
                                    ),
                                ],
                              ),
                            ),
                          ),
                        Padding(
                          padding: const EdgeInsets.fromLTRB(12, 4, 12, 4),
                          child: SizedBox(
                            width: double.infinity,
                            child: SurfaceCard(
                              padding: const EdgeInsets.all(14),
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    l10n.t(
                                      widget.knowledge
                                          ? 'ai.knowledge.description'
                                          : 'ai.writing.description',
                                    ),
                                    style: theme.textTheme.bodySmall?.copyWith(
                                      color: theme.colorScheme.onSurfaceVariant,
                                    ),
                                  ),
                                  const SizedBox(height: AppGap.sm),
                                  Wrap(
                                    spacing: 8,
                                    runSpacing: 4,
                                    crossAxisAlignment:
                                        WrapCrossAlignment.center,
                                    children: [
                                      Semantics(
                                        liveRegion: true,
                                        child: Text(
                                          l10n.t(
                                            'ai.availability.$availabilityState',
                                          ),
                                        ),
                                      ),
                                      TextButton(
                                        key: const Key(
                                          'ai-availability-refresh',
                                        ),
                                        style: TextButton.styleFrom(
                                          visualDensity: VisualDensity.compact,
                                          tapTargetSize:
                                              MaterialTapTargetSize.shrinkWrap,
                                          padding: const EdgeInsets.symmetric(
                                            horizontal: 8,
                                            vertical: 4,
                                          ),
                                          minimumSize: Size.zero,
                                        ),
                                        onPressed:
                                            _busy || availability.isLoading
                                            ? null
                                            : () {
                                                setState(
                                                  () => _explicitSkill = false,
                                                );
                                                ref.invalidate(
                                                  aiAvailabilityProvider,
                                                );
                                              },
                                        child: Text(
                                          l10n.t('ai.availability.refresh'),
                                        ),
                                      ),
                                    ],
                                  ),
                                  if (skill != null ||
                                      modelConfigRevision != null) ...[
                                    const SizedBox(height: AppGap.sm),
                                    AiSkillMetadata(
                                      skill: skill,
                                      modelConfigRevision: modelConfigRevision,
                                    ),
                                  ],
                                ],
                              ),
                            ),
                          ),
                        ),
                      ],
                    ),
                    (height) {
                      if (_topControlsHeight != height) {
                        setState(() => _topControlsHeight = height);
                      }
                    },
                  ),
                ),
              ),
              _buildComposer(
                l10n: l10n,
                theme: theme,
                social: social,
                canGenerate: canGenerate,
                skill: skill,
              ),
            ],
          ),
        ),
      ),
    );
  }
}
