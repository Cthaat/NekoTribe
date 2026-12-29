part of 'compose_post_screen.dart';

const _maxMedia = 4;
const _maxMediaBytes = 500 * 1024 * 1024;

extension _ComposerUploads on _ComposePostScreenState {
  void _clearMediaScope() {
    if (!mounted) return;
    _mediaUpload?.cancel();
    _mediaUpload = null;
    _cancelImageDescription();
    _update(() {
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

  Future<void> _pickMedia(FileType type) async {
    if (_working || !requireAuthenticatedAction(context, ref)) return;
    if (ref.read(tokenStoreProvider).isSessionChanging) return;
    final revision = _draftRevision;
    final scope = _public ? null : 'post';
    final isVideo = type == FileType.video;
    final mediaType = isVideo ? 'video' : 'image';
    final cancel = CancelToken();
    _mediaUpload = cancel;
    _update(() {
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
        _update(
          () => _error = AppLocalizations.of(context).t('compose.media_limit'),
        );
        return;
      }
      if (result.files.any((file) => file.size > _maxMediaBytes)) {
        _update(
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
          _update(() => _b13UploadProgress = progress);
        }
      }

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
        _update(() {
          _media.add(asset);
          if (_b13UploadProgress?.stage == B13UploadStage.completed) {
            _b13UploadProgress = null;
          }
          if (scope != null && !isVideo && f.bytes != null) {
            _privatePreviews[asset] = f.bytes!;
          }
        });
      }
    } catch (e) {
      if (!_isCurrent(revision)) return;
      _update(() {
        _error = e is ApiException && e.statusCode == 401
            ? AppLocalizations.of(context).t('compose.media_retry')
            : ErrorView.describe(context, e);
      });
    } finally {
      if (_isCurrent(revision)) {
        _mediaUpload = null;
        _update(() => _uploading = false);
      }
    }
  }

  Future<void> _removeMedia(V2MediaAsset asset) async {
    if (_working || !requireAuthenticatedAction(context, ref)) return;
    final revision = _draftRevision;
    _update(() {
      _deleting = true;
      _error = null;
    });
    try {
      if (!(_cloud?.payload.mediaIds.contains(asset.mediaId) ?? false)) {
        await ref.read(mediaApiProvider).deleteMedia(asset.mediaId);
      }
      if (!_isCurrent(revision)) return;
      _update(() {
        _media.remove(asset);
        _privatePreviews.remove(asset);
        _imageAltTexts.remove(asset.mediaId);
      });
    } catch (error) {
      if (!_isCurrent(revision)) return;
      _update(() {
        _error = error is ApiException && error.statusCode == 409
            ? AppLocalizations.of(context).t('compose.media_in_use')
            : ErrorView.describe(context, error);
      });
    } finally {
      if (_isCurrent(revision)) _update(() => _deleting = false);
    }
  }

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
    bool current() =>
        _isCurrent(revision) &&
        !store.isSessionChanging &&
        store.revision == session &&
        !cancel.isCancelled &&
        _media.contains(asset);

    _update(() {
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
      _update(() => _imageMediaId = null);
      final update = await navigator.push(dialog);
      if (identical(_imageDialog, dialog)) _imageDialog = null;
      if (!current() || update == null) return;
      _update(() => _imageMediaId = asset.mediaId);
      final saved = await api.updateAltText(
        asset.mediaId,
        update.altText,
        cancelToken: cancel,
      );
      if (!current()) return;
      _update(() {
        _imageAltTexts[asset.mediaId] = saved;
        _imageTags.addAll(update.tags);
      });
    } catch (error) {
      if (!current()) return;
      _update(() => _error = ErrorView.describe(context, error));
    } finally {
      if (current()) {
        _update(() {
          _imageRequest = null;
          _imageMediaId = null;
        });
      }
    }
  }

  String? _altTextFor(V2MediaAsset asset) =>
      _imageAltTexts.containsKey(asset.mediaId)
      ? _imageAltTexts[asset.mediaId]
      : asset.altText;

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
}

typedef _ImageDescriptionUpdate = ({String altText, List<String> tags});

class _ImageDescriptionDialog extends StatefulWidget {
  const _ImageDescriptionDialog({
    required this.altText,
    required this.topics,
    required this.maxTopics,
  });

  final String altText;
  final List<String> topics;
  final int maxTopics;

  @override
  State<_ImageDescriptionDialog> createState() =>
      _ImageDescriptionDialogState();
}

class _ImageDescriptionDialogState extends State<_ImageDescriptionDialog> {
  late String _altText = widget.altText;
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
