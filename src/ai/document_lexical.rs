//! A05 group documents only. SQL identifiers come from the bounded token index.
use std::sync::LazyLock;

use icu_normalizer::ComposingNormalizerBorrowed;
use regex::Regex;
use serde::Deserialize;

use crate::db::{oracle::BindMap, value::DbValue};

const SPEC: &str = include_str!("../../contracts/requirements/group-document-lexical-v1.json");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rules {
    max_query_bytes: usize,
    max_tokens: usize,
    max_limit: usize,
    stop: Vec<String>,
    sql: Vec<String>,
    term_score: String,
}

static RULES: LazyLock<Rules> =
    LazyLock::new(|| serde_json::from_str(SPEC).expect("embedded lexical rules"));
static STOP: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&RULES.stop.join("|")).expect("fixed stop words"));
static WORDS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new("[a-z0-9]+|[㐀-䶿一-鿿]+").expect("fixed lexical ranges"));

fn terms(input: &str) -> Option<(String, Vec<String>)> {
    if input.len() > RULES.max_query_bytes || input.bytes().any(|b| b.is_ascii_control()) {
        return None;
    }
    let folded = ComposingNormalizerBorrowed::new_nfkc().normalize(input);
    if folded.len() > RULES.max_query_bytes {
        return None;
    }
    let phrase = folded.trim_matches(' ').to_ascii_lowercase();
    let mut tokens = Vec::new();
    let mut add = |word: String| {
        if tokens.len() < RULES.max_tokens && !tokens.contains(&word) {
            tokens.push(word);
        }
    };
    for word in WORDS.find_iter(&STOP.replace_all(&phrase, " ")) {
        let part = word.as_str();
        if part.is_ascii() {
            add(part.to_owned());
        } else {
            for pair in part.chars().collect::<Vec<_>>().windows(2) {
                add(pair.iter().collect());
            }
        }
    }
    (!tokens.is_empty()).then_some((phrase, tokens))
}

pub(super) fn statement(authorized: &str, input: &str, limit: usize) -> Option<(String, BindMap)> {
    if !(1..=RULES.max_limit).contains(&limit) {
        return None;
    }
    let (phrase, tokens) = terms(input)?;
    let mut binds = BindMap::from([
        ("full_phrase".into(), DbValue::String(phrase)),
        ("row_limit".into(), DbValue::I64(limit as i64)),
    ]);
    let mut columns = String::new();
    let mut scores = Vec::new();
    for (i, word) in tokens.into_iter().enumerate() {
        columns.push_str(&format!(", :k{i} AS k{i}"));
        scores.push(RULES.term_score.replace('@', &i.to_string()));
        binds.insert(format!("k{i}"), DbValue::String(word));
    }
    let sql = RULES.sql.join("\n")
        .replace("#authorized#", authorized)
        .replace("#terms#", &columns)
        .replace("#scores#", &scores.join("\n    "));
    Some((sql, binds))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn document_lexical_vectors() {
        #[derive(Deserialize)]
        struct Vector {
            query: String,
            tokens: Vec<String>,
        }
        #[derive(Deserialize)]
        struct Cases {
            vectors: Vec<Vector>,
        }
        let cases: Cases = serde_json::from_str(SPEC).unwrap();
        assert!(cases.vectors.len() >= 10);
        for case in cases.vectors {
            let actual = terms(&case.query).map(|(_, t)| t).unwrap_or_default();
            assert_eq!(actual, case.tokens, "{}", case.query);
        }
        assert!(statement("", &"x".repeat(257), 5).is_none());
        assert!(statement("", "什么", 5).is_none());
        assert!(statement("", "周三", 0).is_none());
        assert!(statement("", "周三", 21).is_none());
    }
}
