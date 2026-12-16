// 私有附件原生端落盘工具（与 `save_attachment_web.dart` 组成平台条件导入对）。
// 移动端（Android/iOS）遵循 `FilePicker.saveFile` 要求先拉取整包字节再由系统面板写入；
// 桌面端（Windows/macOS/Linux）先选保存路径，再经同目录临时文件分片流式写入并原子重命名，
// 确保取消或中途失败时不会在目标路径留下半截损坏文件。

import 'dart:io';
import 'dart:typed_data';

import 'package:file_picker/file_picker.dart';

/// 引导用户选择保存位置并将私有附件写入本地文件系统。
///
/// 在各异步挂起点前检查 `isCurrent()`，保证用户取消下载或切换会话后不执行多余的落盘或弹窗操作。
Future<void> saveAttachment(
  String fileName, {
  required Future<Uint8List> Function() readBytes,
  required Stream<Uint8List> Function() readParts,
  required bool Function() isCurrent,
}) async {
  if (!isCurrent()) return;
  final mobile = Platform.isAndroid || Platform.isIOS;
  // Android/iOS 的系统文档保存器要求在调用 `saveFile` 时直接提供完整字节内容。
  final bytes = mobile ? await readBytes() : null;
  if (!isCurrent()) return;
  final path = await FilePicker.platform.saveFile(
    fileName: fileName,
    bytes: bytes,
  );
  // 桌面端仅返回目标路径，改用分片流式写入以降低大附件内存占用。
  if (!mobile && path != null && isCurrent()) {
    await saveAttachmentParts(File(path), readParts(), isCurrent: isCurrent);
  }
}

/// 将分片字节流写入目标目录内的隐藏暂存文件，写满并刷盘后再原子重命名覆盖 `destination`。
///
/// 在目标文件同父目录创建临时目录可保证同一文件系统内 `rename` 为原子操作；
/// 无论成功、取消还是异常，`finally` 均会清理残留暂存文件与临时目录。
Future<void> saveAttachmentParts(
  File destination,
  Stream<Uint8List> parts, {
  required bool Function() isCurrent,
}) async {
  if (!isCurrent()) return;
  // 在 destination 同一父目录创建暂存目录，避免跨卷 rename 失败。
  final directory = await destination.parent.createTemp('.neko-download-');
  final staged = File.fromUri(directory.uri.resolve('download.part'));
  try {
    final output = await staged.open(mode: FileMode.writeOnly);
    try {
      if (!isCurrent()) return;
      await for (final part in parts) {
        if (!isCurrent()) return;
        await output.writeFrom(part);
      }
      await output.flush();
    } finally {
      await output.close();
    }
    // 仅当整个下载流程完成且任务仍有效时，才将暂存文件提交到最终路径。
    if (isCurrent()) await staged.rename(destination.path);
  } finally {
    if (await staged.exists()) await staged.delete();
    await directory.delete();
  }
}
