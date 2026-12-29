import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:file_picker/file_picker.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/network/api_exception.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/routing/auth_navigation.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/safe_back_button.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../../../shared/widgets/ui/tactile_reorder.dart';
import '../../ai/presentation/ai_writing_screen.dart';
import '../../groups/presentation/group_detail_screen.dart';
import '../../media/data/media_api.dart';
import '../../media/domain/b13_media_multipart.dart';
import '../../media/presentation/b13_media_widgets.dart';
import '../data/local_post_drafts.dart';
import '../data/posts_api.dart';
import '../domain/post_draft.dart';
import '../domain/post_draft_metadata.dart';
import '../domain/post_markdown.dart';
import '../domain/post_models.dart';
import '../domain/post_poll.dart';
import 'post_draft_actions.dart';
import 'post_draft_scope.dart';
import 'post_drafts_screen.dart';
import 'post_markdown_field.dart';
import 'post_poll_composer.dart';

part 'compose_post_drafts.dart';
part 'compose_post_uploads.dart';
part 'compose_post_attachments.dart';

class ComposePostScreen extends ConsumerStatefulWidget {
  const ComposePostScreen({
    super.key,
    this.replyToPostId,
    this.quotedPostId,
    this.initialDraft,
    this.cloudDraft,
  });

  final int? replyToPostId;
  final int? quotedPostId;
  final String? initialDraft;
  final ScopedPostDraft? cloudDraft;

  @override
  ConsumerState<ComposePostScreen> createState() => _ComposePostScreenState();
}

class _ComposePostScreenState extends ConsumerState<ComposePostScreen> {
  final _controller = TextEditingController();
  final _locationController = TextEditingController();
  final _tagController = TextEditingController();
  final List<V2MediaAsset> _media = [];
  final _privatePreviews = <V2MediaAsset, Uint8List>{};
  final _imageAltTexts = <int, String?>{};
  final _imageTags = <String>{};
  final _restoredMediaIds = <int>[];
  V2PostDraft? _cloud;
  V2PostDraftInput? _initialCloudInput;
  bool _draftWorking = false;
  bool _cloudExpired = false;
  CancelToken? _mediaUpload;
  CancelToken? _imageRequest;
  int? _imageMediaId;
  DialogRoute<_ImageDescriptionUpdate>? _imageDialog;
  String _visibility = 'public';
  String _markdown = '';
  bool _usingMarkdown = false;
  V2CreatePostPoll? _poll;
  bool _busy = false;
  bool _uploading = false;
  bool _deleting = false;
  bool _assistantApplied = false;
  bool _unmodifiedAssistantText = false;
  LocalPostDraftSession? _localDraft;
  String? _error;
  B13UploadProgress? _b13UploadProgress;
  int _draftRevision = 0;
  late final VoidCallback _stopSessionListener;

  bool get _regularWorking =>
      _busy || _uploading || _deleting || _imageRequest != null;
  bool get _working => _regularWorking || _draftWorking;
  bool get _published => _cloud?.status == PostDraftStatus.published;
  bool get _editorLocked => _working || _published;
  bool get _public => _visibility == 'public';
  bool get _isStandalone =>
      widget.replyToPostId == null && widget.quotedPostId == null;
  bool get _usesLocalDraft =>
      _isStandalone && widget.initialDraft == null && widget.cloudDraft == null;

  void _update(VoidCallback change) => setState(change);

  @override
  void initState() {
    super.initState();
    final draft = widget.initialDraft;
    if (draft != null && draft.length <= 280) _controller.text = draft;
    final cloud = widget.cloudDraft;
    if (cloud != null) {
      _cloudExpired = !cloud.scope.isCurrent(ref);
      if (!_cloudExpired) _restoreCloudInput(cloud.draft);
    }
    final store = ref.read(tokenStoreProvider);
    var sessionRevision = store.revision;
    _stopSessionListener = store.listenSessionChanges(() {
      if (sessionRevision != store.revision) {
        sessionRevision = store.revision;
        _dropLocalDraft();
        _expireCloudDraft();
        _clearAssistantDraft();
        _clearMediaScope();
      }
      _openLocalDraft();
    });
    ref.listenManual(appConfigProvider, (_, _) {
      _dropLocalDraft();
      _expireCloudDraft();
      _clearAssistantDraft();
      _clearMediaScope();
      _openLocalDraft();
    });
    ref.listenManual(authSessionProvider, (_, next) {
      if (!next.loading && !next.isAuthenticated && _localDraft != null) {
        _dropLocalDraft();
        _expireCloudDraft();
        _clearAssistantDraft();
        _clearMediaScope();
      } else {
        _openLocalDraft();
      }
    });
    _openLocalDraft();
  }

  @override
  void didUpdateWidget(covariant ComposePostScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.replyToPostId != widget.replyToPostId ||
        oldWidget.quotedPostId != widget.quotedPostId) {
      _dropLocalDraft();
      _clearMediaScope();
      _openLocalDraft();
    }
  }

  @override
  void dispose() {
    _mediaUpload?.cancel();
    _cancelImageDescription();
    _stopSessionListener();
    _controller.dispose();
    _locationController.dispose();
    _tagController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final social = SocialColors.of(context);
    if (_cloudExpired) {
      return Scaffold(
        backgroundColor: social.surfaceBase,
        appBar: AppBar(
          leading: const SafeBackButton(),
          backgroundColor: social.glassSurface,
          elevation: 0,
          scrolledUnderElevation: 0,
          title: Text(l10n.t('draft.title')),
        ),
        body: EmptyView(message: l10n.t('visibility.sessionChanged')),
      );
    }
    return Scaffold(
      backgroundColor: social.surfaceBase,
      appBar: AppBar(
        leading: const SafeBackButton(),
        backgroundColor: social.glassSurface,
        elevation: 0,
        scrolledUnderElevation: 0,
        title: Text(l10n.t('compose.publish')),
        actions: _publishActions(l10n),
      ),
      body: Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(
            maxWidth: AppBreakpoints.contentMaxWidth,
          ),
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(16),
            child: SurfaceCard(
              radius: AppRadius.canvas,
              padding: const EdgeInsets.all(20),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  if (_isStandalone) ...[
                    PostMarkdownToggle(
                      selected: _usingMarkdown,
                      onChanged: _editorLocked ? null : _setMarkdownMode,
                    ),
                    const SizedBox(height: 10),
                  ],
                  if (_usingMarkdown)
                    PostMarkdownField(
                      value: _markdown,
                      onChanged: _editorLocked
                          ? null
                          : (value) {
                              setState(() {
                                _markdown = value;
                                _error = null;
                              });
                              _cacheLocalText();
                            },
                    )
                  else
                    TextField(
                      key: const Key('compose-content-field'),
                      controller: _controller,
                      onChanged: (_) => _cacheLocalText(),
                      readOnly:
                          _imageRequest != null || _draftWorking || _published,
                      maxLines: 10,
                      minLines: 6,
                      maxLength: widget.cloudDraft == null ? 280 : null,
                      decoration: InputDecoration(
                        hintText: l10n.t('compose.placeholder'),
                        border: InputBorder.none,
                        enabledBorder: InputBorder.none,
                        focusedBorder: InputBorder.none,
                        filled: false,
                        contentPadding: const EdgeInsets.symmetric(
                          horizontal: 2,
                          vertical: 4,
                        ),
                      ),
                    ),
                  const SizedBox(height: 12),
                  Row(
                    children: [
                      Expanded(
                        child: TextField(
                          key: const Key('compose-location-field'),
                          controller: _locationController,
                          readOnly: _draftWorking || _published,
                          maxLength: widget.cloudDraft == null ? 60 : null,
                          textInputAction: TextInputAction.next,
                          decoration: InputDecoration(
                            hintText: l10n.t('compose.location'),
                            counterText: '',
                            isDense: true,
                            prefixIcon: const Icon(
                              Icons.location_on_outlined,
                              size: 16,
                            ),
                            prefixIconConstraints: const BoxConstraints(
                              minWidth: 34,
                              minHeight: 34,
                            ),
                            contentPadding: const EdgeInsets.symmetric(
                              horizontal: 12,
                              vertical: 10,
                            ),
                            filled: true,
                            fillColor: social.surfaceSubtle,
                            border: OutlineInputBorder(
                              borderRadius: BorderRadius.circular(
                                AppRadius.pill,
                              ),
                              borderSide: BorderSide.none,
                            ),
                            enabledBorder: OutlineInputBorder(
                              borderRadius: BorderRadius.circular(
                                AppRadius.pill,
                              ),
                              borderSide: BorderSide.none,
                            ),
                            focusedBorder: OutlineInputBorder(
                              borderRadius: BorderRadius.circular(
                                AppRadius.pill,
                              ),
                              borderSide: BorderSide.none,
                            ),
                          ),
                        ),
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: TextField(
                          key: const Key('compose-tags-field'),
                          controller: _tagController,
                          readOnly:
                              _imageRequest != null ||
                              _draftWorking ||
                              _published,
                          maxLength: widget.cloudDraft == null ? 120 : null,
                          textInputAction: TextInputAction.done,
                          decoration: InputDecoration(
                            hintText: l10n.t('compose.tags'),
                            counterText: '',
                            isDense: true,
                            prefixIcon: const Icon(
                              Icons.tag_outlined,
                              size: 16,
                            ),
                            prefixIconConstraints: const BoxConstraints(
                              minWidth: 34,
                              minHeight: 34,
                            ),
                            contentPadding: const EdgeInsets.symmetric(
                              horizontal: 12,
                              vertical: 10,
                            ),
                            filled: true,
                            fillColor: social.surfaceSubtle,
                            border: OutlineInputBorder(
                              borderRadius: BorderRadius.circular(
                                AppRadius.pill,
                              ),
                              borderSide: BorderSide.none,
                            ),
                            enabledBorder: OutlineInputBorder(
                              borderRadius: BorderRadius.circular(
                                AppRadius.pill,
                              ),
                              borderSide: BorderSide.none,
                            ),
                            focusedBorder: OutlineInputBorder(
                              borderRadius: BorderRadius.circular(
                                AppRadius.pill,
                              ),
                              borderSide: BorderSide.none,
                            ),
                          ),
                        ),
                      ),
                    ],
                  ),
                  ..._attachmentQueue(l10n, theme),
                  ..._mediaControls(l10n, theme, social),
                  ..._pollAndDraftControls(),
                  if (_error != null) ...[
                    const SizedBox(height: 12),
                    Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 12,
                        vertical: 10,
                      ),
                      decoration: BoxDecoration(
                        color: theme.colorScheme.error.withValues(alpha: 0.1),
                        borderRadius: BorderRadius.circular(12),
                      ),
                      child: Row(
                        children: [
                          Icon(
                            Icons.error_outline,
                            size: 18,
                            color: theme.colorScheme.error,
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: Text(
                              _error!,
                              style: TextStyle(color: theme.colorScheme.error),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
