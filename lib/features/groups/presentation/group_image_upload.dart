// 群组图片选取与上传辅助方法，供群头像、封面及群内帖子配图等场景复用。
// 在文件选择器返回后会校验页面挂载态、调用方有效性回调与 `mediaApiProvider` 会话一致性，并兼容 Web 字节流上传与原生文件路径回退上传。

import 'dart:io';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/providers/providers.dart';

/// 弹出系统图片选择器并将所选单张图片上传至媒体服务，返回上传后的公开访问 URL。
/// 若用户取消选择，或在选图期间页面卸载、`isCurrent` 失效或登录态切换，则安全中止并返回 `null`。
Future<String?> pickAndUploadGroupImage({
  required WidgetRef ref,
  String? altText,
  bool Function()? isCurrent,
}) async {
  // 在打开异步文件选择器前先捕获当前会话对应的 MediaApi 实例，用于返回后比对是否发生账号/端点切换。
  final api = ref.read(mediaApiProvider);
  final result = await FilePicker.platform.pickFiles(
    type: FileType.image,
    allowMultiple: false,
    withData: true,
  );
  if (result == null || result.files.isEmpty) return null;
  // 若选图期间页面已销毁、调用方上下文已过期或会话客户端已被重建，则放弃上传以避免跨会话串图。
  if (!ref.context.mounted ||
      isCurrent?.call() == false ||
      !identical(api, ref.read(mediaApiProvider))) {
    return null;
  }

  final picked = result.files.single;
  // 未提供有效替代文本时，回退使用原始文件名作为无障碍 altText。
  final label = altText == null || altText.trim().isEmpty
      ? picked.name
      : altText.trim();

  // 优先走内存字节上传路径，同时适配 Web 与已通过 `withData: true` 读取字节的移动端/桌面端。
  if (picked.bytes != null) {
    final asset = await api.uploadBytes(
      bytes: picked.bytes!,
      fileName: picked.name,
      mediaType: 'image',
      altText: label,
    );
    return asset.publicUrl;
  }

  // 非 Web 平台若未能直接拿到字节流，则回退按本地文件路径流式上传。
  if (!kIsWeb && picked.path != null) {
    final asset = await api.uploadFile(
      file: File(picked.path!),
      mediaType: 'image',
      altText: label,
    );
    return asset.publicUrl;
  }

  throw Exception('image file is empty');
}
