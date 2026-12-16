// 公开视频播放器原生端实现（与 `public_video_player_web.dart` 组成平台条件导入对）。
// 原生端不内嵌重型视频解码器，而是校验 HTTP(S) 链接安全性后交由系统外部浏览器/播放器打开，
// 打开失败时通过 `SnackBar` 降级提示用户。

import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../../shared/i18n/app_localizations.dart';

/// 原生平台公开视频打开入口按钮。
///
/// 仅在 `url` 为合法 `http`/`https`、非空主机且不含 `userInfo`（防止凭据注入/钓鱼）时启用点击。
class PublicVideoPlayer extends StatelessWidget {
  const PublicVideoPlayer({super.key, required this.url, required this.label});

  /// 公开视频的外部访问地址。
  final Uri url;

  /// 无障碍与悬浮提示文本。
  final String label;

  // 尝试拉起系统外部应用播放视频，失败时弹出提示条。
  Future<void> _open(BuildContext context) async {
    final l10n = AppLocalizations.of(context);
    try {
      if (await launchUrl(url, mode: LaunchMode.externalApplication)) return;
    } catch (_) {
      // Keep the copy-link action available when the OS cannot open a browser.
    }
    if (!context.mounted) return;
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(SnackBar(content: Text(l10n.t('media.video_open_failed'))));
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    // 限制仅开放标准 HTTP(S) 且不含嵌入 userInfo 的安全链接。
    final canOpen =
        (url.scheme == 'http' || url.scheme == 'https') &&
        url.host.isNotEmpty &&
        url.userInfo.isEmpty;
    return Tooltip(
      message: label,
      child: OutlinedButton.icon(
        onPressed: canOpen ? () => _open(context) : null,
        icon: const Icon(Icons.open_in_new),
        label: Text(l10n.t('media.open_video_in_browser')),
      ),
    );
  }
}
