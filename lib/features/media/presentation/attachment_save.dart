import 'dart:typed_data';

/// A browser download request has no observable completion signal.
enum AttachmentSaveResult { saved, requested, cancelled }

typedef AttachmentSaver = Future<AttachmentSaveResult> Function(
  String fileName, {
  required Future<Uint8List> Function() readBytes,
  required Stream<Uint8List> Function() readParts,
  required bool Function() isCurrent,
});
