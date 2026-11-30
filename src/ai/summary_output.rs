use std::sync::LazyLock;

use regex::Regex;

static LINK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?ix)(?:\b[a-z][a-z0-9+.-]{0,31}://|\bwww\.|",
        r"(?:^|[\s(<])//[a-z0-9]|\b(?:mailto|tel|sms|data|javascript):\S|",
        r"\]\s*\(|(?m:^[\t ]{0,3}\[[^\]\r\n]+\]:[\t ]*\S))"
    ))
    .expect("static summary link pattern")
});

pub(super) fn valid(text: &str) -> bool {
    super::translation_cache::valid_output(text) && !LINK.is_match(text)
}
