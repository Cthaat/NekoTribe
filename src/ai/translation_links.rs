// AI 翻译链接安全守卫模块：从原文与译文中提取所有 `http://` / `https://` / `www.` 链接字面量，
// 通过括号平衡与尾随标点剥离精确界定链接边界，并以多重集频次比对确保译文中的每一处链接
// 均原样出自原文且出现次数未超过原文，防范模型幻觉篡改或注入钓鱼链接。
use std::{collections::HashMap, sync::OnceLock};

/// 从文本中按左到右非重叠方式提取所有候选 URL / `www.` 链接字面量切片。
fn literals(text: &str) -> impl Iterator<Item = &str> {
    static START: OnceLock<regex::bytes::Regex> = OnceLock::new();
    let start = START.get_or_init(|| {
        regex::bytes::Regex::new(r"(?i-u:https?://|www\.)").expect("fixed ASCII link prefixes")
    });
    let bytes = text.as_bytes();
    let mut consumed = 0;
    start.find_iter(bytes).filter_map(move |prefix| {
        let from = prefix.start();
        let start_body = prefix.end();
        // 跳过前一条链接内部的子匹配、与前导标识字符粘连的伪前缀，以及缺少合法主机起始字符（含 IPv6 `[`）的片段
        if from < consumed
            || from.checked_sub(1).is_some_and(|previous| {
                bytes[previous].is_ascii_alphanumeric() || b"_.-".contains(&bytes[previous])
            })
            || !bytes
                .get(start_body)
                .is_some_and(|first| first.is_ascii_alphanumeric() || *first == b'[')
        {
            return None;
        }

        // 逐字节扫描链接主体：仅接受可见 ASCII（排除引号/尖括号/反引号），并用栈平衡成对括号避免吞入外围包裹符号
        let mut stack = Vec::new();
        let mut end = start_body;
        for &byte in &bytes[start_body..] {
            if !(b'!'..=b'~').contains(&byte) || b"\"'<>".contains(&byte) || byte == 0x60 {
                break;
            }
            let opening = match byte {
                b')' => Some(b'('),
                b']' => Some(b'['),
                b'}' => Some(b'{'),
                _ => None,
            };
            if let Some(opening) = opening {
                if stack.pop() != Some(opening) {
                    break;
                }
            } else if b"([{".contains(&byte) {
                stack.push(byte);
            }
            end += 1;
        }
        consumed = end;
        // 剥离句末常见标点并确保链接主体非空
        let link = text[from..end].trim_end_matches(['.', ',', ';', ':', '!', '?']);
        (link.len() > start_body - from).then_some(link)
    })
}

/// 校验译文中的所有链接字面量多重集是原文链接多重集的子集（不允许新增、改写或超出原文重复次数）。
pub(super) fn permits(original: &str, translated: &str) -> bool {
    let mut available = HashMap::<&str, usize>::new();
    for link in literals(original) {
        *available.entry(link).or_default() += 1;
    }
    literals(translated).all(|link| match available.get_mut(link) {
        Some(count) if *count > 0 => {
            *count -= 1;
            true
        }
        _ => false,
    })
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct Cases {
        cases: Vec<Case>,
    }

    #[derive(Deserialize)]
    struct Case {
        id: String,
        input: String,
        output: String,
        accept: bool,
    }

    #[test]
    fn frozen_link_vectors() {
        let vectors: Cases = serde_json::from_str(include_str!(
            "../../contracts/fixtures/b23/translation-link-vectors.json"
        ))
        .unwrap();
        assert_eq!(vectors.cases.len(), 14);
        for case in vectors.cases {
            assert_eq!(
                super::permits(&case.input, &case.output),
                case.accept,
                "{}",
                case.id
            );
        }
    }
}
