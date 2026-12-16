// 发帖与草稿编辑页面，支持独立发帖、回复帖、引用帖以及云端草稿恢复。
// 核心流程：整合纯文本 / Markdown 切换、本地离线草稿会话、云端草稿操作（`PostDraftActions`）、
// 图片/视频上传（支持 B13 分片上传与传统上传）、AI 写作助手、AI 图像 Alt 文本与话题建议及投票编辑。
// 关键不变量：通过 `_draftRevision`、token 会话 revision 与 `CancelToken` 严格隔离切号/切后端期间的在途异步操作，
// 且附带媒体后禁止在公开与非公开可见性域之间切换，防止私密附件路由与公开直链混用。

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

/// 发帖与草稿编辑页面。
///
/// 根据构造参数分别进入独立发帖、回复指定帖子（`replyToPostId`）、引用帖子（`quotedPostId`）
/// 或恢复云端草稿（`cloudDraft`）模式。
class ComposePostScreen extends ConsumerStatefulWidget {
  const ComposePostScreen({
    super.key,
    this.replyToPostId,
    this.quotedPostId,
    this.initialDraft,
    this.cloudDraft,
  });

  /// 回复模式下的目标帖子 ID；非空时禁用独立帖专属功能（Markdown、投票、云端草稿）。
  final int? replyToPostId;

  /// 引用模式下的目标帖子 ID；非空时同样视为非独立发帖。
  final int? quotedPostId;

  /// 外部预填的纯文本初始草稿（超过 280 字将被忽略）。
  final String? initialDraft;

  /// 从云端草稿箱恢复时传入的带会话作用域的草稿对象。
  final ScopedPostDraft? cloudDraft;

  @override
  ConsumerState<ComposePostScreen> createState() => _ComposePostScreenState();
}

class _ComposePostScreenState extends ConsumerState<ComposePostScreen> {
  /// 单篇帖子允许附带的最大媒体数量。
  static const _maxMedia = 4;

  /// 单个媒体文件允许上传的最大字节数（500 MiB）。
  static const _maxMediaBytes = 500 * 1024 * 1024;

  /// 纯文本正文输入控制器。
  final _controller = TextEditingController();

  /// 地理位置标签输入控制器。
  final _locationController = TextEditingController();

  /// 逗号/空格分隔的自定义话题标签输入控制器。
  final _tagController = TextEditingController();

  /// 本次编辑会话中新上传成功的媒体资产列表。
  final List<V2MediaAsset> _media = [];

  /// 私密域图片的本地内存字节缓存（因受鉴权内容路由保护，无法直接走公开 URL 预览）。
  final _privatePreviews = <V2MediaAsset, Uint8List>{};

  /// 本次会话中通过 AI 识图更新后的媒体 Alt 文本覆盖表（按 `mediaId` 索引）。
  final _imageAltTexts = <int, String?>{};

  /// 由 AI 图像描述弹窗确认加入的候选话题标签集合。
  final _imageTags = <String>{};

  /// 从云端草稿恢复的既有媒体 ID 列表（仅保留引用 ID，不重复拉取缩略图）。
  final _restoredMediaIds = <int>[];

  /// 当前关联的云端草稿实体；非空后由 `PostDraftActions` 接管保存与发布流程。
  V2PostDraft? _cloud;

  /// 首次恢复云端草稿时的输入快照，用于构造草稿保存载荷时保留未改动的元数据（如 `mentionUserIds`）。
  V2PostDraftInput? _initialCloudInput;

  /// `PostDraftActions` 是否正在执行云端草稿保存/发布等异步操作。
  bool _draftWorking = false;

  /// 云端草稿所属账号或后端作用域是否已过期（过期后页面锁定为空状态提示）。
  bool _cloudExpired = false;

  /// 当前在途媒体上传任务的取消令牌。
  CancelToken? _mediaUpload;

  /// 当前在途 AI 图像描述 / Alt 文本更新请求的取消令牌。
  CancelToken? _imageRequest;

  /// 正在执行 AI 识图或保存 Alt 文本的媒体 ID，用于展示对应缩略图的 loading 态。
  int? _imageMediaId;

  /// 当前打开的 AI 图像描述弹窗路由引用，便于会话切换或卸载时主动关闭。
  DialogRoute<_ImageDescriptionUpdate>? _imageDialog;

  /// 帖子可见性（`public` / `followers` / `mentioned` / `private`）。
  String _visibility = 'public';

  /// Markdown 模式下的源码文本。
  String _markdown = '';

  /// 是否处于 Markdown 长文编辑模式。
  bool _usingMarkdown = false;

  /// 当前附带的投票配置草稿；为空表示不附带投票。
  V2CreatePostPoll? _poll;

  /// 是否正在提交发布帖子请求。
  bool _busy = false;

  /// 是否正在上传媒体附件。
  bool _uploading = false;

  /// 是否正在删除远端媒体附件。
  bool _deleting = false;

  /// 是否已应用过 AI 写作助手返回的文本（切号时需一并清空防串号泄露）。
  bool _assistantApplied = false;

  /// 当前正文是否为尚未被用户手动编辑的 AI 写作助手结果，用于避免覆盖/误清本地草稿。
  bool _unmodifiedAssistantText = false;

  /// 绑定当前账号与后端地址的本地离线草稿会话。
  LocalPostDraftSession? _localDraft;

  /// 展示在底部错误横幅中的校验或接口错误文案。
  String? _error;

  /// B13 分片上传实时进度状态，用于在媒体区下方展示进度横幅。
  B13UploadProgress? _b13UploadProgress;

  /// 编辑会话作用域版本号；每次切号、切后端或变更回复目标时递增，用于使旧异步回调失效。
  int _draftRevision = 0;

  /// 解除 `tokenStoreProvider` 会话监听的回调。
  late final VoidCallback _stopSessionListener;

  /// 是否存在普通编辑异步任务（发布、上传、删媒体或 AI 识图）。
  bool get _regularWorking =>
      _busy || _uploading || _deleting || _imageRequest != null;

  /// 是否存在任意进行中的异步任务（含云端草稿操作）。
  bool get _working => _regularWorking || _draftWorking;

  /// 当前关联的云端草稿是否已经发布完成（发布后编辑器只读锁定）。
  bool get _published => _cloud?.status == PostDraftStatus.published;

  /// 编辑器整体是否处于锁定态（忙态或已发布）。
  bool get _editorLocked => _working || _published;

  /// 当前可见性是否为公开域。
  bool get _public => _visibility == 'public';

  /// 是否为独立发帖（非回复且非引用）。
  bool get _isStandalone =>
      widget.replyToPostId == null && widget.quotedPostId == null;

  /// 是否启用本地离线草稿自动存取（仅独立新帖且无外部/云端预填草稿时启用）。
  bool get _usesLocalDraft =>
      _isStandalone && widget.initialDraft == null && widget.cloudDraft == null;

  @override
  void initState() {
    super.initState();
    final draft = widget.initialDraft;
    if (draft != null && draft.length <= 280) _controller.text = draft;
    final cloud = widget.cloudDraft;
    if (cloud != null) {
      // 校验云端草稿是否仍属于当前账号与后端，避免跨账号误恢复他人草稿。
      _cloudExpired = !cloud.scope.isCurrent(ref);
      if (!_cloudExpired) _restoreCloudInput(cloud.draft);
    }
    final store = ref.read(tokenStoreProvider);
    var sessionRevision = store.revision;
    // 监听 token 会话版本变化：切号或刷新会话时立即清空本地草稿、作废云端草稿并取消在途媒体任务。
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
    // 后端地址配置变化时同步清理所有与原环境绑定的草稿与媒体。
    ref.listenManual(appConfigProvider, (_, _) {
      _dropLocalDraft();
      _expireCloudDraft();
      _clearAssistantDraft();
      _clearMediaScope();
      _openLocalDraft();
    });
    // 明确登出时清理本地草稿与媒体作用域；重新登录后重新打开本地草稿会话。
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

  /// 在满足独立发帖且认证状态稳定的前提下创建本地草稿会话，并决定是否触发历史回填。
  void _openLocalDraft() {
    if (!mounted || !_usesLocalDraft || _localDraft != null || _cloudExpired) {
      return;
    }
    final tokens = ref.read(tokenStoreProvider);
    final auth = ref.read(authSessionProvider);
    if (tokens.isSessionChanging || (!auth.loading && !auth.isAuthenticated)) {
      return;
    }
    final local = LocalPostDraftSession(
      storage: ref.read(localPostDraftStoreProvider),
      tokens: tokens,
      backend: ref.read(appConfigProvider).apiBaseUrl,
    );
    setState(() => _localDraft = local);
    // 若用户已在会话建立前输入内容或切入 Markdown，则禁止旧草稿覆盖当前输入。
    if (_controller.text.isNotEmpty || _usingMarkdown) {
      local.preventRestore();
    } else {
      unawaited(_restoreLocalDraft(local));
    }
  }

  /// 异步读取并回填本地持久化草稿；通过对象引用 `identical` 与 `canRestore` 防止竞态覆盖。
  Future<void> _restoreLocalDraft(LocalPostDraftSession local) async {
    final saved = await local.restore();
    if (saved == null ||
        !mounted ||
        !identical(_localDraft, local) ||
        !local.canRestore) {
      return;
    }
    local.acceptRestored(saved);
    setState(() {
      _usingMarkdown = saved.markdown;
      if (saved.markdown) {
        _markdown = saved.text;
      } else {
        _controller.text = saved.text;
      }
    });
  }

  /// 使当前本地草稿会话失效并清空输入，防止账号切换后草稿跨会话泄露。
  void _dropLocalDraft() {
    if (_localDraft == null) return;
    _localDraft?.invalidate();
    _localDraft = null;
    _controller.clear();
    _unmodifiedAssistantText = false;
  }

  /// 将当前正文及模式写入本地草稿缓存，同时解除“未修改 AI 助手文本”标记。
  void _cacheLocalText() {
    _unmodifiedAssistantText = false;
    _localDraft?.update((
      text: _usingMarkdown ? _markdown : _controller.text,
      markdown: _usingMarkdown,
    ));
  }

  /// 经二次确认后清空编辑器并删除本地持久化草稿；删除失败时弹出提示。
  Future<void> _discardLocalDraft() async {
    final local = _localDraft;
    if (local == null || _editorLocked) return;
    final l10n = AppLocalizations.of(context);
    final confirmed = await confirmDraftAction(
      context,
      'draft.discard_local',
      l10n.t('draft.confirm_discard_local'),
    );
    if (!confirmed || !mounted || !identical(_localDraft, local)) return;
    setState(() {
      _controller.clear();
      _markdown = '';
      _usingMarkdown = false;
      _unmodifiedAssistantText = false;
    });
    final cleared = await local.discard();
    if (!cleared && mounted && identical(_localDraft, local)) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.t('draft.discard_local_error'))),
      );
    }
  }

  /// 取消在途媒体上传与 AI 识图任务，递增 `_draftRevision` 并重置媒体/投票/Markdown 状态。
  void _clearMediaScope() {
    if (!mounted) return;
    _mediaUpload?.cancel();
    _mediaUpload = null;
    _cancelImageDescription();
    setState(() {
      _draftRevision++;
      _media.clear();
      _restoredMediaIds.clear();
      _privatePreviews.clear();
      _imageAltTexts.clear();
      _imageTags.clear();
      _imageMediaId = null;
      _poll = null;
      _markdown = '';
      _usingMarkdown = false;
      _busy = _uploading = _deleting = false;
      _b13UploadProgress = null;
      _draftWorking = false;
      _error = null;
    });
  }

  /// 标记当前云端草稿因会话或环境变更而过期，清空相关表单控件。
  void _expireCloudDraft() {
    if (_cloud == null && widget.cloudDraft == null && !_draftWorking) return;
    _controller.clear();
    _locationController.clear();
    _tagController.clear();
    _initialCloudInput = null;
    _cloud = null;
    _cloudExpired = true;
  }

  /// 将云端草稿载荷完整回填到表单控制器与状态字段。
  void _restoreCloudInput(V2PostDraft draft) {
    final input = draft.payload;
    _cloud = draft;
    _initialCloudInput = input;
    _controller.text = input.content;
    _usingMarkdown = input.markdown != null;
    _markdown = input.markdown ?? '';
    _visibility = input.visibility;
    _locationController.text = input.location;
    _tagController.text = input.tags.join(', ');
    _restoredMediaIds.addAll(input.mediaIds);
    _poll = input.poll;
  }

  /// 汇总云端草稿恢复的旧媒体 ID 与本次新上传的媒体 ID。
  List<int> _mediaIds() => [
    ..._restoredMediaIds,
    ..._media.map((item) => item.mediaId),
  ];

  /// 构造提交给云端草稿接口的表单快照。
  ///
  /// 当 Markdown 正文或标签输入未发生变化时，优先复用 `_initialCloudInput` 的原始值，
  /// 避免草稿重新保存时丢失摘要或已解析的 `@mention` 列表。
  V2PostDraftInput _readCloudInput() {
    final previous = _initialCloudInput;
    final oldTags = previous?.tags ?? [];
    return V2PostDraftInput(
      content: _usingMarkdown && isValidPostMarkdown(_markdown)
          ? previous?.markdown == _markdown
                ? previous!.content
                : postMarkdownExcerpt(_markdown)
          : _controller.text,
      markdown: _usingMarkdown ? _markdown : null,
      visibility: _visibility,
      location: _locationController.text,
      tags:
          previous != null &&
              _tagController.text == oldTags.join(', ') &&
              _imageTags.isEmpty
          ? oldTags
          : _tagNames(),
      mentionUserIds: previous?.mentionUserIds ?? [],
      mediaIds: _mediaIds(),
      poll: _poll,
    );
  }

  /// 切换纯文本与 Markdown 模式，并在目标缓冲区为空时自动迁移已有内容或摘要。
  void _setMarkdownMode(bool value) {
    setState(() {
      if (value && _markdown.isEmpty) _markdown = _controller.text;
      if (!value &&
          _controller.text.isEmpty &&
          isValidPostMarkdown(_markdown)) {
        _controller.text = postMarkdownExcerpt(_markdown);
      }
      _usingMarkdown = value;
      _error = null;
    });
    _cacheLocalText();
  }

  /// 打开云端草稿箱，并按草稿是否归属小组路由至本页或小组详情恢复编辑。
  Future<void> _openCloudDrafts() async {
    if (_working || !requireAuthenticatedAction(context, ref)) return;
    final store = ref.read(tokenStoreProvider);
    if (store.isSessionChanging) return;
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => PostDraftsScreen(
          openEditor: (context, draft) async {
            await Navigator.of(context).push<void>(
              MaterialPageRoute(
                builder: (_) => draft.draft.payload.groupId == null
                    ? ComposePostScreen(cloudDraft: draft)
                    : GroupDetailScreen.resumeDraft(resumeDraft: draft),
              ),
            );
          },
        ),
      ),
    );
  }

  /// 校验页面仍存活且草稿作用域版本号未因切号或重置发生变更。
  bool _isCurrent(int revision) => mounted && revision == _draftRevision;

  /// 清理由初始参数或 AI 写作助手注入的正文文本。
  void _clearAssistantDraft() {
    if (widget.initialDraft != null || _assistantApplied) _controller.clear();
    _assistantApplied = false;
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

  /// 取消在途 AI 识图请求，并通过微任务安全移除尚未关闭的图像描述弹窗。
  void _cancelImageDescription() {
    _imageRequest?.cancel();
    _imageRequest = null;
    final dialog = _imageDialog;
    _imageDialog = null;
    if (dialog != null) {
      scheduleMicrotask(() {
        if (dialog.isActive) dialog.navigator?.removeRoute(dialog);
      });
    }
  }

  /// 选择并上传图片或视频附件。
  ///
  /// 依次校验数量与体积上限，根据可见性设置公开/私密域（`'post'`），
  /// 并依据特性开关及平台文件句柄形式（字节数组 / Web 流 / 本地文件路径）分发至 B13 分片上传或标准上传接口。
  Future<void> _pickMedia(FileType type) async {
    if (_working || !requireAuthenticatedAction(context, ref)) return;
    if (ref.read(tokenStoreProvider).isSessionChanging) return;
    final revision = _draftRevision;
    // 非公开帖子必须使用 `post` 受保护域上传，确保未授权用户无法通过公开直链访问。
    final scope = _public ? null : 'post';
    final isVideo = type == FileType.video;
    final mediaType = isVideo ? 'video' : 'image';
    final cancel = CancelToken();
    _mediaUpload = cancel;
    setState(() {
      _uploading = true;
      _error = null;
    });
    try {
      final result = await FilePicker.platform.pickFiles(
        type: type,
        allowMultiple: true,
        withData: !isVideo,
        withReadStream: isVideo && kIsWeb,
      );
      if (!_isCurrent(revision) || result == null) return;
      if (_mediaIds().length + result.files.length > _maxMedia) {
        setState(
          () => _error = AppLocalizations.of(context).t('compose.media_limit'),
        );
        return;
      }
      if (result.files.any((file) => file.size > _maxMediaBytes)) {
        setState(
          () => _error = AppLocalizations.of(context).t('compose.media_size'),
        );
        return;
      }
      final api = ref.read(mediaApiProvider);
      final b13Enabled = ref.read(b13MediaMultipartEnabledProvider);
      final b13Api = b13Enabled ? ref.read(b13MediaUploadApiProvider) : null;
      final b13Scope = B13AccessScope.fromWire(scope);
      void updateB13Progress(B13UploadProgress progress) {
        if (_isCurrent(revision) && mounted) {
          setState(() => _b13UploadProgress = progress);
        }
      }

      // 逐个上传所选文件：优先内存字节，其次 Web 视频流，最后原生端本地路径。
      for (final f in result.files) {
        final V2MediaAsset asset;
        final stream = f.readStream;
        if (f.bytes != null) {
          asset = b13Api != null
              ? await b13Api.uploadBytes(
                  bytes: f.bytes!,
                  fileName: f.name,
                  mediaType: mediaType,
                  accessScope: b13Scope,
                  cancelToken: cancel,
                  onProgress: updateB13Progress,
                )
              : await api.uploadBytes(
                  bytes: f.bytes!,
                  fileName: f.name,
                  mediaType: mediaType,
                  accessScope: scope,
                  cancelToken: cancel,
                );
        } else if (stream != null) {
          asset = await api.uploadStream(
            chunks: stream,
            length: f.size,
            fileName: f.name,
            mediaType: mediaType,
            accessScope: scope,
            cancelToken: cancel,
          );
        } else if (!kIsWeb && f.path != null) {
          asset = b13Api != null
              ? await b13Api.uploadFile(
                  file: File(f.path!),
                  mediaType: mediaType,
                  accessScope: b13Scope,
                  cancelToken: cancel,
                  onProgress: updateB13Progress,
                )
              : await api.uploadFile(
                  file: File(f.path!),
                  mediaType: mediaType,
                  accessScope: scope,
                  cancelToken: cancel,
                );
        } else {
          continue;
        }
        if (!_isCurrent(revision)) return;
        setState(() {
          _media.add(asset);
          if (_b13UploadProgress?.stage == B13UploadStage.completed) {
            _b13UploadProgress = null;
          }
          // 私密图片缓存本地原始字节供预览，避免渲染时走受保护内容接口失败。
          if (scope != null && !isVideo && f.bytes != null) {
            _privatePreviews[asset] = f.bytes!;
          }
        });
      }
    } catch (e) {
      if (!_isCurrent(revision)) return;
      setState(() {
        // 401 时提示用户重试媒体上传，避免暴露底层鉴权细节。
        _error = e is ApiException && e.statusCode == 401
            ? AppLocalizations.of(context).t('compose.media_retry')
            : ErrorView.describe(context, e);
      });
    } finally {
      if (_isCurrent(revision)) {
        _mediaUpload = null;
        setState(() => _uploading = false);
      }
    }
  }

  /// 移除已上传媒体；仅当媒体未被当前云端草稿持久化引用时才调用服务端删除接口。
  Future<void> _removeMedia(V2MediaAsset asset) async {
    if (_working || !requireAuthenticatedAction(context, ref)) return;
    final revision = _draftRevision;
    setState(() {
      _deleting = true;
      _error = null;
    });
    try {
      // 若该附件已被云端草稿引用，保留远端文件直到草稿重新保存或销毁，避免产生悬空引用。
      if (!(_cloud?.payload.mediaIds.contains(asset.mediaId) ?? false)) {
        await ref.read(mediaApiProvider).deleteMedia(asset.mediaId);
      }
      if (!_isCurrent(revision)) return;
      setState(() {
        _media.remove(asset);
        _privatePreviews.remove(asset);
        _imageAltTexts.remove(asset.mediaId);
      });
    } catch (error) {
      if (!_isCurrent(revision)) return;
      setState(() {
        // 409 表示媒体已被其他帖子或草稿占用，不可删除。
        _error = error is ApiException && error.statusCode == 409
            ? AppLocalizations.of(context).t('compose.media_in_use')
            : ErrorView.describe(context, error);
      });
    } finally {
      if (_isCurrent(revision)) setState(() => _deleting = false);
    }
  }

  /// 对指定图片调用 AI 识图接口生成无障碍 Alt 文本与话题建议，经弹窗确认后写回服务端与本地标签。
  Future<void> _describeImage(V2MediaAsset asset) async {
    if (_working ||
        !MediaApi.canDescribe(asset) ||
        !requireAuthenticatedAction(context, ref)) {
      return;
    }
    final store = ref.read(tokenStoreProvider);
    if (store.isSessionChanging) return;
    final revision = _draftRevision;
    final session = store.revision;
    final cancel = CancelToken();
    final api = ref.read(mediaApiProvider);
    final language = AppLocalizations.of(context).locale.languageCode;
    // 多重有效性守卫：校验草稿版本、登录会话、取消状态以及目标媒体仍在列表中。
    bool current() =>
        _isCurrent(revision) &&
        !store.isSessionChanging &&
        store.revision == session &&
        !cancel.isCancelled &&
        _media.contains(asset);

    setState(() {
      _imageRequest = cancel;
      _imageMediaId = asset.mediaId;
      _error = null;
    });
    try {
      final suggestion = await api.describeImage(
        asset.mediaId,
        locale: language == 'en' ? 'en' : 'zh',
        cancelToken: cancel,
      );
      if (!current()) return;
      // 过滤已存在的标签（大小写不敏感）并计算还能追加的标签配额。
      final existing = _tagNames().map((tag) => tag.toLowerCase()).toSet();
      final capacity = maxDraftTags - existing.length;
      final topics = suggestion.tags
          .where((tag) => existing.add(tag.toLowerCase()))
          .toList();
      final navigator = Navigator.of(context, rootNavigator: true);
      final dialog = DialogRoute<_ImageDescriptionUpdate>(
        context: context,
        builder: (_) => _ImageDescriptionDialog(
          altText: suggestion.altText,
          topics: topics,
          maxTopics: capacity,
        ),
      );
      _imageDialog = dialog;
      setState(() => _imageMediaId = null);
      final update = await navigator.push(dialog);
      if (identical(_imageDialog, dialog)) _imageDialog = null;
      if (!current() || update == null) return;
      setState(() => _imageMediaId = asset.mediaId);
      final saved = await api.updateAltText(
        asset.mediaId,
        update.altText,
        cancelToken: cancel,
      );
      if (!current()) return;
      setState(() {
        _imageAltTexts[asset.mediaId] = saved;
        _imageTags.addAll(update.tags);
      });
    } catch (error) {
      if (!current()) return;
      setState(() => _error = ErrorView.describe(context, error));
    } finally {
      if (current()) {
        setState(() {
          _imageRequest = null;
          _imageMediaId = null;
        });
      }
    }
  }

  /// 校验正文/Markdown、媒体与投票配置后发布新帖；成功后清理本地草稿并返回新帖对象。
  Future<void> _publish() async {
    if (_working || _cloud != null || _cloudExpired) return;
    final markdown = _usingMarkdown ? _markdown : null;
    if (markdown != null && !isValidPostMarkdown(markdown)) {
      setState(
        () => _error = AppLocalizations.of(context).t('post.markdown.invalid'),
      );
      return;
    }
    final content = markdown == null
        ? _controller.text.trim()
        : postMarkdownExcerpt(markdown);
    if (content.isEmpty && _media.isEmpty) return;
    final poll = _poll;
    if (poll != null && !poll.isValid) {
      setState(() {
        _error = AppLocalizations.of(context).t(
          poll.hasValidOptions
              ? 'poll.invalid_deadline'
              : 'poll.invalid_options',
        );
      });
      return;
    }
    if (!requireAuthenticatedAction(context, ref)) return;
    if (ref.read(tokenStoreProvider).isSessionChanging) return;
    final revision = _draftRevision;
    final local = _localDraft;
    // 若当前内容是未经手动修改的 AI 助手文本，发布时保留原本地草稿快照不误删。
    final publishedLocal = _unmodifiedAssistantText ? null : local?.snapshot;
    local?.preventRestore();
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final post = await ref
          .read(postsApiProvider)
          .createPost(
            content: content,
            visibility: _visibility,
            replyToPostId: widget.replyToPostId,
            quotedPostId: widget.quotedPostId,
            mediaIds: _mediaIds(),
            location: _locationController.text.trim().isEmpty
                ? null
                : _locationController.text.trim(),
            tags: _tagNames(),
            poll: poll,
            markdown: markdown,
          );
      unawaited(local?.clearPublished(publishedLocal));
      if (!_isCurrent(revision)) return;
      Navigator.of(context).pop(post);
    } catch (e) {
      if (!_isCurrent(revision)) return;
      setState(() {
        // 遇到超时/断网导致的未确认发布异常，提示用户确认时间线以免重复发帖。
        _error = e is UnconfirmedPostError
            ? AppLocalizations.of(context).t('compose.publish_unconfirmed')
            : ErrorView.describe(context, e);
      });
    } finally {
      if (_isCurrent(revision)) setState(() => _busy = false);
    }
  }

  /// 跳转 AI 写作助手；返回后仅在会话未变且原正文未被改动、字数 <= 280 时采纳生成文本。
  Future<void> _openWritingAssistant() async {
    if (_working || !requireAuthenticatedAction(context, ref)) return;
    final store = ref.read(tokenStoreProvider);
    if (store.isSessionChanging) return;
    final revision = _draftRevision;
    final session = store.revision;
    final source = _controller.text;
    _localDraft?.preventRestore();
    bool current() =>
        _isCurrent(revision) &&
        !store.isSessionChanging &&
        store.revision == session &&
        _controller.text == source;
    final result = await Navigator.of(context).push<String>(
      MaterialPageRoute<String>(
        builder: (_) => AiWritingScreen(composerDraft: current() ? source : ''),
      ),
    );
    if (!current() ||
        result == null ||
        result.trim().isEmpty ||
        result.length > 280) {
      return;
    }
    _assistantApplied = true;
    _unmodifiedAssistantText = true;
    _controller.value = TextEditingValue(
      text: result,
      selection: TextSelection.collapsed(offset: result.length),
    );
  }

  /// 校验能否切换到目标可见性：一旦已有附件，仅允许在同属公开域或同属私密域的选项间切换。
  bool _canSelectVisibility(String value) =>
      _mediaIds().isEmpty || (value == 'public') == _public;

  /// 读取媒体的有效无障碍描述文本（优先返回本会话 AI 编辑后的覆盖值）。
  String? _altTextFor(V2MediaAsset asset) =>
      _imageAltTexts.containsKey(asset.mediaId)
      ? _imageAltTexts[asset.mediaId]
      : asset.altText;

  /// 构建单个附件缩略图：视频展示图标占位，受保护图片走内存字节缓存，公开图片走网络加载。
  Widget _mediaPreview(V2MediaAsset asset, ThemeData theme) {
    if (asset.isVideo) {
      return Tooltip(
        message: asset.fileName,
        child: ColoredBox(
          color: theme.colorScheme.surfaceContainerHighest,
          child: Icon(
            asset.usesContentRoute ? Icons.lock_outline : Icons.movie_outlined,
            color: theme.colorScheme.onSurfaceVariant,
          ),
        ),
      );
    }
    final placeholder = ColoredBox(
      color: theme.colorScheme.surfaceContainerHighest,
      child: Icon(
        asset.usesContentRoute
            ? Icons.lock_outline
            : Icons.broken_image_outlined,
        color: theme.colorScheme.onSurfaceVariant,
      ),
    );
    if (asset.usesContentRoute) {
      final bytes = _privatePreviews[asset];
      return bytes == null
          ? placeholder
          : Image.memory(
              bytes,
              fit: BoxFit.cover,
              semanticLabel: _altTextFor(asset),
              errorBuilder: (_, _, _) => placeholder,
            );
    }
    return Image.network(
      ref.read(assetUrlResolverProvider).resolve(asset.publicUrl),
      fit: BoxFit.cover,
      semanticLabel: _altTextFor(asset),
      errorBuilder: (_, _, _) => placeholder,
    );
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final social = SocialColors.of(context);
    // 云端草稿作用域失效（如切换账号/环境）时直接拦截编辑，避免跨上下文误提交。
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
        actions: [
          if (_isStandalone && widget.cloudDraft == null)
            IconButton(
              tooltip: l10n.t('draft.title'),
              onPressed: _working ? null : _openCloudDrafts,
              icon: const Icon(Icons.inventory_2_outlined),
            ),
          if (_localDraft != null)
            IconButton(
              key: const Key('post-local-draft-discard'),
              tooltip: l10n.t('draft.discard_local'),
              onPressed: _editorLocked ? null : _discardLocalDraft,
              icon: const Icon(Icons.delete_outline),
            ),
          if (_cloud == null)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              child: ValueListenableBuilder<TextEditingValue>(
                valueListenable: _controller,
                builder: (context, value, child) {
                  final empty =
                      !_usingMarkdown &&
                      value.text.trim().isEmpty &&
                      _media.isEmpty;
                  return FilledButton(
                    onPressed: _working || empty ? null : _publish,
                    child: child,
                  );
                },
                child: _busy
                    ? const SizedBox(
                        height: 16,
                        width: 16,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : Text(l10n.t('compose.publish')),
              ),
            ),
        ],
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
                  // 正文输入区：独立发帖支持纯文本与 Markdown 长文模式切换。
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
                  // 位置与话题标签双列元数据输入框。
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
                  // AI 识图建议并采纳的话题标签芯片，实时高亮已生效标签并支持移除。
                  if (_imageTags.isNotEmpty)
                    ListenableBuilder(
                      listenable: Listenable.merge([
                        _controller,
                        _tagController,
                      ]),
                      builder: (context, _) {
                        final applied = _tagNames().toSet();
                        return Wrap(
                          spacing: 8,
                          children: [
                            for (final tag in _imageTags)
                              InputChip(
                                label: Text('#$tag'),
                                selected: applied.contains(tag),
                                showCheckmark: false,
                                onDeleted: _editorLocked
                                    ? null
                                    : () => setState(
                                        () => _imageTags.remove(tag),
                                      ),
                              ),
                          ],
                        );
                      },
                    ),
                  // 从云端草稿恢复的既有附件 ID 芯片列表。
                  if (_restoredMediaIds.isNotEmpty)
                    Wrap(
                      spacing: 8,
                      children: [
                        for (final id in _restoredMediaIds)
                          InputChip(
                            label: Text(
                              l10n
                                  .t('draft.attachment')
                                  .replaceFirst('{id}', '$id'),
                            ),
                            onDeleted: _editorLocked
                                ? null
                                : () => setState(
                                    () => _restoredMediaIds.remove(id),
                                  ),
                          ),
                      ],
                    ),
                  // 本次上传成功的媒体横向缩略图预览区。
                  if (_media.isNotEmpty) ...[
                    const SizedBox(height: 12),
                    SizedBox(
                      height: _media.any((asset) => _altTextFor(asset) != null)
                          ? 124
                          : 100,
                      child: ListView.separated(
                        scrollDirection: Axis.horizontal,
                        itemCount: _media.length,
                        separatorBuilder: (_, _) => const SizedBox(width: 8),
                        itemBuilder: (_, i) {
                          final asset = _media[i];
                          return _mediaTile(asset, theme, l10n);
                        },
                      ),
                    ),
                  ],
                  // B13 分片上传进度或失败重试横幅。
                  if (ref.watch(b13MediaMultipartEnabledProvider) &&
                      _b13UploadProgress != null &&
                      (_uploading ||
                          _b13UploadProgress!.stage ==
                              B13UploadStage.failed)) ...[
                    const SizedBox(height: 10),
                    B13UploadProgressBanner(
                      progress: _b13UploadProgress!,
                      onCancel: () {
                        _mediaUpload?.cancel();
                        setState(() => _b13UploadProgress = null);
                      },
                      onRetry: () => setState(() => _b13UploadProgress = null),
                    ),
                  ],
                  const SizedBox(height: 8),
                  // 底部操作工具栏：图片/视频上传、AI 写作助手入口与可见性下拉选择器。
                  Row(
                    children: [
                      IconButton(
                        onPressed:
                            _editorLocked || _mediaIds().length >= _maxMedia
                            ? null
                            : () => _pickMedia(FileType.image),
                        tooltip: l10n.t('compose.media'),
                        color: theme.colorScheme.primary,
                        icon: _uploading
                            ? const SizedBox(
                                width: 16,
                                height: 16,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
                              )
                            : const Icon(Icons.photo_outlined),
                      ),
                      IconButton(
                        onPressed:
                            _editorLocked || _mediaIds().length >= _maxMedia
                            ? null
                            : () => _pickMedia(FileType.video),
                        tooltip: l10n.t('compose.video'),
                        color: theme.colorScheme.primary,
                        icon: const Icon(Icons.video_file_outlined),
                      ),
                      IconButton(
                        onPressed: _editorLocked || _usingMarkdown
                            ? null
                            : _openWritingAssistant,
                        tooltip: l10n.t('ai.writing.title'),
                        color: theme.colorScheme.primary,
                        icon: const Icon(Icons.psychology_alt_outlined),
                      ),
                      const Spacer(),
                      Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 12,
                          vertical: 4,
                        ),
                        decoration: BoxDecoration(
                          color: social.surfaceSubtle,
                          borderRadius: BorderRadius.circular(AppRadius.pill),
                        ),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Icon(
                              _public ? Icons.public : Icons.lock_outline,
                              size: 16,
                              color: theme.colorScheme.onSurfaceVariant,
                            ),
                            const SizedBox(width: 6),
                            DropdownButton<String>(
                              key: const Key('compose-visibility-field'),
                              value: _visibility,
                              underline: const SizedBox.shrink(),
                              isDense: true,
                              onChanged: _editorLocked
                                  ? null
                                  : (value) {
                                      if (value != null &&
                                          _canSelectVisibility(value)) {
                                        setState(() => _visibility = value);
                                      }
                                    },
                              items: [
                                DropdownMenuItem(
                                  value: 'public',
                                  enabled: _canSelectVisibility('public'),
                                  child: Text(l10n.t('common.public')),
                                ),
                                DropdownMenuItem(
                                  value: 'followers',
                                  enabled: _canSelectVisibility('followers'),
                                  child: Text(l10n.t('common.followers_only')),
                                ),
                                DropdownMenuItem(
                                  value: 'mentioned',
                                  enabled: _canSelectVisibility('mentioned'),
                                  child: Text(l10n.t('common.mentioned_only')),
                                ),
                                DropdownMenuItem(
                                  value: 'private',
                                  enabled: _canSelectVisibility('private'),
                                  child: Text(l10n.t('common.private')),
                                ),
                              ],
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                  if (_mediaIds().isNotEmpty)
                    Text(
                      l10n.t('compose.media_visibility_locked'),
                      textAlign: TextAlign.end,
                      style: theme.textTheme.bodySmall,
                    ),
                  // 独立发帖专属扩展模块：投票配置器与云端草稿保存/发布操作栏。
                  if (_isStandalone)
                    PostPollComposer(
                      key: ValueKey(_draftRevision),
                      initial: _initialCloudInput?.poll,
                      enabled: !_editorLocked,
                      onChanged: (poll) => setState(() {
                        _poll = poll;
                        _error = null;
                      }),
                    ),
                  if (_isStandalone)
                    PostDraftActions(
                      key: ValueKey(('cloud', _draftRevision)),
                      initial: widget.cloudDraft,
                      readInput: _readCloudInput,
                      enabled: !_regularWorking,
                      onWorkingChanged: (working) =>
                          setState(() => _draftWorking = working),
                      onChanged: (draft) {
                        setState(() => _cloud = draft);
                        final local = _localDraft;
                        // 云端草稿正式发布后同步清理对应本地离线草稿，避免下次重进重复恢复。
                        if (draft.status == PostDraftStatus.published &&
                            local != null &&
                            !_unmodifiedAssistantText) {
                          unawaited(local.clearPublished(local.snapshot));
                        }
                      },
                    ),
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

  /// 提取并合并正文内 `#tag`、标签输入框以及 AI 图像建议标签，统一规范化与去重。
  List<String> _tagNames() {
    return draftTagNames(
      content: _usingMarkdown && isValidPostMarkdown(_markdown)
          ? postMarkdownExcerpt(_markdown)
          : _controller.text,
      tags: _tagController.text,
      imageTags: _imageTags,
    );
  }

  /// 构建单个媒体附件卡片：含预览图、右上角移除按钮、左下角 AI 识图入口及底部 Alt 文本展示。
  Widget _mediaTile(
    V2MediaAsset asset,
    ThemeData theme,
    AppLocalizations l10n,
  ) {
    final describing = _imageMediaId == asset.mediaId;
    final altText = _altTextFor(asset);
    return SizedBox(
      width: 100,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          SizedBox(
            height: 100,
            child: Stack(
              fit: StackFit.expand,
              children: [
                ClipRRect(
                  borderRadius: BorderRadius.circular(12),
                  child: _mediaPreview(asset, theme),
                ),
                Positioned(
                  top: 4,
                  right: 4,
                  child: InkWell(
                    key: ValueKey('compose-remove-media-${asset.mediaId}'),
                    onTap: _editorLocked ? null : () => _removeMedia(asset),
                    customBorder: const CircleBorder(),
                    child: const CircleAvatar(
                      radius: 12,
                      backgroundColor: Colors.black54,
                      child: Icon(Icons.close, size: 14, color: Colors.white),
                    ),
                  ),
                ),
                if (MediaApi.canDescribe(asset))
                  Positioned(
                    bottom: 4,
                    left: 4,
                    child: IconButton.filledTonal(
                      onPressed: _editorLocked
                          ? null
                          : () => _describeImage(asset),
                      tooltip: l10n.t('compose.image_description'),
                      icon: describing
                          ? const SizedBox(
                              width: 16,
                              height: 16,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            )
                          : const Icon(Icons.auto_awesome_outlined),
                    ),
                  ),
              ],
            ),
          ),
          if (altText != null)
            Flexible(
              child: Tooltip(
                message: altText,
                child: Text(
                  altText,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: theme.textTheme.bodySmall,
                ),
              ),
            ),
        ],
      ),
    );
  }
}

/// AI 图像描述确认弹窗返回的结果记录（更新后的 Alt 文本与用户勾选的话题标签列表）。
typedef _ImageDescriptionUpdate = ({String altText, List<String> tags});

/// AI 图像无障碍描述（Alt 文本）与推荐话题二次确认弹窗。
///
/// 允许用户编辑识别出的 Alt 文本，并在不超过 `maxTopics` 剩余标签配额的前提下勾选话题。
class _ImageDescriptionDialog extends StatefulWidget {
  const _ImageDescriptionDialog({
    required this.altText,
    required this.topics,
    required this.maxTopics,
  });

  /// AI 预生成的初始无障碍描述文本。
  final String altText;

  /// 去重后的候选话题标签列表。
  final List<String> topics;

  /// 当前帖子剩余可追加的话题数量上限。
  final int maxTopics;

  @override
  State<_ImageDescriptionDialog> createState() =>
      _ImageDescriptionDialogState();
}

class _ImageDescriptionDialogState extends State<_ImageDescriptionDialog> {
  /// 用户正在编辑的 Alt 文本。
  late String _altText = widget.altText;

  /// 当前勾选的话题集合，默认按配额预选前 `maxTopics` 项。
  late final Set<String> _selected = widget.topics
      .take(widget.maxTopics)
      .toSet();

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final valid = MediaApi.validAltText(_altText);
    return AlertDialog(
      scrollable: true,
      title: Text(l10n.t('compose.image_suggestions')),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          TextFormField(
            initialValue: widget.altText,
            minLines: 2,
            maxLines: 4,
            decoration: InputDecoration(
              labelText: l10n.t('compose.image_alt_text'),
              errorText: valid ? null : l10n.t('compose.image_alt_invalid'),
            ),
            onChanged: (value) => setState(() => _altText = value),
          ),
          if (widget.topics.isNotEmpty) ...[
            const SizedBox(height: 16),
            Text(l10n.t('compose.image_topics')),
            if (widget.topics.length > widget.maxTopics)
              Text(
                l10n
                    .t('compose.image_topics_limit')
                    .replaceAll('{count}', '${widget.maxTopics}'),
              ),
            Wrap(
              spacing: 8,
              children: [
                for (final topic in widget.topics)
                  FilterChip(
                    label: Text('#$topic'),
                    selected: _selected.contains(topic),
                    onSelected:
                        _selected.contains(topic) ||
                            _selected.length < widget.maxTopics
                        ? (selected) => setState(() {
                            if (selected) {
                              _selected.add(topic);
                            } else {
                              _selected.remove(topic);
                            }
                          })
                        : null,
                  ),
              ],
            ),
          ],
        ],
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: Text(l10n.t('common.cancel')),
        ),
        FilledButton(
          onPressed: valid
              ? () => Navigator.of(
                  context,
                ).pop((altText: _altText, tags: _selected.toList()))
              : null,
          child: Text(l10n.t('compose.image_apply')),
        ),
      ],
    );
  }
}
