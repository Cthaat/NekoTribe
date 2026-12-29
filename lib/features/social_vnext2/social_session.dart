import 'package:flutter/widgets.dart';

import '../../shared/i18n/app_localizations.dart';

const socialVNext2Enabled = bool.fromEnvironment(
  'NEKOTRIBE_VNEXT2_SOCIAL_ENABLED',
  defaultValue: false,
);

/// Pair the response viewer_id with the session revision captured before fetch.
typedef SocialSession = ({int viewerId, int revision});

bool canShowSocial(SocialSession? active, SocialSession source) =>
    socialVNext2Enabled &&
    source.viewerId > 0 &&
    source.revision >= 0 &&
    active == source;

String socialLabel(BuildContext context, String name, String zh, String en) {
  final l10n = AppLocalizations.of(context);
  final key = 'social.vnext2.$name';
  final value = l10n.t(key);
  return value != key ? value : (l10n.locale.languageCode == 'zh' ? zh : en);
}
