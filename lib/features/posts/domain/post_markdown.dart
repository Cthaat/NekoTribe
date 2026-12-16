// 帖子 Markdown 领域工具：定义 Markdown 正文字节上限与摘要长度常量，提供合法性校验、
// 受控扩展集 AST 解析以及用于发帖 `content` 同步和卡片预览的纯文本摘要提取逻辑。

import 'dart:convert';

import 'package:markdown/markdown.dart' as md;

/// 帖子 Markdown 原文允许的最大 UTF-8 字节数（16 KiB），与服务端校验一致。
const postMarkdownMaxBytes = 16384;
/// 从 Markdown 生成纯文本摘要（同步到 `content` 字段）时的最大 Unicode 码点数。
const postMarkdownExcerptCodePoints = 280;
final _summaryWhitespace = RegExp(r'\s+');

/// 编辑帖子时的 Markdown 更新包装类型，用于区分“未修改 Markdown（参数为 `null`）”
/// 与“显式清空 Markdown 退回纯文本（`(body: null)`）”。
typedef PostMarkdownUpdate = ({String? body});

/// 校验 Markdown 原文非纯空白且 UTF-8 编码体积不超过 `postMarkdownMaxBytes`。
bool isValidPostMarkdown(String source) =>
    source.trim().isNotEmpty &&
    utf8.encode(source).length <= postMarkdownMaxBytes;

/// 安全读取任意 JSON 值为合法 Markdown 字符串；类型不符或校验失败时返回 `null`。
String? readPostMarkdown(Object? source) =>
    source is String && isValidPostMarkdown(source) ? source : null;

/// 使用受控语法扩展（围栏代码块、表格、内联 HTML 识别与删除线）将 Markdown 解析为 AST 节点列表。
///
/// 关闭 `encodeHtml` 是因为客户端通过 Flutter Widget 直接渲染文本，而非拼装 HTML 字符串。
List<md.Node> parsePostMarkdown(String source) => md.Document(
  encodeHtml: false,
  extensionSet: md.ExtensionSet(
    const [md.FencedCodeBlockSyntax(), md.TableSyntax()],
    [md.InlineHtmlSyntax(), md.StrikethroughSyntax()],
  ),
).parse(source);

/// 将 Markdown 源码转换为紧凑纯文本摘要，并按 Unicode 码点安全截断（避免截断代理对）。
String postMarkdownExcerpt(String source) {
  final text = StringBuffer();
  // 递归遍历 AST 节点：提取文本与图片替代文字，并在块级元素闭合后补空格防止词句粘连。
  void collect(md.Node node) {
    if (node is! md.Element) {
      text.write(node.textContent);
      return;
    }
    if (node.tag == 'img') {
      text.write(node.attributes['alt'] ?? '');
      return;
    }
    if (node.tag == 'br') text.write(' ');
    for (final child in node.children ?? const <md.Node>[]) {
      collect(child);
    }
    if (const {
      'p',
      'li',
      'blockquote',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'th',
      'td',
      'pre',
    }.contains(node.tag)) {
      text.write(' ');
    }
  }

  for (final node in parsePostMarkdown(source)) {
    collect(node);
    text.write(' ');
  }
  final summary = text.toString().replaceAll(_summaryWhitespace, ' ').trim();
  // 若 AST 仅含空结构（如无 alt 的纯图片或分隔线），回退为压缩空白后的原始源码。
  final plain = summary.isEmpty
      ? source.replaceAll(_summaryWhitespace, ' ').trim()
      : summary;
  return String.fromCharCodes(plain.runes.take(postMarkdownExcerptCodePoints));
}
