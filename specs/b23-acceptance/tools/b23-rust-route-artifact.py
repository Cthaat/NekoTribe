#!/usr/bin/env python3
"""Observe B2.3 methods in the production native router from a fixed Git tree."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import zipfile

FEATURES = (
    "NEKOTRIBE_B23_TRANSLATE",
    "NEKOTRIBE_B23_POST_SUMMARY",
    "NEKOTRIBE_B23_CHANNEL_DIGEST",
    "NEKOTRIBE_B23_KNOWLEDGE_DOCS",
)
CASES = {
    "/api/v2/ai/translate": {"POST": "src/ai/translation.rs"},
    "/api/v2/ai/posts/{id}/summarize": {"POST": "src/ai/post_summary.rs"},
    "/api/v2/ai/chat/channels/{id}/digest": {"POST": "src/ai/channel_digest.rs"},
    "/api/v2/groups/{id}/knowledge-docs": {
        "GET": "src/ai/group_docs.rs", "POST": "src/ai/group_docs_write.rs",
    },
    "/api/v2/groups/{id}/knowledge-docs/{doc_id}": {
        "GET": "src/ai/group_docs.rs", "PATCH": "src/ai/group_docs_write.rs",
        "DELETE": "src/ai/group_docs_write.rs",
    },
}
MAIN = r'''
use std::{collections::BTreeMap, sync::Arc};
use axum::{body::Body, http::{header::ALLOW, Method, Request}, Router};
use nekotribe_backend::auth::{
    sessions::{build_native_router, CorsPolicy, SessionRepository, StoreFuture},
    TokenClaims, TokenCodec,
};
use serde_json::{json, Value};
use tower::ServiceExt;

struct UnusedStore;

impl SessionRepository for UnusedStore {
    fn touch<'a>(&'a self, _: &'a TokenClaims) -> StoreFuture<'a, u64> {
        panic!("registration probe must not dispatch business logic");
    }
    fn revoke<'a>(&'a self, _: u64, _: &'a str) -> StoreFuture<'a, u64> {
        panic!("registration probe must not dispatch business logic");
    }
    fn revoke_others<'a>(&'a self, _: u64, _: &'a str) -> StoreFuture<'a, u64> {
        panic!("registration probe must not dispatch business logic");
    }
}

async fn methods(router: &Router, uri: &str) -> (u16, Vec<String>) {
    let response = router.clone().oneshot(Request::builder()
        .method(Method::TRACE).uri(uri).body(Body::empty()).unwrap()).await.unwrap();
    let methods = response.headers().get(ALLOW).map(|value| {
        let mut verbs: Vec<_> = value.to_str().unwrap().split(',').map(str::trim)
            .filter(|verb| *verb != "HEAD").map(str::to_owned).collect();
        verbs.sort();
        verbs
    }).unwrap_or_default();
    (response.status().as_u16(), methods)
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let mode = std::env::args().nth(1).expect("off or on");
    let router = build_native_router(
        TokenCodec::new(&[1; 32], &[2; 32]).expect("synthetic signing keys"),
        Arc::new(UnusedStore),
        CorsPolicy { origins: Vec::new(), localhost: false },
        Arc::new(|| 1_700_000_000),
    );
    // The public helper above invokes the same native registration function as production.
    // The known old route proves native registration ran even in the off case.
    let (status, methods_on_old) = methods(
        &router, "/api/v2/ai/conversations/09d18de4-bb47-4a5e-88c1-49bbf4f05c3a/messages",
    ).await;
    assert_eq!((status, methods_on_old), (405, vec!["GET".to_owned(), "POST".to_owned()]));
    let expected: BTreeMap<String, BTreeMap<String, String>> =
        serde_json::from_str(include_str!("b23_route_cases.json")).unwrap();
    let mut routes: Vec<Value> = Vec::new();
    for (path, handlers) in expected {
        let sample = path.replace("{id}", "42").replace("{doc_id}", "7");
        let (status, observed) = methods(&router, &sample).await;
        if mode == "off" {
            assert_eq!((status, observed), (404, Vec::<String>::new()), "{path}");
            continue;
        }
        let verbs: Vec<_> = handlers.keys().cloned().collect();
        assert_eq!((status, observed), (405, verbs), "{path}");
        for (method, handler) in handlers {
            routes.push(json!({"method":method,"path":path,"handler":handler}));
        }
    }
    println!("{}", json!(routes));
}
'''


def git(root, *args):
    return subprocess.check_output(["git", "-C", str(root), *args], text=True).strip()


def main():
    candidate_arg, head, tree, mode = sys.argv[1:]
    candidate = Path(candidate_arg).resolve()
    if mode not in {"off", "on"} or not all(re.fullmatch(r"[0-9a-f]{40}", x) for x in (head, tree)):
        raise ValueError("Expected candidate_worktree head tree off|on")
    if (git(candidate, "rev-parse", "HEAD"), git(candidate, "rev-parse", "HEAD^{tree}")) != (head, tree):
        raise RuntimeError("Unexpected candidate identity")

    with tempfile.TemporaryDirectory(prefix="b23-rust-routes-") as directory:
        root = Path(directory)
        archive, work = root / "source.zip", root / "candidate"
        subprocess.run(["git", "-C", str(candidate), "archive", "--format=zip",
                        "-o", str(archive), head], check=True)
        with zipfile.ZipFile(archive) as zipped:
            zipped.extractall(work)
        examples = work / "examples"
        examples.mkdir(exist_ok=True)
        (examples / "b23_route_artifact.rs").write_text(MAIN, encoding="utf-8")
        (examples / "b23_route_cases.json").write_text(json.dumps(CASES), encoding="utf-8")
        env = {key: value for key, value in os.environ.items()
               if not key.startswith(("NEKOTRIBE_B23_", "V2_RATE_LIMIT_", "AI_"))}
        env["CARGO_NET_OFFLINE"] = "true"
        if mode == "on":
            env.update(dict.fromkeys(FEATURES, "1"))
        data = subprocess.check_output(
            ["cargo", "run", "--quiet", "--locked", "--offline",
             "--example", "b23_route_artifact", "--", mode],
            cwd=work, env=env, text=True, encoding="utf-8",
        )
        routes = json.loads(data)
    pairs = {(entry["path"], entry["method"]) for entry in routes}
    expected = {(path, method) for path, methods in CASES.items() for method in methods}
    if pairs != (expected if mode == "on" else set()) or len(routes) != len(pairs):
        raise RuntimeError("Observed B2.3 registration differs")
    for entry in routes:
        handler = CASES[entry["path"]][entry["method"]]
        if entry["handler"] != handler:
            raise RuntimeError("Unexpected candidate handler path")
        entry["blob"] = git(candidate, "rev-parse", f"{head}:{handler}")
        if git(candidate, "cat-file", "-t", entry["blob"]) != "blob":
            raise RuntimeError("Registered handler is missing from the candidate tree")
    print(json.dumps({"head": head, "tree": tree, "mode": mode, "routes": routes},
                     separators=(",", ":")))


if __name__ == "__main__":
    main()
