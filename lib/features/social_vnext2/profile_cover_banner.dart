import 'package:flutter/material.dart';

import '../../shared/widgets/app_avatar.dart';
import 'social_session.dart';

/// Only a profile's managed, owner-bound image may be used as a cover.
class ProfileCoverBanner extends StatelessWidget {
  const ProfileCoverBanner({
    super.key,
    required this.active,
    required this.source,
    required this.userId,
    required this.coverUrl,
  });
  final SocialSession? active;
  final SocialSession source;
  final int userId;
  final String? coverUrl;
  static const _uuid =
      r'[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
  static final _image = RegExp(
    r'^/storage/posts/images/([1-9]\d*)/\d{4}/(?:0[1-9]|1[0-2])/'
    '$_uuid'
    r'\.(?:jpe?g|png|webp|avif)$',
  );
  static final _original = RegExp(
    r'^/storage/posts/b13/v1/([1-9]\d*)/[1-9]\d*/'
    '$_uuid'
    r'/original$',
  );

  static bool accepts(int userId, String url) =>
      userId > 0 &&
      url.length <= 509 &&
      (_image.firstMatch(url) ?? _original.firstMatch(url))?.group(1) ==
          '$userId';

  @override
  Widget build(BuildContext context) {
    final url = coverUrl;
    if (!canShowSocial(active, source) ||
        url == null ||
        !accepts(userId, url)) {
      return const SizedBox.shrink();
    }
    return Semantics(
      image: true,
      excludeSemantics: true,
      label: socialLabel(context, 'profileCover', '个人封面', 'Profile cover'),
      child: AspectRatio(
        aspectRatio: 3,
        child: AppMediaImage(
          key: ValueKey((source, userId, url)),
          url: url,
          borderRadius: BorderRadius.zero,
        ),
      ),
    );
  }
}
