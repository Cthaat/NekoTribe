// 公开视频播放器 Web 端实现（与 `public_video_player_native.dart` 组成平台条件导入对）。
// 采用按需展开的 `HtmlElementView` 挂载原生 `<video>` 标签，默认 `preload="none"` 避免未展开时偷跑流量，
// 并在折叠、切换视频地址或组件卸载时显式暂停并清空 `src` 释放浏览器媒体解码缓冲。

import 'package:flutter/material.dart';
import 'package:web/web.dart' as web;

import '../../../shared/i18n/app_localizations.dart';

/// Web 端可展开内嵌公开视频播放器。
///
/// 通过 `_viewGeneration` 代际令牌防护快速展开/折叠或 URL 切换时的异步 DOM 回调错绑问题。
class PublicVideoPlayer extends StatefulWidget {
  const PublicVideoPlayer({super.key, required this.url, required this.label});

  /// 公开视频的访问地址。
  final Uri url;

  /// 无障碍 `aria-label` 描述文本。
  final String label;

  @override
  State<PublicVideoPlayer> createState() => _PublicVideoPlayerState();
}

class _PublicVideoPlayerState extends State<PublicVideoPlayer> {
  web.HTMLVideoElement? _video;
  bool _expanded = false;
  // 视图代际号：每次折叠、展开或 URL 变化递增，用于丢弃过期 `onElementCreated` 回调。
  int _viewGeneration = 0;

  // 在原生 `<video>` DOM 节点挂载后配置播放属性与样式，仅接受当前有效代际的回调。
  void _createVideo(Object element, int generation) {
    if (!mounted || !_expanded || _viewGeneration != generation) return;
    final video = element as web.HTMLVideoElement;
    video
      ..controls = true
      ..playsInline = true
      // 默认不预加载，等待用户主动点击播放控件后再拉取视频流。
      ..preload = 'none'
      ..setAttribute('aria-label', widget.label);
    video.style
      ..width = '100%'
      ..height = '100%'
      ..objectFit = 'contain'
      ..backgroundColor = 'black';
    video.src = widget.url.toString();
    _video = video;
  }

  // 彻底停止播放并移除 `src` 后触发 `load()`，迫使浏览器立即释放网络连接与媒体缓冲区。
  void _releaseVideo() {
    final video = _video;
    _video = null;
    video
      ?..pause()
      ..removeAttribute('src')
      ..load();
  }

  @override
  void didUpdateWidget(covariant PublicVideoPlayer oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.url != widget.url) {
      // 视频地址切换时重置为折叠态并销毁旧播放实例，避免残留前一视频画面或音频。
      _viewGeneration++;
      _releaseVideo();
      _expanded = false;
    } else if (oldWidget.label != widget.label) {
      _video?.setAttribute('aria-label', widget.label);
    }
  }

  @override
  void dispose() {
    _releaseVideo();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final generation = _viewGeneration;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        OutlinedButton.icon(
          onPressed: () {
            if (_expanded) _releaseVideo();
            setState(() {
              _viewGeneration++;
              _expanded = !_expanded;
            });
          },
          icon: Icon(_expanded ? Icons.expand_less : Icons.play_circle_outline),
          label: Text(
            l10n.t(_expanded ? 'media.close_video' : 'media.open_video'),
          ),
        ),
        if (_expanded)
          AspectRatio(
            aspectRatio: 16 / 9,
            child: HtmlElementView.fromTagName(
              tagName: 'video',
              onElementCreated: (element) => _createVideo(element, generation),
            ),
          ),
      ],
    );
  }
}
