import 'package:flutter/material.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/widgets/app_avatar.dart';
import '../../../shared/widgets/media_lightbox.dart';
import '../../media/presentation/private_attachment_button.dart';
import '../../posts/domain/post_models.dart';

class ChatAttachmentPreview extends StatelessWidget {
  const ChatAttachmentPreview.channel({
    super.key,
    required this.heroOwner,
    required this.media,
    this.allMedia = const [],
    this.index = 0,
  });

  // Direct messages always use the authenticated attachment flow.
  const ChatAttachmentPreview.direct({super.key, required this.media})
    : heroOwner = null,
      allMedia = const [],
      index = 0;

  final V2MediaAsset media;
  final BuildContext? heroOwner;
  final List<V2MediaAsset> allMedia;
  final int index;

  @override
  Widget build(BuildContext context) {
    final heroOwner = this.heroOwner;
    if (heroOwner == null || media.usesContentRoute) {
      return ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 220),
        child: PrivateAttachmentButton(
          key: ValueKey(media.mediaId),
          asset: media,
        ),
      );
    }
    final theme = Theme.of(context);
    final isImage =
        media.mediaType == 'image' || media.mimeType.startsWith('image/');
    if (isImage) {
      final images = allMedia
          .where(
            (m) =>
                !m.usesContentRoute &&
                (m.mediaType == 'image' || m.mimeType.startsWith('image/')),
          )
          .toList();
      final imageIndex = images.indexWhere((m) => m.mediaId == media.mediaId);
      final title = AppLocalizations.of(context).t('media.lightbox_title');
      return Semantics(
        container: true,
        button: true,
        label: media.fileName.trim().isEmpty
            ? title
            : '$title ${media.fileName}',
        child: InkWell(
          borderRadius: BorderRadius.circular(12),
          onTap: () {
            if (images.isEmpty) return;
            showMediaLightbox(
              context: context,
              items: [
                for (final m in images)
                  MediaLightboxItem(
                    url: m.publicUrl,
                    altText: m.fileName,
                    heroTag: (heroOwner, m.mediaId),
                  ),
              ],
              initialIndex: imageIndex >= 0 ? imageIndex : index,
            );
          },
          child: ExcludeSemantics(
            child: AppMediaImage(
              heroTag: (heroOwner, media.mediaId),
              url: media.publicUrl,
              width: 140,
              height: 104,
              borderRadius: BorderRadius.circular(12),
            ),
          ),
        ),
      );
    }
    return Container(
      constraints: const BoxConstraints(maxWidth: 220),
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      decoration: BoxDecoration(
        border: Border.all(color: theme.dividerColor),
        borderRadius: BorderRadius.circular(12),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          const Icon(Icons.insert_drive_file_outlined, size: 18),
          const SizedBox(width: 8),
          Flexible(
            child: Text(
              media.fileName,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: theme.textTheme.bodySmall,
            ),
          ),
        ],
      ),
    );
  }
}
