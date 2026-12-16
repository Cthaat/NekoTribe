// 私有附件 Web 端保存工具（与 `save_attachment_native.dart` 组成平台条件导入对）。
// 优先探测浏览器 File System Access API (`showSaveFilePicker`) 以分片流式落盘（避免大文件撑爆内存）；
// 不支持该 API 的浏览器（如 Firefox/Safari）降级为整包下载后创建 Blob ObjectURL 并触发 `<a download>`。

import 'dart:async';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';
import 'dart:typed_data';

import 'package:web/web.dart' as web;

// 为 `window.showSaveFilePicker` 提供类型安全的 JS 互操作扩展类型。
extension type _SaveFileWindow(JSObject _) implements JSObject {
  external JSPromise<web.FileSystemFileHandle> showSaveFilePicker(
    JSObject options,
  );
}

/// 在 Web 端保存私有附件，自动在流式文件选择器与 Blob 下载降级方案之间切换。
///
/// 每个异步边界前检查 `isCurrent()`，确保用户取消下载或会话变更后及时中止。
Future<void> saveAttachment(
  String fileName, {
  required Future<Uint8List> Function() readBytes,
  required Stream<Uint8List> Function() readParts,
  required bool Function() isCurrent,
}) async {
  if (!isCurrent()) return;
  // 特性探测：Chromium 系桌面浏览器支持 `showSaveFilePicker`，优先走分片流式落盘。
  final picker = web.window.getProperty<JSAny?>('showSaveFilePicker'.toJS);
  if (picker.isA<JSFunction>()) {
    await _saveParts(fileName, readParts, isCurrent);
    return;
  }
  // 降级路径：整包读取到内存并构造只读 Blob，通过隐藏 `<a>` 标签触发浏览器默认下载。
  final bytes = await readBytes();
  if (!isCurrent()) return;
  final blob = web.Blob(
    [bytes.toJS].toJS,
    web.BlobPropertyBag(type: 'application/octet-stream'),
  );
  final url = web.URL.createObjectURL(blob);
  final anchor = web.HTMLAnchorElement()
    ..href = url
    ..download = fileName;
  try {
    anchor.click();
  } finally {
    // 延迟 30 秒回收 ObjectURL，既防止浏览器尚未接管下载即失效，又避免 Blob 长期驻留内存。
    Timer(const Duration(seconds: 30), () => web.URL.revokeObjectURL(url));
  }
}

// 基于 File System Access API 流式写入分片；用户主动关闭弹窗（AbortError）视为正常静默取消，
// 未成功 `close()` 提交前若发生取消或异常则调用 `abort()` 丢弃暂存数据。
Future<void> _saveParts(
  String fileName,
  Stream<Uint8List> Function() readParts,
  bool Function() isCurrent,
) async {
  final web.FileSystemFileHandle file;
  try {
    file = await _SaveFileWindow(web.window)
        .showSaveFilePicker({'suggestedName': fileName}.jsify() as JSObject)
        .toDart;
  } catch (error) {
    // 用户点击文件选择器“取消”会抛出 AbortError，不视为下载失败。
    if (error.toString().startsWith('AbortError:')) return;
    rethrow;
  }
  if (!isCurrent()) return;
  final writer = await file.createWritable().toDart;
  var committed = false;
  try {
    if (!isCurrent()) return;
    await for (final part in readParts()) {
      if (!isCurrent()) return;
      await writer.write(part.toJS).toDart;
    }
    if (!isCurrent()) return;
    // 只有流完全写完且任务仍有效时才 close 提交，否则由 finally 触发 abort 回滚。
    await writer.close().toDart;
    committed = true;
  } finally {
    if (!committed) {
      try {
        await writer.abort().toDart;
      } catch (_) {
        /* The stream may already be closed on error. */
      }
    }
  }
}
