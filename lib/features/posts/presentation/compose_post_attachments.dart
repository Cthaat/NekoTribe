part of 'compose_post_screen.dart';

extension _ComposerAttachments on _ComposePostScreenState {
  List<Widget> _attachmentQueue(AppLocalizations l10n, ThemeData theme) => [
    if (_imageTags.isNotEmpty)
      ListenableBuilder(
        listenable: Listenable.merge([_controller, _tagController]),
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
                      : () => _update(() => _imageTags.remove(tag)),
                ),
            ],
          );
        },
      ),
    if (_restoredMediaIds.isNotEmpty)
      Wrap(
        spacing: 8,
        children: [
          for (final id in _restoredMediaIds)
            InputChip(
              label: Text(
                l10n.t('draft.attachment').replaceFirst('{id}', '$id'),
              ),
              onDeleted: _editorLocked
                  ? null
                  : () => _update(() => _restoredMediaIds.remove(id)),
            ),
        ],
      ),
    if (_media.isNotEmpty) ...[
      const SizedBox(height: 12),
      SizedBox(
        height: _media.any((asset) => _altTextFor(asset) != null) ? 124 : 100,
        child: _media.length > 1 && !_editorLocked
            ? TactileHorizontalReorderList(
                itemCount: _media.length,
                itemKey: (i) => ValueKey('compose-media-${_media[i].mediaId}'),
                itemBuilder: (_, i) => _mediaTile(
                  _media[i],
                  theme,
                  l10n,
                  index: i,
                  canReorder: true,
                ),
                onReorder: (oldIndex, newIndex) {
                  _update(() {
                    final next = reorderItems(_media, oldIndex, newIndex);
                    _media
                      ..clear()
                      ..addAll(next);
                  });
                },
              )
            : ListView.separated(
                scrollDirection: Axis.horizontal,
                itemCount: _media.length,
                separatorBuilder: (_, _) => const SizedBox(width: 8),
                itemBuilder: (_, i) => _mediaTile(_media[i], theme, l10n),
              ),
      ),
    ],
    if (ref.watch(b13MediaMultipartEnabledProvider) &&
        _b13UploadProgress != null &&
        (_uploading || _b13UploadProgress!.stage == B13UploadStage.failed)) ...[
      const SizedBox(height: 10),
      B13UploadProgressBanner(
        progress: _b13UploadProgress!,
        onCancel: () {
          _mediaUpload?.cancel();
          _update(() => _b13UploadProgress = null);
        },
        onRetry: () => _update(() => _b13UploadProgress = null),
      ),
    ],
  ];

  bool _canSelectVisibility(String value) =>
      _mediaIds().isEmpty || (value == 'public') == _public;

  List<Widget> _mediaControls(
    AppLocalizations l10n,
    ThemeData theme,
    SocialColors social,
  ) {
    final buttons = <Widget>[
      IconButton(
        onPressed: _editorLocked || _mediaIds().length >= _maxMedia
            ? null
            : () => _pickMedia(FileType.image),
        tooltip: l10n.t('compose.media'),
        color: theme.colorScheme.primary,
        icon: _uploading
            ? const SizedBox(
                width: 16,
                height: 16,
                child: CircularProgressIndicator(strokeWidth: 2),
              )
            : Icon(
                Icons.photo_outlined,
                semanticLabel: l10n.t('compose.media'),
              ),
      ),
      IconButton(
        onPressed: _editorLocked || _mediaIds().length >= _maxMedia
            ? null
            : () => _pickMedia(FileType.video),
        tooltip: l10n.t('compose.video'),
        color: theme.colorScheme.primary,
        icon: Icon(
          Icons.video_file_outlined,
          semanticLabel: l10n.t('compose.video'),
        ),
      ),
      IconButton(
        onPressed: _editorLocked || _usingMarkdown
            ? null
            : _openWritingAssistant,
        tooltip: l10n.t('ai.writing.title'),
        color: theme.colorScheme.primary,
        icon: Icon(
          Icons.psychology_alt_outlined,
          semanticLabel: l10n.t('ai.writing.title'),
        ),
      ),
    ];
    final visibility = Container(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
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
          Flexible(
            child: DropdownButton<String>(
              isExpanded: true,
              key: const Key('compose-visibility-field'),
              value: _visibility,
              underline: const SizedBox.shrink(),
              isDense: true,
              onChanged: _editorLocked
                  ? null
                  : (value) {
                      if (value != null && _canSelectVisibility(value)) {
                        _update(() => _visibility = value);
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
          ),
        ],
      ),
    );
    return [
      const SizedBox(height: 8),
      LayoutBuilder(
        builder: (context, constraints) {
          final compact =
              constraints.maxWidth < 380 ||
              MediaQuery.textScalerOf(context).scale(14) > 18;
          if (compact) {
            return Column(
              crossAxisAlignment: CrossAxisAlignment.end,
              children: [
                Align(
                  alignment: Alignment.centerLeft,
                  child: Wrap(children: buttons),
                ),
                visibility,
              ],
            );
          }
          return Row(
            children: [
              ...buttons,
              const Spacer(),
              Flexible(flex: 4, child: visibility),
            ],
          );
        },
      ),
      if (_mediaIds().isNotEmpty)
        Text(
          l10n.t('compose.media_visibility_locked'),
          textAlign: TextAlign.end,
          style: theme.textTheme.bodySmall,
        ),
    ];
  }

  Widget _mediaTile(
    V2MediaAsset asset,
    ThemeData theme,
    AppLocalizations l10n, {
    int? index,
    bool canReorder = false,
  }) {
    final describing = _imageMediaId == asset.mediaId;
    final altText = _altTextFor(asset);
    final tile = SizedBox(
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
                if (canReorder && index != null)
                  Positioned(
                    top: 4,
                    left: 4,
                    child: ReorderableDragStartListener(
                      index: index,
                      child: MouseRegion(
                        cursor: SystemMouseCursors.grab,
                        child: Container(
                          width: 22,
                          height: 22,
                          decoration: const BoxDecoration(
                            color: Colors.black54,
                            shape: BoxShape.circle,
                          ),
                          alignment: Alignment.center,
                          child: const Icon(
                            Icons.drag_indicator_rounded,
                            size: 13,
                            color: Colors.white,
                          ),
                        ),
                      ),
                    ),
                  ),
                Positioned(
                  top: 4,
                  right: 4,
                  child: Semantics(
                    button: true,
                    label: l10n.t('common.delete'),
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
    if (canReorder && index != null) {
      return ReorderableDelayedDragStartListener(index: index, child: tile);
    }
    return tile;
  }
}
