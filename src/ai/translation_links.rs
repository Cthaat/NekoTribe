use std::{collections::HashMap, sync::OnceLock};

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
        let link = text[from..end].trim_end_matches(['.', ',', ';', ':', '!', '?']);
        (link.len() > start_body - from).then_some(link)
    })
}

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
