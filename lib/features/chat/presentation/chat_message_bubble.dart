import 'package:flutter/material.dart';
import 'package:intl/intl.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/app_avatar.dart';
import '../../users/domain/user_models.dart';

DateTime? chatCalendarDay(String iso) {
  final dt = DateTime.tryParse(iso)?.toLocal();
  if (dt == null) return null;
  return DateTime(dt.year, dt.month, dt.day);
}

bool chatWithinFiveMinutes(String a, String b) {
  final da = DateTime.tryParse(a);
  final db = DateTime.tryParse(b);
  if (da == null || db == null) return false;
  return da.difference(db).inMilliseconds.abs() <= 300000;
}

String formatChatDayLabel(
  BuildContext context,
  AppLocalizations l10n,
  DateTime day,
) {
  final now = DateTime.now();
  final today = DateTime(now.year, now.month, now.day);
  if (day == today) return l10n.t('chat.date_today');
  if (day == today.subtract(const Duration(days: 1))) {
    return l10n.t('chat.date_yesterday');
  }
  return DateFormat.MMMd(
    Localizations.localeOf(context).toString(),
  ).format(day);
}

String formatChatTime(String iso) {
  final dt = DateTime.tryParse(iso);
  if (dt == null) return iso;
  return DateFormat.Hm().format(dt.toLocal());
}

class ChatMessageBubble extends StatelessWidget {
  const ChatMessageBubble({
    super.key,
    required this.author,
    required this.isSelf,
    required this.samePrev,
    required this.sameNext,
    required this.maxWidth,
    required this.content,
    this.menu,
    this.trailing = const [],
  });

  final V2PublicUser author;
  final bool isSelf;
  final bool samePrev;
  final bool sameNext;
  final double maxWidth;
  final List<Widget> Function(Color text, Color muted) content;
  final Widget? menu;
  final List<Widget> trailing;

  @override
  Widget build(BuildContext context) {
    final menuButton = menu;
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final isDark = theme.brightness == Brightness.dark;
    final displayName = author.displayName.isEmpty
        ? author.username
        : author.displayName;
    final bubbleColor = isSelf
        ? (isDark
              ? Color.alphaBlend(
                  scheme.primary.withValues(alpha: 0.22),
                  social.surfaceCard,
                )
              : scheme.primary)
        : scheme.surfaceContainerHigh;
    final textColor = isSelf
        ? (isDark ? scheme.onSurface : scheme.onPrimary)
        : scheme.onSurface;
    final mutedColor = isSelf
        ? (isDark
              ? scheme.onSurfaceVariant
              : scheme.onPrimary.withValues(alpha: 0.78))
        : scheme.onSurfaceVariant;
    final radius = BorderRadius.only(
      topLeft: Radius.circular(isSelf ? 18 : (samePrev ? 4 : 18)),
      topRight: Radius.circular(isSelf ? (samePrev ? 4 : 18) : 18),
      bottomLeft: Radius.circular(isSelf ? 18 : 4),
      bottomRight: Radius.circular(isSelf ? 4 : 18),
    );
    return Align(
      alignment: isSelf ? Alignment.centerRight : Alignment.centerLeft,
      child: Padding(
        padding: EdgeInsets.only(
          top: samePrev ? 1.5 : 6,
          bottom: sameNext ? 1.5 : 4,
        ),
        child: ConstrainedBox(
          constraints: BoxConstraints(maxWidth: maxWidth),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.end,
            children: [
              if (!isSelf) ...[
                if (!sameNext)
                  AppAvatar(
                    url: author.avatarUrl,
                    size: 32,
                    name: displayName,
                    seed: author.userId,
                  )
                else
                  const SizedBox(width: 32),
                const SizedBox(width: 8),
              ],
              if (isSelf && menuButton != null) menuButton,
              Flexible(
                child: Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 15,
                    vertical: 10,
                  ),
                  decoration: BoxDecoration(
                    color: bubbleColor,
                    borderRadius: radius,
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: content(textColor, mutedColor),
                  ),
                ),
              ),
              if (!isSelf && menuButton != null) menuButton,
              ...trailing,
            ],
          ),
        ),
      ),
    );
  }
}
