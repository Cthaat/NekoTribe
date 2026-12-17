/**
 * 帖子 Markdown 安全渲染与首链接提取模块。
 * 职责：结合 `markdown-it`、`highlight.js`（按需注册 8 种常用代码语言）与 `sanitize-html` 严格白名单，
 * 将用户编写的 Markdown 转换为防 XSS 的安全 HTML，同时支持从 Markdown 语法树提取首个可预览外链。
 * 安全不变量：禁止原始 HTML、禁止外链 `<img>` 渲染、仅放行无凭据 HTTP(S) 链接并强制附加 `noopener noreferrer`。
 */
import MarkdownIt from 'markdown-it';
import sanitizeHtml from 'sanitize-html';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import go from 'highlight.js/lib/languages/go';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import { firstPreviewUrl, previewUrl } from './link-preview.ts';

// 仅按需注册前端展示支持的 8 种代码高亮语言，控制打包体积与解析面
for (const [language, grammar] of Object.entries({bash,go,javascript,json,python,rust,sql,typescript})) {
  hljs.registerLanguage(language,grammar);
}

/** 校验链接是否为不带凭据且含合法主机名的 `http:`/`https:` 绝对 URL，阻断 `javascript:` 等危险协议。 */
function safeLink(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !!url.hostname && !url.username && !url.password;
  } catch { return false; }
}

// 初始化禁用原生 HTML 的 Markdown 解析器，并对已注册语言启用 highlight.js 语法着色
const parser = new MarkdownIt({
  html: false,
  highlight(code, name) {
    const language = name.toLowerCase();
    return hljs.getLanguage(language) ? hljs.highlight(code,{language,ignoreIllegals:true}).value : '';
  },
});
parser.validateLink = safeLink;
// 禁止在 Markdown 中直接渲染外部图片，统一降级为 HTML 转义后的替代文字以防外链追踪像素与内容绕过
parser.renderer.rules.image = (tokens,index) => parser.utils.escapeHtml(tokens[index]?.content ?? '');

/**
 * 将帖子 Markdown 源码渲染并净化为可直接绑定 `v-html` 的安全 HTML 字符串。
 * 通过 `sanitize-html` 严格限制允许标签、属性、`language-*`/`hljs-*` 高亮类名与协议；
 * 合法 `<a>` 自动附加新标签页打开及 `noopener noreferrer`，非法链接则降级为普通 `<span>`。
 */
export function renderPostMarkdown(source: string): string {
  return sanitizeHtml(parser.render(source),{
    allowedTags:['p','h1','h2','h3','h4','h5','h6','em','strong','s','code','pre','span','blockquote',
      'ul','ol','li','hr','br','a','table','thead','tbody','tr','th','td'],
    allowedAttributes:{a:['href','title','target','rel'],ol:['start'],code:['class'],span:['class']},
    allowedClasses:{code:['language-*'],span:['hljs-*']},
    allowedSchemes:['http','https'],
    allowProtocolRelative:false,
    parseStyleAttributes:false,
    transformTags:{a:(_tag,attributes) => safeLink(attributes.href ?? '')
      ? {tagName:'a',attribs:{...attributes,target:'_blank',rel:'noopener noreferrer'}}
      : {tagName:'span',attribs:{}}},
  });
}

/**
 * 解析 Markdown 词法 token 流，按文档出现顺序提取首个通过 `previewUrl` 安全校验的外链。
 * 同时覆盖显式 Markdown 链接（`link_open` 的 `href`）与纯文本节点中的裸露 URL，自动跳过代码块内文本。
 */
export function firstMarkdownPreviewUrl(source: string): string | null {
  for (const block of parser.parse(source, {})) {
    for (const token of block.children ?? []) {
      const url = token.type === 'link_open' ? previewUrl(String(token.attrGet('href') ?? '')) :
        token.type === 'text' ? firstPreviewUrl(token.content) : null;
      if (url) return url;
    }
  }
  return null;
}
