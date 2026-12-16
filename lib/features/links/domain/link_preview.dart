// 外部链接预览领域逻辑：包含帖子 Markdown/纯文本中的首个合法外链提取、URL 安全归一化与预览卡片模型。
// 核心不变量：仅允许标准端口（80/443）、无 userinfo、长度 <= 2048 UTF-8 字节的 HTTP/HTTPS 链接，
// 提取时跳过代码段、图片及站内排除域名，并智能剥离裸链末尾的中英文标点与多余闭合括号。

import 'dart:convert';

import 'package:markdown/markdown.dart' as md;

import '../../posts/domain/post_markdown.dart';

// 链接最大允许的 UTF-8 字节长度（与后端预览抓取服务约束保持一致）
const _maxUrlBytes = 2048;
final _httpLink = RegExp(r'https?://[^\s<>"\x00-\x1f]+', caseSensitive: false);
final _authority = RegExp(r'^https?://([^/?#]+)', caseSensitive: false);
final _urlUnsafe = RegExp(r'[\s\\\x00-\x1f\x7f]');
final _htmlTag = RegExp(r'<[^<>]*>');
final _rawCode = RegExp(
  r'<(script|style|pre|code)\b[^>]*>[\s\S]*?(?:</\1\s*>|$)',
  caseSensitive: false,
);
const _trailingPunctuation = '''.,;:!?'"，。；：！？、》」』''';

/// 快速预检文本是否可能包含 HTTP/HTTPS 链接，用于列表渲染时跳过无外链帖子的 Markdown AST 解析开销。
bool mayHaveLinkPreview(String text) => _httpLink.hasMatch(text);

/// 校验并规范化待预览 URL：拒绝控制字符、反斜杠、userinfo 与非常规端口，去除 fragment 并补齐根路径 `/`。
Uri? normalizePreviewUrl(String value) {
  if (value.isEmpty ||
      _urlUnsafe.hasMatch(value) ||
      utf8.encode(value).length > _maxUrlBytes) {
    return null;
  }
  // 禁止 authority 中含 `@`（即 user:pass@host），防范凭据注入与主机名混淆
  final authority = _authority.firstMatch(value)?.group(1);
  if (authority == null || authority.contains('@')) return null;
  final uri = Uri.tryParse(value);
  if (uri == null || uri.host.isEmpty) return null;
  // 仅放行 http:80 与 https:443 默认端口，降低客户端向服务端提交非常规端口抓取请求的风险
  final expectedPort = switch (uri.scheme) {
    'http' => 80,
    'https' => 443,
    _ => null,
  };
  if (expectedPort == null || uri.port != expectedPort) return null;
  final withoutFragment = uri.removeFragment();
  final target = uri.path.isEmpty
      ? withoutFragment.replace(path: '/')
      : withoutFragment;
  return utf8.encode(target.toString()).length <= _maxUrlBytes ? target : null;
}

/// 剥离纯文本裸链尾部附带的中英文句末标点及多余闭合括号，同时保留 URL 内成对出现的括号（如维基词条）。
String _trimLinkPunctuation(String target) {
  var end = target.length;
  const pairs = {')': '(', ']': '[', '}': '{'};
  final excessClosing = <String, int>{};
  while (end > 0) {
    final last = target[end - 1];
    if (_trailingPunctuation.contains(last)) {
      end--;
      continue;
    }
    final opening = pairs[last];
    if (opening == null) break;
    // 仅当闭合括号数量严格多于对应的开括号时，才将末尾闭合括号视作外层句子标点裁掉
    final excess = excessClosing.putIfAbsent(
      last,
      () => last.allMatches(target).length - opening.allMatches(target).length,
    );
    if (excess <= 0) break;
    excessClosing[last] = excess - 1;
    end--;
  }
  return target.substring(0, end);
}

/// 按文档阅读顺序从 Markdown/正文 `source` 中提取首个合法外部预览链接，自动忽略 `excludedHosts` 站内域名。
Uri? firstPreviewUrl(String source, {Set<String> excludedHosts = const {}}) {
  if (!mayHaveLinkPreview(source)) return null;
  Uri? external(String candidate) {
    final url = normalizePreviewUrl(candidate);
    // 去掉 FQDN 末尾可能存在的根域点号，避免 `example.com.` 绕过排除列表
    final host = url?.host.replaceFirst(RegExp(r'\.$'), '');
    return url != null && !excludedHosts.contains(host) ? url : null;
  }

  final List<md.Node> nodes;
  try {
    nodes = parsePostMarkdown(source);
  } on StackOverflowError {
    // 极端深层嵌套 Markdown 导致解析器栈溢出时安全降级为无预览，不影响正文渲染
    return null;
  }
  // 使用显式栈做前序深度优先遍历（反向入栈保证从左到右阅读顺序），避免深层 AST 递归溢出
  final pending = nodes.reversed.toList();
  while (pending.isNotEmpty) {
    final node = pending.removeLast();
    if (node is md.Element) {
      switch (node.tag) {
        case 'a':
          final url = external(node.attributes['href'] ?? '');
          if (url != null) return url;
        case 'img':
        case 'code':
        case 'pre':
          // 跳过图片、行内代码与代码块中的链接，不为其生成外部网页卡片
          break;
        default:
          final children = node.children;
          if (children != null) pending.addAll(children.reversed);
      }
    } else {
      // 剔除原始 HTML 中的 script/style/pre/code 块及普通标签后再扫描纯文本裸链
      final text = node.textContent
          .replaceAll(_rawCode, ' ')
          .replaceAll(_htmlTag, ' ');
      for (final match in _httpLink.allMatches(text)) {
        final url = external(_trimLinkPunctuation(match.group(0)!));
        if (url != null) return url;
      }
    }
  }
  return null;
}

/// 服务端返回并经客户端严格校验的外部链接预览元数据模型。
class V2LinkPreview {
  /// 构造链接预览摘要对象。
  const V2LinkPreview({
    required this.url,
    required this.title,
    required this.description,
    required this.siteName,
  });

  /// 经归一化校验后的最终规范链接地址。
  final Uri url;

  /// 网页标题（最长 160 个 Unicode 标量，可为空字符串）。
  final String title;

  /// 网页简介摘要（最长 280 个 Unicode 标量，可为空字符串）。
  final String description;

  /// 站点名称（最长 96 个 Unicode 标量，为空时 UI 回退展示 host）。
  final String siteName;

  /// 解析并校验预览响应 JSON：要求规范 URL 合法、各文本字段不超过标量上限且至少存在一项非空展示内容。
  factory V2LinkPreview.fromJson(Map<String, dynamic> data) {
    String field(String name, int maximum) {
      final value = data[name];
      if (value is! String || value.runes.length > maximum) {
        throw const FormatException('Invalid link preview metadata');
      }
      return value.trim();
    }

    final rawUrl = data['url'];
    final url = rawUrl is String ? normalizePreviewUrl(rawUrl) : null;
    if (url == null) throw const FormatException('Invalid link preview URL');
    final title = field('title', 160);
    final description = field('description', 280);
    final siteName = field('site_name', 96);
    if (title.isEmpty && description.isEmpty && siteName.isEmpty) {
      throw const FormatException('Empty link preview');
    }
    return V2LinkPreview(
      url: url,
      title: title,
      description: description,
      siteName: siteName,
    );
  }
}
