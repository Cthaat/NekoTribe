import 'dart:io';

import 'package:dio/dio.dart';
import 'package:file_picker/file_picker.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:mime/mime.dart';

import '../../media/data/b13_media_upload_api.dart';
import '../../media/data/media_api.dart';
import '../../media/domain/b13_media_multipart.dart';
import '../../posts/domain/post_models.dart';

const chatAttachmentMaxBytes = 500 * 1024 * 1024;

Future<V2MediaAsset> uploadChatAttachment(
  MediaApi api,
  PlatformFile file,
  CancelToken cancelToken, {
  B13MediaUploadApi? b13Api,
  bool b13Enabled = false,
  void Function(B13UploadProgress progress)? onProgress,
}) {
  final mime = lookupMimeType(
    file.name,
    headerBytes: file.bytes?.take(16).toList(),
  );
  final type = switch (mime?.split('/').first) {
    'image' => 'image',
    'video' => 'video',
    'audio' => 'audio',
    _ => 'file',
  };
  if (b13Enabled && b13Api != null) {
    if (file.bytes case final bytes?) {
      return b13Api.uploadBytes(
        bytes: bytes,
        fileName: file.name,
        mediaType: type,
        mimeType: mime,
        altText: file.name,
        accessScope: B13AccessScope.chat,
        cancelToken: cancelToken,
        onProgress: onProgress,
      );
    }
    if (!kIsWeb && file.path != null) {
      return b13Api.uploadFile(
        file: File(file.path!),
        mediaType: type,
        mimeType: mime,
        altText: file.name,
        accessScope: B13AccessScope.chat,
        cancelToken: cancelToken,
        onProgress: onProgress,
      );
    }
  }
  if (file.bytes case final bytes?) {
    return api.uploadBytes(
      bytes: bytes,
      fileName: file.name,
      mediaType: type,
      mimeType: mime,
      altText: file.name,
      accessScope: 'chat',
      cancelToken: cancelToken,
    );
  }
  if (file.readStream case final stream?) {
    return api.uploadStream(
      chunks: stream,
      length: file.size,
      fileName: file.name,
      mediaType: type,
      altText: file.name,
      accessScope: 'chat',
      cancelToken: cancelToken,
    );
  }
  if (!kIsWeb && file.path != null) {
    return api.uploadFile(
      file: File(file.path!),
      mediaType: type,
      altText: file.name,
      accessScope: 'chat',
      cancelToken: cancelToken,
    );
  }
  throw const FormatException('Chat attachment is unavailable');
}
