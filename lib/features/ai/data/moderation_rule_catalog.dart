// 本地内置公开服务条款目录的加载与 SHA-256 完整性校验工具。
// 供审核建议弹窗点击引用条款时读取正文使用：按条款 ID 推导章节与语种并从资产包加载文档，
// 通过与后端一致的定长 UTF-8 字节帧重新计算哈希，确保展示给审核员的条款与 AI 引用版本完全一致。

import 'dart:convert';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';
import 'package:flutter/services.dart';

import '../../../core/utils/json_utils.dart';
import 'ai_moderation_advice_api.dart';

/// 根据审核建议中的条款引用读取并校验本地公开条款全文。
///
/// 约定条款 ID `1..4` 映射中文条款，`5..8` 映射英文条款，分别对应四个固定章节；
/// 仅当本地资产文档重新计算的 SHA-256 摘要与 `reference.version` 一致时返回标题与段落，否则返回 `null`。
Future<({String title, List<String> blocks})?> readModerationRule(
  ModerationRule reference, {
  AssetBundle? bundle,
}) async {
  const sections = ['acceptance', 'accounts', 'conduct', 'termination'];
  if (reference.id < 1 || reference.id > 8) return null;
  // 按协议规则将 1..8 映射为 `(section, locale)` 及对应的站内锚点路径。
  final section = sections[(reference.id - 1) % sections.length];
  final locale = reference.id <= sections.length ? 'zh' : 'en';
  final key = 'terms.$section';
  final href = '/$locale/auth/terms#$section';
  final raw = await (bundle ?? rootBundle).loadString(
    'contracts/requirements/ai-public-terms-catalog.json',
  );
  final documents = toMap(jsonDecode(raw))['documents'];
  if (documents is! List) return null;
  for (final item in documents) {
    final row = toMap(item);
    if (row['key'] != key || row['locale'] != locale || row['href'] != href) {
      continue;
    }
    final title = row['title'];
    final content = row['blocks'];
    if (title is! String ||
        content is! List ||
        content.any((block) => block is! String)) {
      return null;
    }
    final blocks = content.cast<String>();
    // Use the same ordered UTF-8 byte framing as the server's public terms catalog.
    // 使用 `neko-ai-terms-v1\0` 域分离前缀加 `<byteLen>:<utf8>` 帧格式防止字段拼接歧义。
    final framed = BytesBuilder()..add(utf8.encode('neko-ai-terms-v1\u0000'));
    for (final part in [
      '${reference.id}',
      key,
      locale,
      href,
      title,
      '${blocks.length}',
      ...blocks,
    ]) {
      final bytes = utf8.encode(part);
      framed.add(utf8.encode('${bytes.length}:'));
      framed.add(bytes);
    }
    // 只有版本哈希完全吻合才允许展示，防止本地资源滞后导致审核员误读过期条款。
    return sha256.convert(framed.takeBytes()).toString() == reference.version
        ? (title: title, blocks: blocks)
        : null;
  }
  return null;
}
