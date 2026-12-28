import 'dart:io';
import 'dart:typed_data';

import 'package:file_picker/file_picker.dart';

import 'attachment_save.dart';

Future<AttachmentSaveResult> saveAttachment(
  String fileName, {
  required Future<Uint8List> Function() readBytes,
  required Stream<Uint8List> Function() readParts,
  required bool Function() isCurrent,
}) async {
  if (!isCurrent()) return AttachmentSaveResult.cancelled;
  final mobile = Platform.isAndroid || Platform.isIOS;
  final bytes = mobile ? await readBytes() : null;
  if (!isCurrent()) return AttachmentSaveResult.cancelled;
  final path = await FilePicker.platform.saveFile(
    fileName: fileName,
    bytes: bytes,
  );
  if (path == null || path.isEmpty || !isCurrent()) {
    return AttachmentSaveResult.cancelled;
  }
  if (mobile) return AttachmentSaveResult.saved;
  return saveAttachmentParts(File(path), readParts(), isCurrent: isCurrent);
}

Future<AttachmentSaveResult> saveAttachmentParts(
  File destination,
  Stream<Uint8List> parts, {
  required bool Function() isCurrent,
}) async {
  if (!isCurrent()) return AttachmentSaveResult.cancelled;
  final directory = await destination.parent.createTemp('.neko-download-');
  final staged = File.fromUri(directory.uri.resolve('download.part'));
  try {
    final output = await staged.open(mode: FileMode.writeOnly);
    try {
      if (!isCurrent()) return AttachmentSaveResult.cancelled;
      await for (final part in parts) {
        if (!isCurrent()) return AttachmentSaveResult.cancelled;
        await output.writeFrom(part);
      }
      await output.flush();
    } finally {
      await output.close();
    }
    if (!isCurrent()) return AttachmentSaveResult.cancelled;
    await staged.rename(destination.path);
    return AttachmentSaveResult.saved;
  } finally {
    if (await staged.exists()) await staged.delete();
    await directory.delete();
  }
}
