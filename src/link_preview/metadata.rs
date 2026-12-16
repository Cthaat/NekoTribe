// 链接预览 HTML 元数据安全提取器。
// 上游 `src/link_preview.rs` 在完成 SSRF 防护（公网域名/IP/CIDR 校验、DNS 绑定、重定向及响应体大小限制）后，
// 将通过校验的 HTML 字节流交由本模块解析。
// 本模块仅运行 `html5ever` 流式分词器（不构建 DOM 树以控制内存与 CPU），提取 `<title>` 与 OpenGraph/标准 `<meta>`，
// 严格忽略 `<template>` 子树并切换 `<script>`/`<style>`/`<textarea>` 等原始文本分词状态，防止伪造标签污染元数据。

use super::{policy, Preview};
use html5ever::{
    tendril::StrTendril,
    tokenizer::{
        states::RawKind, BufferQueue, Tag, TagKind, Token, TokenSink, TokenSinkResult, Tokenizer,
    },
};
use std::cell::RefCell;
use url::Url;

/// 流式分词过程中累积的页面元数据与上下文状态。
#[derive(Default)]
struct PageText {
    /// 首个顶层 `<title>` 元素的原始文本内容。
    title: String,
    /// `<meta name="description">` 提取并清洗后的描述文本。
    description: String,
    /// `<meta property="og:title">` 提取并清洗后的标题（优先级高于 `<title>`）。
    og_title: String,
    /// `<meta property="og:description">` 提取并清洗后的描述（优先级高于 `description`）。
    og_description: String,
    /// `<meta property="og:site_name">` 提取并清洗后的站点名称。
    site_name: String,
    /// 标记当前分词游标是否位于首个有效 `<title>` 标签内部。
    in_title: bool,
    /// 当前嵌套的 `<template>` 深度；非零时处于惰性模板内，不采集其中的 `<meta>` 与 `<title>`。
    template_depth: usize,
}

/// 从已通过 SSRF 与体积校验的目标 URL 及其 HTML 响应体中提取 `Preview`。
/// 若最终标题和描述均为空则返回 `None`（不返回仅有域名的空壳预览）；否则按契约优先级与字数上限组装结果。
pub(super) fn preview(target: &Url, body: &[u8]) -> Option<Preview> {
    let input = BufferQueue::default();
    // 容错解码非标准 UTF-8 网页字节，避免编码异常中断预览解析。
    input.push_back(StrTendril::from_slice(&String::from_utf8_lossy(body)));
    let tokenizer = Tokenizer::new(MetadataSink(RefCell::default()), Default::default());
    let _ = tokenizer.feed(&input);
    tokenizer.end();
    let page = tokenizer.sink.0.into_inner();

    // 优先采用 OpenGraph 标签，缺失时回退到普通 HTML `<title>` 与 `description`。
    let title = prefer(page.og_title, clean_text(&page.title, policy().title_chars));
    let description = prefer(page.og_description, page.description);
    // 标题与描述都为空说明页面未提供有效预览信息，直接返回 None。
    if title.is_empty() && description.is_empty() {
        return None;
    }
    let host = target.host_str()?;
    // 若仅有描述而无标题，用目标域名兜底标题；站点名缺失时同样回退到目标域名。
    let title = prefer(title, clean_text(host, policy().title_chars));
    let site_name = prefer(page.site_name, clean_text(host, policy().site_name_chars));
    Some(Preview {
        url: target.as_str().to_owned(),
        title,
        description,
        site_name,
    })
}

/// 返回首个非空字符串；若 `first` 为空则回退至 `fallback`。
fn prefer(first: String, fallback: String) -> String {
    if first.is_empty() {
        fallback
    } else {
        first
    }
}

/// 实现 `html5ever::tokenizer::TokenSink` 的内部接收器，通过 `RefCell` 驱动无 DOM 树流式采集。
struct MetadataSink(RefCell<PageText>);

// 仅处理标签事件和处于 `<title>` 内的字符流，丢弃注释、DOCTYPE 等无关 token 以降低开销。
impl TokenSink for MetadataSink {
    type Handle = ();

    fn process_token(&self, token: Token, _: u64) -> TokenSinkResult<()> {
        let mut page = self.0.borrow_mut();
        match token {
            Token::TagToken(tag) => page.tag(&tag),
            Token::CharacterTokens(text) if page.in_title => {
                page.title.push_str(&text);
                TokenSinkResult::Continue
            }
            _ => TokenSinkResult::Continue,
        }
    }
}

impl PageText {
    /// 处理单个 HTML 开始/结束标签，更新元数据采集状态并驱动分词器进入正确的原始文本模式。
    fn tag(&mut self, tag: &Tag) -> TokenSinkResult<()> {
        let name: &str = tag.name.as_ref();
        if tag.kind == TagKind::EndTag {
            match name {
                "title" => self.in_title = false,
                // 使用 saturating_sub 防御网页中孤立或多余的 `</template>` 闭合标签导致下溢。
                "template" => self.template_depth = self.template_depth.saturating_sub(1),
                _ => {}
            }
            return TokenSinkResult::Continue;
        }
        match name {
            "template" => self.template_depth += 1,
            // 仅采集顶层文档流（非 `<template>` 内部）的 `<meta>` 与首个 `<title>`。
            "meta" if self.template_depth == 0 => self.meta(tag),
            "title" => self.in_title = self.template_depth == 0 && self.title.is_empty(),
            _ => {}
        }

        // 按 HTML5 规范向分词器反馈原始文本元素状态，防止 `<script>`/`<style>`/`<noscript>` 等内部字符串
        // 中包含的伪造 `<meta>` 或 `<title>` 文本被误识别为真实标签。
        match name {
            "title" | "textarea" => TokenSinkResult::RawData(RawKind::Rcdata),
            "script" => TokenSinkResult::RawData(RawKind::ScriptData),
            "style" | "xmp" | "iframe" | "noembed" | "noframes" | "noscript" => {
                TokenSinkResult::RawData(RawKind::Rawtext)
            }
            "plaintext" => TokenSinkResult::Plaintext,
            _ => TokenSinkResult::Continue,
        }
    }

    /// 解析 `<meta>` 标签的 `property`/`name` 与 `content` 属性，将目标字段按首次命中优先原则写入状态。
    fn meta(&mut self, tag: &Tag) {
        let attribute = |name: &str| {
            tag.attrs
                .iter()
                .find(|attr| attr.name.local.as_ref() == name)
                .map(|attr| attr.value.as_ref())
        };
        // OpenGraph 标签使用 `property`，传统标签使用 `name`；优先取非空 `property`。
        let key = attribute("property")
            .filter(|value| !value.is_empty())
            .or_else(|| attribute("name"))
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        let Some(content) = attribute("content") else {
            return;
        };
        let (text, limit) = match key.as_str() {
            "og:title" => (&mut self.og_title, policy().title_chars),
            "og:description" => (&mut self.og_description, policy().description_chars),
            "og:site_name" => (&mut self.site_name, policy().site_name_chars),
            "description" => (&mut self.description, policy().description_chars),
            _ => return,
        };
        // 同一元数据字段仅采纳首次出现的非空值，避免页面后部重复或注入标签覆盖主元数据。
        if text.is_empty() {
            *text = clean_text(content, limit);
        }
    }
}

/// 清洗并截断提取出的文本：去除控制字符、将连续空白折叠为单个 ASCII 空格、裁剪首尾空白，
/// 并确保输出不超过 `max_chars` 个 Unicode 字符（不会截断出尾随空格）。
fn clean_text(raw: &str, max_chars: usize) -> String {
    let mut out = String::new();
    let mut characters = 0;
    let mut space = false;
    for ch in raw.chars() {
        if ch.is_whitespace() || ch.is_control() {
            // 仅在已有可见输出后才记录待插入空格，从而自然消除前导空白并折叠连续空白。
            space = !out.is_empty();
            continue;
        }
        // 预先把待补发的分隔空格计入字符预算，防止加上空格与当前字符后超出 `max_chars` 或留下尾随空格。
        if characters + usize::from(space) >= max_chars {
            break;
        }
        if space {
            out.push(' ');
            characters += 1;
            space = false;
        }
        out.push(ch);
        characters += 1;
    }
    out
}
