/**
 * User-Agent 解析与安全通知文案精简工具。
 * 职责：从原始浏览器 UA 字符串识别主流浏览器与操作系统，并将账号安全通知中嵌入的长段
 * `Mozilla/...` UA 替换为紧凑可读的“浏览器 · 操作系统”摘要，同时保留原始 UA 便于展开核查。
 */

/** 解析后的浏览器与操作系统摘要结构。 */
export interface ParsedUserAgent {
  browser: string;
  os: string;
  summary: string;
}

/** 安全通知文案替换结果，同时保留原文提取出的 UA 与精简摘要。 */
export interface FormattedSecurityMessage {
  text: string;
  rawUserAgent: string | null;
  summary: string | null;
}

// 匹配嵌入在安全通知正文中的标准 Mozilla/x.y (...) Token/Version 序列
const UA_PATTERN =
  /Mozilla\/[0-9.]+\s*\([^)]+\)(?:\s+(?:\([^)]+\)|[A-Za-z0-9_.+-]+\/[A-Za-z0-9_.+-]+))*/i;

/**
 * 解析原始 User-Agent 字符串中的浏览器与操作系统名称并组合摘要。
 * 检测顺序专门处理 UA 伪装包含关系：Edge/Opera/Firefox 优先于 Chrome，Chrome 优先于 Safari；
 * iOS（含“like Mac OS X”）优先于 macOS，Android（含“Linux”）优先于 Linux。
 */
export function parseUserAgent(raw: string): ParsedUserAgent | null {
  const source = raw.trim();
  if (!source) return null;

  // 按特异度从高到低匹配浏览器标识，避免 Chromium 系浏览器被误判为 Chrome 或 Safari
  let browser = '';
  if (source.includes('Edg/') || source.includes('EdgA/') || source.includes('EdgiOS/')) {
    browser = 'Edge';
  } else if (source.includes('OPR/') || source.includes('Opera')) {
    browser = 'Opera';
  } else if (source.includes('Firefox/') || source.includes('FxiOS/')) {
    browser = 'Firefox';
  } else if (source.includes('Chrome/') || source.includes('CriOS/')) {
    browser = 'Chrome';
  } else if (source.includes('Safari/')) {
    browser = 'Safari';
  }

  // 优先匹配移动平台，避免 iOS 被归为 macOS、Android 被归为通用 Linux
  let os = '';
  if (/iPhone|iPad|iPod/i.test(source)) {
    os = 'iOS';
  } else if (source.includes('Android')) {
    os = 'Android';
  } else if (source.includes('Windows')) {
    os = 'Windows';
  } else if (source.includes('Mac OS X') || source.includes('Macintosh')) {
    os = 'macOS';
  } else if (source.includes('Linux') || source.includes('X11')) {
    os = 'Linux';
  }

  if (!browser && !os) return null;
  const summary = browser && os ? `${browser} · ${os}` : browser || os;
  return { browser, os, summary };
}

/**
 * 将账号安全提醒文本中的原始 UA 字符串就地替换为精简摘要。
 * 若未命中标准括号结构但整条文本包含 `Mozilla/` 且可解析，则回退为整段摘要替换；
 * 无法识别具体浏览器/系统时保留原文并在 `rawUserAgent` 中回传命中的原始片段。
 */
export function formatSecurityMessage(message: string): FormattedSecurityMessage {
  const match = UA_PATTERN.exec(message);
  if (!match) {
    // 兼容精简或非标准括号格式的纯 Mozilla UA 文本
    const direct = parseUserAgent(message);
    if (direct && message.includes('Mozilla/')) {
      return {
        text: direct.summary,
        rawUserAgent: message.trim(),
        summary: direct.summary
      };
    }
    return { text: message, rawUserAgent: null, summary: null };
  }
  const rawUa = match[0].trim();
  const parsed = parseUserAgent(rawUa);
  if (!parsed) {
    return { text: message, rawUserAgent: rawUa, summary: null };
  }
  // 仅替换匹配区间，保留消息前后文的自然语言描述
  const replaced = `${message.slice(0, match.index)}${parsed.summary}${message.slice(match.index + match[0].length)}`;
  return {
    text: replaced,
    rawUserAgent: rawUa,
    summary: parsed.summary
  };
}
