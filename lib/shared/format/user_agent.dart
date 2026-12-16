// User-Agent 解析与安全通知消息精简工具。
// 将登录设备列表和安全通知中冗长的 `Mozilla/...` 原始 UA 提取为“浏览器 · 操作系统”摘要，
// 同时保留 `rawUserAgent` 供用户展开查看设备原始标识。

/// 解析后的 User-Agent 结构，包含识别出的浏览器名、操作系统名与合并摘要。
class ParsedUserAgent {
  const ParsedUserAgent({
    required this.browser,
    required this.os,
    required this.summary,
  });

  final String browser;
  final String os;
  final String summary;
}

/// 安全/登录通知文案格式化结果。
///
/// `text` 为可直接展示的精简正文；若检测到原始 UA，`rawUserAgent` 保留原文供展开核对，`summary` 为替换摘要。
class FormattedSecurityMessage {
  const FormattedSecurityMessage({
    required this.text,
    this.rawUserAgent,
    this.summary,
  });

  final String text;
  final String? rawUserAgent;
  final String? summary;
}

// 匹配通知文本中内嵌的标准 `Mozilla/x.y (...)` 及其后续产品/版本标识序列。
final RegExp _uaTokenPattern = RegExp(
  r'Mozilla\/[0-9.]+\s*\([^)]+\)(?:\s+(?:\([^)]+\)|[A-Za-z0-9_.+-]+\/[A-Za-z0-9_.+-]+))*',
  caseSensitive: false,
);

/// 将原始 User-Agent 字符串解析为可读的浏览器与操作系统信息；均无法识别时返回 `null`。
/// Parses a raw User-Agent string into human-readable browser and OS names.
ParsedUserAgent? parseUserAgent(String raw) {
  final source = raw.trim();
  if (source.isEmpty) return null;

  // 浏览器识别顺序不可随意调换：Edge/Opera 等 Chromium 系 UA 同时包含 `Chrome/` 与 `Safari/`，
  // 因此必须优先匹配衍生浏览器标记，最后再兜底匹配 Chrome 与 Safari。
  var browser = '';
  if (source.contains('Edg/') || source.contains('EdgA/') || source.contains('EdgiOS/')) {
    browser = 'Edge';
  } else if (source.contains('OPR/') || source.contains('Opera')) {
    browser = 'Opera';
  } else if (source.contains('Firefox/') || source.contains('FxiOS/')) {
    browser = 'Firefox';
  } else if (source.contains('Chrome/') || source.contains('CriOS/')) {
    browser = 'Chrome';
  } else if (source.contains('Safari/')) {
    browser = 'Safari';
  }

  // 操作系统识别顺序同理：iOS 设备 UA 常含 `like Mac OS X`，Android UA 常含 `Linux`，
  // 需先匹配移动平台再匹配桌面平台以避免误判。
  var os = '';
  if (RegExp(r'iPhone|iPad|iPod', caseSensitive: false).hasMatch(source)) {
    os = 'iOS';
  } else if (source.contains('Android')) {
    os = 'Android';
  } else if (source.contains('Windows')) {
    os = 'Windows';
  } else if (source.contains('Mac OS X') || source.contains('Macintosh')) {
    os = 'macOS';
  } else if (source.contains('Linux') || source.contains('X11')) {
    os = 'Linux';
  }

  if (browser.isEmpty && os.isEmpty) return null;
  final summary = (browser.isNotEmpty && os.isNotEmpty)
      ? '$browser · $os'
      : (browser.isNotEmpty ? browser : os);
  return ParsedUserAgent(browser: browser, os: os, summary: summary);
}

/// 将安全或登录通知中的原始 `Mozilla/5.0` UA 片段替换为紧凑摘要，同时保留原始字符串供展开查看。
/// Replaces embedded raw Mozilla/5.0 User-Agent strings inside a security/login
/// notification message with a compact summary while preserving the raw string
/// for optional expandable inspection.
FormattedSecurityMessage formatSecurityMessage(String message) {
  final match = _uaTokenPattern.firstMatch(message);
  if (match == null) {
    // 正则未匹配到内嵌片段时，检查整段文本本身是否为简化格式的 Mozilla UA 字符串。
    final direct = parseUserAgent(message);
    if (direct != null && message.contains('Mozilla/')) {
      return FormattedSecurityMessage(
        text: direct.summary,
        rawUserAgent: message.trim(),
        summary: direct.summary,
      );
    }
    return FormattedSecurityMessage(text: message);
  }
  final rawUa = match.group(0)!.trim();
  final parsed = parseUserAgent(rawUa);
  // 若正则捕获了 UA 片段但无法解析出已知浏览器/系统，则保留原文不强行改写。
  if (parsed == null) {
    return FormattedSecurityMessage(text: message, rawUserAgent: rawUa);
  }
  final replaced = message.replaceRange(match.start, match.end, parsed.summary);
  return FormattedSecurityMessage(
    text: replaced,
    rawUserAgent: rawUa,
    summary: parsed.summary,
  );
}
