part of 'post_card.dart';

class _MediaGrid extends ConsumerWidget {
  const _MediaGrid({required this.media});
  final List<V2MediaAsset> media;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final publicImages = media
        .where((asset) => !asset.usesContentRoute && !asset.isVideo)
        .toList();
    final attachments = media.where(
      (asset) => asset.usesContentRoute || asset.isVideo,
    );
    if (attachments.isEmpty) return _PublicMediaGrid(media: publicImages);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (publicImages.isNotEmpty) _PublicMediaGrid(media: publicImages),
        for (final asset in attachments)
          Padding(
            key: ValueKey(asset.mediaId),
            padding: const EdgeInsets.only(top: 4),
            child: asset.usesContentRoute
                ? PrivateAttachmentButton(asset: asset)
                : _publicVideo(context, ref, asset),
          ),
      ],
    );
  }

  Widget _publicVideo(BuildContext context, WidgetRef ref, V2MediaAsset asset) {
    final l10n = AppLocalizations.of(context);
    final label = l10n.t('media.copy_video_link');
    final url = asset.publicUrl.trim().isEmpty
        ? null
        : Uri.tryParse(
            ref.watch(assetUrlResolverProvider).resolve(asset.publicUrl),
          );
    final canCopy =
        url != null &&
        (url.scheme == 'http' || url.scheme == 'https') &&
        url.host.isNotEmpty &&
        url.userInfo.isEmpty;
    final copyLink = Tooltip(
      message: label,
      child: OutlinedButton.icon(
        onPressed: canCopy
            ? () async {
                try {
                  await Clipboard.setData(ClipboardData(text: url.toString()));
                  if (!context.mounted) return;
                  ScaffoldMessenger.of(context).showSnackBar(
                    SnackBar(content: Text(l10n.t('media.video_link_copied'))),
                  );
                } on PlatformException catch (error) {
                  if (!context.mounted) return;
                  ScaffoldMessenger.of(context).showSnackBar(
                    SnackBar(content: Text(ErrorView.describe(context, error))),
                  );
                }
              }
            : null,
        icon: const Icon(Icons.video_file_outlined),
        label: Text(
          asset.fileName.isEmpty ? label : asset.fileName,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
      ),
    );
    if (!canCopy) return copyLink;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        PublicVideoPlayer(
          key: ValueKey(url),
          url: url,
          label: asset.fileName.isEmpty
              ? l10n.t('media.open_video')
              : asset.fileName,
        ),
        copyLink,
      ],
    );
  }
}

class _PublicMediaGrid extends ConsumerWidget {
  const _PublicMediaGrid({required this.media});
  final List<V2MediaAsset> media;

  void _open(BuildContext context, int index, bool b13Enabled) {
    showMediaLightbox(
      context: context,
      items: media.indexed
          .map(
            (entry) => MediaLightboxItem(
              heroTag: (context, entry.$1),
              url: selectB13MediaUrl(
                entry.$2,
                slot: B13MediaVariantSlot.original,
                enabled: b13Enabled,
              ),
              altText: entry.$2.altText,
              description: entry.$2.description,
            ),
          )
          .toList(growable: false),
      initialIndex: index,
    );
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    if (media.isEmpty) return const SizedBox.shrink();
    final l10n = AppLocalizations.of(context);
    final b13Enabled = ref.watch(b13MediaMultipartEnabledProvider);
    final radius = BorderRadius.circular(AppRadius.tile);
    Widget frame(Widget child) =>
        ClipRSuperellipse(borderRadius: radius, child: child);

    Widget preview(int index, Widget child) {
      final asset = media[index];
      final description = asset.altText?.trim();
      final name = description == null || description.isEmpty
          ? asset.fileName
          : description;
      final open = l10n.t('media.open');
      return Semantics(
        container: true,
        button: true,
        label: name.isEmpty ? open : '$open $name',
        child: InkWell(
          onTap: () => _open(context, index, b13Enabled),
          child: child,
        ),
      );
    }

    Widget thumbnail(int index, {double? width, double? height}) {
      final asset = media[index];
      return preview(
        index,
        AppMediaImage(
          heroTag: (context, index),
          url: selectB13MediaUrl(
            asset,
            slot: B13MediaVariantSlot.thumb,
            enabled: b13Enabled,
          ),
          blurhash: b13Enabled ? asset.blurhash : null,
          width: width,
          height: height,
          borderRadius: BorderRadius.circular(4),
        ),
      );
    }

    if (media.length == 1) {
      final first = media.first;
      return frame(
        Tooltip(
          message: l10n.t('media.open'),
          excludeFromSemantics: true,
          child: preview(
            0,
            AspectRatio(
              aspectRatio: 16 / 10,
              child: AppMediaImage(
                heroTag: (context, 0),
                url: selectB13MediaUrl(
                  first,
                  slot: B13MediaVariantSlot.medium,
                  enabled: b13Enabled,
                ),
                blurhash: b13Enabled ? first.blurhash : null,
                borderRadius: BorderRadius.zero,
              ),
            ),
          ),
        ),
      );
    }

    if (media.length == 2) {
      return frame(
        AspectRatio(
          aspectRatio: 16 / 9,
          child: Row(
            children: [
              for (var i = 0; i < 2; i++) ...[
                if (i > 0) const SizedBox(width: 3),
                Expanded(child: thumbnail(i, height: double.infinity)),
              ],
            ],
          ),
        ),
      );
    }

    if (media.length == 3) {
      return frame(
        AspectRatio(
          aspectRatio: 16 / 10,
          child: Row(
            children: [
              Expanded(child: thumbnail(0, height: double.infinity)),
              const SizedBox(width: 3),
              Expanded(
                child: Column(
                  children: [
                    Expanded(
                      child: thumbnail(
                        1,
                        width: double.infinity,
                        height: double.infinity,
                      ),
                    ),
                    const SizedBox(height: 3),
                    Expanded(
                      child: thumbnail(
                        2,
                        width: double.infinity,
                        height: double.infinity,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      );
    }

    final count = media.length.clamp(0, 4);
    return frame(
      GridView.count(
        crossAxisCount: 2,
        shrinkWrap: true,
        physics: const NeverScrollableScrollPhysics(),
        mainAxisSpacing: 3,
        crossAxisSpacing: 3,
        childAspectRatio: 1.35,
        children: [
          for (var i = 0; i < count; i++)
            Tooltip(
              message: l10n.t('media.open'),
              excludeFromSemantics: true,
              child: thumbnail(i),
            ),
        ],
      ),
    );
  }
}
