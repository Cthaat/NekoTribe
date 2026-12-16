// 聊天附件上传适配器。
// 根据文件名与文件头魔数推断 MIME 及媒体大类，并按平台能力与特性开关在 B1.3 分片上传和传统 MediaApi 上传之间选择传输通道。
// 所有聊天附件均固定以 `chat` 访问作用域上传，供频道与私信发送器调用。

import 'dart:io';

import 'package:dio/dio.dart';
import 'package:file_picker/file_picker.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:mime/mime.dart';

import '../../media/data/b13_media_upload_api.dart';
import '../../media/data/media_api.dart';
import '../../media/domain/b13_media_multipart.dart';
import '../../posts/domain/post_models.dart';

/// 单个聊天附件允许的最大字节数（500 MiB）。
const chatAttachmentMaxBytes = 500 * 1024 * 1024;

/// 上传选中的聊天附件并返回服务端生成的 `V2MediaAsset`。
/// 策略顺序：若启用 B1.3 且提供 `b13Api`，优先按内存字节或本地文件走分片上传；
/// 否则依次降级到 `MediaApi` 的字节上传、流式上传或非 Web 本地文件上传。
Future<V2MediaAsset> uploadChatAttachment(
  MediaApi api,
  PlatformFile file,
  CancelToken cancelToken, {
  B13MediaUploadApi? b13Api,
  bool b13Enabled = false,
  void Function(B13UploadProgress progress)? onProgress,
}) {
  // 结合扩展名与前 16 字节文件头嗅探 MIME，避免无后缀或伪后缀文件分类失准。
  final mime = lookupMimeType(
    file.name,
    headerBytes: file.bytes?.take(16).toList(),
  );
  // 仅将音视频与图片映射到专用媒体大类，其余统一归类为普通文件。
  final type = switch (mime?.split('/').first) {
    'image' => 'image',
    'video' => 'video',
    'audio' => 'audio',
    _ => 'file',
  };
  // 优先走 B1.3 分片上传链路以支持大文件断点与进度回调（Web 端无本地路径，仅走 bytes）。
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
  // 回退至传统单次上传通道：按 bytes -> readStream -> 本地 path 顺序尝试读取数据源。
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
  // 三种数据源均缺失时说明选择器未提供可读载体，抛出格式异常提示上层处理。
  throw const FormatException('Chat attachment is unavailable');
}
