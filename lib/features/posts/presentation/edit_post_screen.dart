// 已发布帖子编辑页面：支持加载原帖并校验作者编辑权限（`canDelete`），按差异（diff）提交
// 正文/Markdown、位置、标签、可见性、语言与附件保留清单更新。
// 内置登录态与 API 实例变更熔断（`_expire`），以及“转为公开帖子时移除受鉴权私有附件”的二次确认保护。

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/status_views.dart';
import '../data/posts_api.dart';
import '../domain/post_draft_metadata.dart';
import '../domain/post_markdown.dart';
import '../domain/post_models.dart';
import 'post_markdown_field.dart';

/// 编辑既有帖子的全屏页面；保存成功后通过 `Navigator.pop(updated)` 返回最新 `V2Post` 并同步 `savedPostProvider`。
class EditPostScreen extends ConsumerStatefulWidget {
  const EditPostScreen({super.key, required this.postId});

  final int postId;

  @override
  ConsumerState<EditPostScreen> createState() => _EditPostScreenState();
}

class _EditPostScreenState extends ConsumerState<EditPostScreen> {
  final _controller = TextEditingController();
  final _locationController = TextEditingController();
  final _tagController = TextEditingController();
  final _removedMediaIds = <int>{};
  V2Post? _post;
  String _visibility = 'public';
  String _language = 'zh';
  String _markdown = '';
  bool _usingMarkdown = false;
  bool _loading = true;
  bool _saving = false;
  bool _expired = false;
  Object? _error;
  late final VoidCallback _stopListening;

  /// 仅独立原创普通帖（非回复、引用、转发）允许切换 Markdown 长文模式。
  bool get _canUseMarkdown => switch (_post?.postType) {
    'post' || 'normal' => _post?.replyToPostId == null &&
        _post?.quotedPostId == null &&
        _post?.repostOfPostId == null,
    _ => false,
  };

  @override
  void initState() {
    super.initState();
    final tokens = ref.read(tokenStoreProvider);
    _expired = tokens.isSessionChanging;
    // 监听账号切换/登出事件，一旦会话变化立即清空表单并锁死编辑页，防止跨账号误提交。
    _stopListening = tokens.listenSessionChanges(_expire);
    _load();
  }

  /// 会话变更、API 实例替换或 `postId` 改变时触发的熔断逻辑：清空全部编辑状态并停止提交。
  void _expire() {
    if (!mounted || _expired) return;
    setState(() {
      _expired = true;
      _post = null;
      _loading = _saving = false;
      _controller.clear();
      _locationController.clear();
      _tagController.clear();
      _removedMediaIds.clear();
      _markdown = '';
      _usingMarkdown = false;
    });
  }

  @override
  void didUpdateWidget(covariant EditPostScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.postId != widget.postId) _expire();
  }

  @override
  void dispose() {
    _stopListening();
    _controller.dispose();
    _locationController.dispose();
    _tagController.dispose();
    super.dispose();
  }

  /// 拉取待编辑帖子并验证目标 ID 匹配与可编辑权限（`viewerState.canDelete`），随后回填全部表单控件。
  Future<void> _load() async {
    if (_expired) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final post = await ref.read(postsApiProvider).getPost(widget.postId);
      if (!mounted || _expired) return;
      // 仅允许具备删除/编辑权的作者进入编辑态，否则按异常处理阻断界面。
      if (post.postId != widget.postId || !post.viewerState.canDelete) {
        throw const FormatException('Unexpected post for editing');
      }
      setState(() {
        _post = post;
        _removedMediaIds.clear();
        _controller.text = post.content;
        _markdown = post.markdown ?? '';
        _usingMarkdown = post.markdown != null;
        _locationController.text = post.location;
        _tagController.text = post.tags.join(', ');
        _visibility = post.visibility;
        _language = post.language.isEmpty ? 'zh' : post.language;
        _loading = false;
      });
    } catch (e) {
      if (!mounted || _expired) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  /// 计算相对原帖的最小差异字段并提交 `PATCH` 更新：
  /// 1. Markdown 模式下自动用 `postMarkdownExcerpt` 生成对应 `content` 摘要；
  /// 2. 无任何字段改动时直接退出，不发送空 PATCH；
  /// 3. 将帖子改为 `public` 且仍保留受鉴权私有媒体时，弹窗确认自动剔除这些私有附件；
  /// 4. 异步返回前后通过 `current()` 校验登录修订号与 API 实例未变，成功后写入 `savedPostProvider`。
  Future<void> _save() async {
    final post = _post;
    if (_saving || _expired || post == null) return;
    final markdown = _usingMarkdown ? _markdown : null;
    if (markdown != null && !isValidPostMarkdown(markdown)) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(AppLocalizations.of(context).t('post.markdown.invalid'))),
      );
      return;
    }
    final PostMarkdownUpdate? markdownUpdate =
        markdown == post.markdown ? null : (body: markdown);
    // Markdown 内容有变动时重算纯文本摘要；若仍在 Markdown 模式且未改内容则沿用原摘要避免误判变更。
    final summary = markdown == null
        ? _controller.text
        : markdownUpdate == null
        ? post.content
        : postMarkdownExcerpt(markdown);
    final content = summary == post.content ? null : summary;
    final location = _locationController.text == post.location
        ? null
        : _locationController.text;
    final visibility = _visibility == post.visibility ? null : _visibility;
    final initialLanguage = post.language.isEmpty ? 'zh' : post.language;
    final language = _language == initialLanguage ? null : _language;
    final storedTags = post.tags.join(', ');
    List<String>? tags;
    // 手动标签变更或正文 `#标签` 发生变化时才重新计算标签集合，避免无变动时覆盖服务端标签。
    if (_tagController.text != storedTags || content != null) {
      final draft = draftTagNames(
        content: summary,
        tags: _tagController.text,
      );
      if (_tagController.text != storedTags ||
          !listEquals(
            draft,
            draftTagNames(content: post.content, tags: storedTags),
          )) {
        tags = draft;
      }
    }
    // 全部字段与原帖一致时直接关闭编辑页。
    if (content == null &&
        markdownUpdate == null &&
        location == null &&
        visibility == null &&
        language == null &&
        tags == null &&
        _removedMediaIds.isEmpty) {
      Navigator.of(context).pop();
      return;
    }
    final api = ref.read(postsApiProvider);
    final tokens = ref.read(tokenStoreProvider);
    if (tokens.isSessionChanging) return;
    final revision = tokens.revision;
    // 封装跨异步等待后的上下文一致性检查，防止弹窗或网络等待期间账号/实例已切换。
    bool current() =>
        mounted &&
        !_expired &&
        identical(post, _post) &&
        tokens.revision == revision &&
        !tokens.isSessionChanging &&
        identical(api, ref.read(postsApiProvider));
    setState(() => _saving = true);
    try {
      var retainedMedia = post.media
          .where((asset) => !_removedMediaIds.contains(asset.mediaId))
          .toList();
      // 公开帖子不能挂载仅限受控路由访问的私有媒体，需经用户确认后在提交列表中剔除。
      if (visibility == 'public' &&
          retainedMedia.any((asset) => asset.usesContentRoute)) {
        final confirmed = await _confirmAttachmentRemoval();
        if (!current() || !confirmed) {
          return;
        }
        retainedMedia = retainedMedia
            .where((asset) => !asset.usesContentRoute)
            .toList();
      }
      final updated = await api.updatePost(
        postId: post.postId,
        content: content,
        visibility: visibility,
        language: language,
        location: location,
        tags: tags,
        markdown: markdownUpdate,
        mediaIds: retainedMedia.length == post.media.length
            ? null
            : retainedMedia.map((asset) => asset.mediaId).toList(),
      );
      if (!current()) return;
      if (updated.postId != post.postId ||
          updated.author.userId != post.author.userId) {
        throw const UnconfirmedPostUpdateError();
      }
      // 写入共享帖子缓存，通知详情页与时间线即时刷新编辑后的内容。
      ref.read(savedPostProvider(post.postId).notifier).state = updated;
      Navigator.of(context).pop(updated);
    } catch (e) {
      if (!current()) return;
      final message = e is UnconfirmedPostUpdateError
          ? AppLocalizations.of(context).t('post.edit_unconfirmed')
          : ErrorView.describe(context, e);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(message)));
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  /// 弹窗向用户确认：将帖子设为公开时会自动移除受鉴权保护的私有附件。
  Future<bool> _confirmAttachmentRemoval() async {
    final l10n = AppLocalizations.of(context);
    return await showDialog<bool>(
          context: context,
          builder: (context) => AlertDialog(
            title: Text(l10n.t('post.publish_with_attachment_removal')),
            content: Text(l10n.t('post.publish_attachment_removal_notice')),
            actions: [
              TextButton(
                onPressed: () => Navigator.of(context).pop(false),
                child: Text(l10n.t('common.cancel')),
              ),
              FilledButton(
                onPressed: () => Navigator.of(context).pop(true),
                child: Text(l10n.t('common.confirm')),
              ),
            ],
          ),
        ) ??
        false;
  }

  @override
  Widget build(BuildContext context) {
    ref.listen(postsApiProvider, (previous, next) {
      if (!identical(previous, next)) _expire();
    });
    final l10n = AppLocalizations.of(context);
    final languageLabels = {
      'zh': l10n.t('settings.option.zh'),
      'en': l10n.t('settings.option.en'),
      'ja': l10n.t('post.edit_language_ja'),
      'ko': l10n.t('post.edit_language_ko'),
    };
    // 保留后端可能存储的非常规语言码，防止 DropdownButtonFormField 因 initialValue 缺失而断言失败。
    final storedLanguage = _post?.language;
    if (storedLanguage != null && storedLanguage.isNotEmpty) {
      languageLabels.putIfAbsent(storedLanguage, () => storedLanguage);
    }
    return Scaffold(
      appBar: AppBar(
        title: Text(l10n.t('post.edit_title')),
        actions: [
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
            child: FilledButton(
              onPressed: _saving || _post == null ? null : _save,
              child: _saving
                  ? const SizedBox(
                      width: 16,
                      height: 16,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : Text(l10n.t('common.save')),
            ),
          ),
        ],
      ),
      body: _expired
          ? EmptyView(message: l10n.t('post.edit_session_changed'))
          : _loading
          ? const LoadingView()
          : _error != null
          ? ErrorView(error: _error!, onRetry: _load)
          : Align(
              alignment: Alignment.topCenter,
              child: ConstrainedBox(
                constraints: const BoxConstraints(
                  maxWidth: AppBreakpoints.contentMaxWidth,
                ),
                child: SingleChildScrollView(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      if (_canUseMarkdown)
                        PostMarkdownToggle(
                          selected: _usingMarkdown,
                          onChanged: _saving
                              ? null
                              : (value) => setState(() {
                                  // 首次切入 Markdown 且尚未有 Markdown 文本时，顺带迁移当前纯文本内容。
                                  if (value && _markdown.isEmpty) {
                                    _markdown = _controller.text;
                                  }
                                  _usingMarkdown = value;
                                }),
                        ),
                      if (_usingMarkdown)
                        PostMarkdownField(
                          value: _markdown,
                          onChanged: _saving
                              ? null
                              : (value) => setState(() => _markdown = value),
                        )
                      else TextField(
                        key: const Key('edit-post-content-field'),
                        controller: _controller,
                        enabled: !_saving,
                        minLines: 5,
                        maxLines: 12,
                        maxLength: 280,
                        decoration: InputDecoration(
                          labelText: l10n.t('post.content'),
                        ),
                      ),
                      const SizedBox(height: 12),
                      TextField(
                        key: const Key('edit-post-location-field'),
                        controller: _locationController,
                        enabled: !_saving,
                        maxLength: 60,
                        textInputAction: TextInputAction.next,
                        decoration: InputDecoration(
                          labelText: l10n.t('compose.location'),
                          hintText: l10n.t('compose.location_hint'),
                          prefixIcon: const Icon(Icons.location_on_outlined),
                        ),
                      ),
                      const SizedBox(height: 12),
                      TextField(
                        key: const Key('edit-post-tags-field'),
                        controller: _tagController,
                        enabled: !_saving,
                        maxLength: 120,
                        textInputAction: TextInputAction.done,
                        decoration: InputDecoration(
                          labelText: l10n.t('compose.tags'),
                          hintText: l10n.t('compose.tags_hint'),
                          prefixIcon: const Icon(Icons.tag_outlined),
                        ),
                      ),
                      const SizedBox(height: 12),
                      DropdownButtonFormField<String>(
                        key: const Key('edit-post-visibility-field'),
                        initialValue: _visibility,
                        decoration: InputDecoration(
                          labelText: l10n.t('post.visibility'),
                          prefixIcon: const Icon(Icons.public),
                        ),
                        onChanged: _saving
                            ? null
                            : (value) => setState(
                                () => _visibility = value ?? 'public',
                              ),
                        items: [
                          DropdownMenuItem(
                            value: 'public',
                            child: Text(l10n.t('common.public')),
                          ),
                          DropdownMenuItem(
                            value: 'followers',
                            child: Text(l10n.t('common.followers_only')),
                          ),
                          DropdownMenuItem(
                            value: 'mentioned',
                            child: Text(l10n.t('common.mentioned_only')),
                          ),
                          DropdownMenuItem(
                            value: 'private',
                            child: Text(l10n.t('common.private')),
                          ),
                        ],
                      ),
                      const SizedBox(height: 12),
                      DropdownButtonFormField<String>(
                        key: const Key('edit-post-language-field'),
                        initialValue: _language,
                        decoration: InputDecoration(
                          labelText: l10n.t('common.language'),
                        ),
                        onChanged: _saving
                            ? null
                            : (value) {
                                if (value != null) {
                                  setState(() => _language = value);
                                }
                              },
                        items: [
                          for (final entry in languageLabels.entries)
                            DropdownMenuItem(
                              value: entry.key,
                              child: Text(entry.value),
                            ),
                        ],
                      ),
                      if (_post case final post?
                          when post.media.isNotEmpty) ...[
                        const SizedBox(height: 16),
                        Text(
                          l10n.t('post.edit_keep_attachments'),
                          style: Theme.of(context).textTheme.titleSmall,
                        ),
                        for (final (index, asset) in post.media.indexed)
                          CheckboxListTile(
                            key: ValueKey(
                              'edit-post-keep-media-${asset.mediaId}',
                            ),
                            contentPadding: EdgeInsets.zero,
                            title: Text(
                              asset.fileName.isEmpty
                                  ? '${l10n.t('post.edit_attachment')} ${index + 1}'
                                  : asset.fileName,
                            ),
                            value: !_removedMediaIds.contains(asset.mediaId),
                            onChanged: _saving
                                ? null
                                : (keep) => setState(() {
                                    if (keep == true) {
                                      _removedMediaIds.remove(asset.mediaId);
                                    } else {
                                      _removedMediaIds.add(asset.mediaId);
                                    }
                                  }),
                          ),
                      ],
                    ],
                  ),
                ),
              ),
            ),
    );
  }
}
