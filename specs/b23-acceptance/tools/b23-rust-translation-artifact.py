#!/usr/bin/env python3
"""Export the fixed Rust candidate's real translation key and link behavior offline."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import zipfile

AUTHORITY = "ba6a9d744185644160f4591028cd5d1cf609d497"
OBSERVATION = r'''
pub fn export_public_vectors(directory: &std::path::Path, head: &str, tree: &str) -> serde_json::Value {
    use serde_json::{json, Value};
    let read = |name| -> Value {
        serde_json::from_slice(&std::fs::read(directory.join(name)).expect("public fixtures"))
            .expect("fixture JSON")
    };
    let vectors = read("translation-cache-v1.json");
    let fixture_secret = vectors["fixture_key_hex"].as_str().expect("public fixture key");
    let key_for = |values: &[Value], generation: &str| {
        let field = |i: usize| values[i].as_str().expect("fixture string");
        // The exporter is single-threaded and sets only published synthetic values.
        std::env::set_var("NEKOTRIBE_B23_TRANSLATE_CACHE_KEY_HEX", fixture_secret);
        std::env::set_var("NEKOTRIBE_B23_TRANSLATE_CACHE_KEY_GENERATION", generation);
        std::env::set_var("NEKOTRIBE_B23_TRANSLATE_CACHE_DEPLOYMENT", field(2));
        let client = redis::Client::open("redis://127.0.0.1:1/").expect("local URL syntax");
        let cache = Cache::from_env(client)?;
        Some(cache.key(
            field(3).parse().expect("fixture account"),
            field(4), field(5), field(6),
            field(8).parse().expect("fixture revision"),
            field(9),
        ))
    };
    let cases = vectors["vectors"].as_array().expect("golden fixtures");
    let golden: Vec<_> = cases.iter().map(|case| {
        let values = case["values"].as_array().expect("fields");
        let generation = values[1].as_str().expect("generation");
        let key = key_for(values, generation).expect("canonical fixture config");
        let frame_hex = PUBLIC_B23_FRAME.with(|buffer| hex::encode(buffer.borrow().as_slice()));
        json!({"id":case["id"],"frameHex":frame_hex,"key":key})
    }).collect();
    let fixture = read("translation-link-vectors.json");
    let links: Vec<_> = fixture["cases"].as_array().expect("link fixtures").iter().map(|case| {
        let input = case["input"].as_str().expect("input");
        let output = case["output"].as_str().expect("output");
        json!({"id":case["id"],"accept":translation_links::permits(input, output)})
    }).collect();
    let first = cases[0]["values"].as_array().expect("fields");
    assert!(key_for(first, "3").is_some(), "canonical generation");
    json!({"stack":"rust","head":head,"tree":tree,"golden":golden,"links":links,
           "acceptsGeneration03":key_for(first, "03").is_some()})
}

thread_local! {
    static PUBLIC_B23_FRAME: std::cell::RefCell<Vec<u8>> = const {
        std::cell::RefCell::new(Vec::new())
    };
}

fn public_b23_observe(bytes: &[u8]) {
    PUBLIC_B23_FRAME.with(|buffer| buffer.borrow_mut().extend_from_slice(bytes));
}
'''
MAIN = r'''
fn main() {
    let args: Vec<String> = std::env::args().collect();
    let artifact = nekotribe_backend::ai::export_public_vectors(
        std::path::Path::new(&args[1]), &args[2], &args[3],
    );
    println!("{}", artifact);
}
'''


def git(path: Path, *args: str) -> str:
    return subprocess.check_output(["git", "-C", str(path), *args], text=True).strip()


def once(source: str, old: str, new: str) -> str:
    if source.count(old) != 1:
        raise RuntimeError("Candidate translation HMAC implementation changed")
    return source.replace(old, new)


def main() -> None:
    candidate_arg, authority_arg, head, tree = sys.argv[1:]
    candidate, authority = Path(candidate_arg).resolve(), Path(authority_arg).resolve()
    if not all(re.fullmatch(r"[0-9a-f]{40}", item) for item in (head, tree)):
        raise ValueError("Expected complete lowercase Git identities")
    if (git(candidate, "rev-parse", "HEAD"), git(candidate, "rev-parse", "HEAD^{tree}")) != (head, tree):
        raise RuntimeError("Unexpected candidate identity")
    if git(authority, "rev-parse", "HEAD") != AUTHORITY:
        raise RuntimeError("Unexpected public fixture authority")

    with tempfile.TemporaryDirectory(prefix="b23-rust-translation-") as folder:
        root = Path(folder)
        archive = root / "tree.zip"
        subprocess.run(
            ["git", "-C", str(candidate), "archive", "--format=zip", "-o", str(archive), head],
            check=True,
        )
        work = root / "candidate"
        with zipfile.ZipFile(archive) as packed:
            packed.extractall(work)

        path = work / "src/ai/translation_cache.rs"
        cache = path.read_text(encoding="utf-8")
        cache = once(cache, "    for field in fields {",
                     "    PUBLIC_B23_FRAME.with(|buffer| buffer.borrow_mut().clear());\n    for field in fields {")
        for arg in ("&length.to_be_bytes()", "field.as_bytes()"):
            update = f"        mac.update({arg});"
            cache = once(cache, update, f"        public_b23_observe({arg});\n{update}")
        path.write_text(cache + OBSERVATION, encoding="utf-8")
        module = work / "src/ai/mod.rs"
        with module.open("a", encoding="utf-8") as file:
            file.write("\n#[doc(hidden)]\npub use translation_cache::export_public_vectors;\n")
        examples = work / "examples"
        examples.mkdir(exist_ok=True)
        (examples / "b23_translation_artifact.rs").write_text(MAIN, encoding="utf-8")

        fixture_path = root / "public"
        fixture_path.mkdir()
        for fixture in ("translation-cache-v1.json", "translation-link-vectors.json"):
            spec_path = f"specifications/drafts/b23/{fixture}"
            raw = subprocess.check_output(["git", "-C", str(authority), "show", f"{AUTHORITY}:{spec_path}"])
            json.loads(raw)
            (fixture_path / fixture).write_bytes(raw)

        env = os.environ.copy()
        env["CARGO_NET_OFFLINE"] = "true"
        output = subprocess.check_output(
            ["cargo", "run", "--quiet", "--locked", "--offline",
             "--example", "b23_translation_artifact", "--", str(fixture_path), head, tree],
            cwd=work, env=env, text=True, encoding="utf-8",
        )
        artifact = json.loads(output)
        if (artifact["stack"], artifact["head"], artifact["tree"]) != ("rust", head, tree):
            raise RuntimeError("Rust artifact identity differs")
        print(json.dumps(artifact, ensure_ascii=True, separators=(",", ":")))


if __name__ == "__main__":
    main()
