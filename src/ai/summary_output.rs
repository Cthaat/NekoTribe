// AI 摘要输出安全校验模块：复用基础输出长度/非空检查，并禁止摘要中出现任何 URL、
// 协议相对链接、危险 scheme（如 javascript:/data:/mailto:）或 Markdown 链接语法，
// 防止模型幻觉或提示词注入在摘要中夹带未授权外链。
use std::sync::LazyLock;

use regex::Regex;

/// 预编译链接探测正则：覆盖常见 scheme://、`www.`、协议相对 `//`、特殊 scheme 及 Markdown 行内/引用链接。
static LINK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?ix)(?:\b[a-z][a-z0-9+.-]{0,31}://|\bwww\.|",
        r"(?:^|[\s(<])//[a-z0-9]|\b(?:mailto|tel|sms|data|javascript):\S|",
        r"\]\s*\(|(?m:^[\t ]{0,3}\[[^\]\r\n]+\]:[\t ]*\S))"
    ))
    .expect("static summary link pattern")
});

/// 校验摘要文本满足输出基础边界约束且不包含任何链接形态。
pub(super) fn valid(text: &str) -> bool {
    super::translation_cache::valid_output(text) && !LINK.is_match(text)
}
