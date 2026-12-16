// 私有媒体附件下载按钮组件（表现层）。
// 负责在帖子/消息中触发受保护附件的鉴权下载与本地保存（按平台条件导入 native/web 保存器），
// 支持进行中一键取消，并在账号会话切换、`mediaApiProvider` 变更或组件销毁时自动中止下载防止跨账号串写。

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/routing/auth_navigation.dart';
import '../../posts/domain/post_models.dart';
import 'save_attachment_native.dart'
    if (dart.library.js_interop) 'save_attachment_web.dart';

/// 受保护私有附件的下载/取消切换按钮。
///
/// 点击未下载态时先经 `requireAuthenticatedAction` 鉴权，再按平台委派给 `saveAttachment` 执行整包或分片落盘。
class PrivateAttachmentButton extends ConsumerStatefulWidget {
  const PrivateAttachmentButton({super.key, required this.asset});

  /// 待下载的私有媒体资产（须含非空 `privateContentPath` 才允许下载）。
  final V2MediaAsset asset;

  @override
  ConsumerState<PrivateAttachmentButton> createState() =>
      _PrivateAttachmentButtonState();
}

class _PrivateAttachmentButtonState
    extends ConsumerState<PrivateAttachmentButton> {
  // 当前进行中的下载取消令牌，同时作为“是否为当前有效任务”的身份标识。
  CancelToken? _download;
  late final VoidCallback _stopSessionListener;

  @override
  void initState() {
    super.initState();
    // 监听会话变更与 API 客户端重建，一旦账号切换立即中止未完成下载。
    _stopSessionListener = ref
        .read(tokenStoreProvider)
        .listenSessionChanges(_cancel);
    ref.listenManual(mediaApiProvider, (_, _) => _cancel());
  }

  @override
  void didUpdateWidget(covariant PrivateAttachmentButton oldWidget) {
    super.didUpdateWidget(oldWidget);
    // 列表复用导致目标附件路径变化时，取消旧附件的在途下载。
    if (oldWidget.asset.privateContentPath != widget.asset.privateContentPath) {
      _cancel();
    }
  }

  // 取消当前在途下载并重置按钮为空闲态。
  void _cancel() {
    final download = _download;
    if (download == null) return;
    download.cancel();
    setState(() => _download = null);
  }

  @override
  void dispose() {
    _stopSessionListener();
    _download?.cancel();
    super.dispose();
  }

  // 执行私有附件下载与安全文件名落盘；通过 `isCurrent()` 防止取消或切换后的延迟回调污染 UI。
  Future<void> _save() async {
    if (_download != null || !requireAuthenticatedAction(context, ref)) return;
    final asset = widget.asset;
    final tokens = ref.read(tokenStoreProvider);
    // 会话切换窗口期内拒绝发起新下载，避免携带即将失效的令牌。
    if (asset.privateContentPath == null || tokens.isSessionChanging) return;
    final api = ref.read(mediaApiProvider);
    final cancel = CancelToken();
    bool isCurrent() => mounted && identical(_download, cancel);
    setState(() => _download = cancel);
    try {
      // 清洗跨平台文件系统保留字符、控制字符及 Windows 禁止的尾随点号/空格。
      final safeName = asset.fileName
          .replaceAll(RegExp(r'[<>:"/\\|?*\x00-\x1f]'), '_')
          .replaceFirst(RegExp(r'[. ]+$'), '');
      await saveAttachment(
        safeName.isEmpty ? 'attachment-${asset.mediaId}' : safeName,
        readBytes: () => api.downloadPrivate(asset, cancelToken: cancel),
        readParts: () => api.downloadPrivateParts(asset, cancelToken: cancel),
        isCurrent: isCurrent,
      );
    } catch (_) {
      // 若任务已被主动取消或组件已卸载，静默忽略异常不弹错误提示。
      if (!isCurrent()) return;
      final l10n = AppLocalizations.of(context);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t('media.download_failed'))));
    } finally {
      if (isCurrent()) setState(() => _download = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final fileName = widget.asset.fileName;
    final downloading = _download != null;
    final action = l10n.t(
      downloading ? 'media.cancel_download' : 'media.download',
    );
    return Tooltip(
      message: action,
      child: OutlinedButton.icon(
        onPressed: downloading
            ? _cancel
            : widget.asset.privateContentPath != null
            ? _save
            : null,
        icon: !downloading
            ? const Icon(Icons.download_outlined)
            : const SizedBox.square(
                dimension: 16,
                child: CircularProgressIndicator(strokeWidth: 2),
              ),
        label: Text(
          downloading || fileName.isEmpty ? action : fileName,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
      ),
    );
  }
}
