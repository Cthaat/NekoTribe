#!/usr/bin/env bash
set -euo pipefail
umask 077
export GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0
base=a14069d827c8b11bbc89db141f8d05907667b2ee
head=d08f1b52134c3a3ac952f01196e3cc1c981a5830
stage=3558207c8aef61019c27f69e08cc8aeb9797db29
record=9c329e7901d3930990ad5613d9893260e8e01e87
tree=27da4e2538cee719aed4cc1815abd15e989fd0c9
digest=547f05c11a14f0a4bdce4985f20672a84e591db469ac44b3da21a98faabb37ac
prefix=contract-releases/$digest
work=$(mktemp -d)
printf 'evidence=%s\n' "$work"
cd "$work"
git init -q repo
cd repo
git remote add origin https://github.com/Cthaat/NekoTribe.git
verify_refs() {
  local ref sha actual
  while read -r ref sha; do
    actual=$(git ls-remote --exit-code origin "$ref")
    test "$actual" = "$sha"$'\t'"$ref" || { echo "ref drift: $ref" >&2; return 1; }
  done <<PINS
refs/heads/master $base
refs/heads/codex/go b76b612ba839f761ca3b4b945ffce1925fb82ed5
refs/heads/Rust e7d37fc850615f9edf01f59f667e4f88318d3f6d
refs/heads/Flutter 91648270955e94d9072c9240dfbe8f71693573ca
refs/pull/144/head $head
refs/pull/144/merge $stage
PINS
}
verify_refs
pins=(23846fd8dd741a5e76f4d1a30d6bfb82022ba1db b76b612ba839f761ca3b4b945ffce1925fb82ed5 e7d37fc850615f9edf01f59f667e4f88318d3f6d 91648270955e94d9072c9240dfbe8f71693573ca 9adf2cba12f92847eabfd83844dcda587a0e210a d8935793be6f9612a7ec313287b12957e9b1de33 a2012032388367b1cb520482e21022bc414051f3 4b3755452ddaa25ede91ceaa80676616cf322e0b)
git fetch -q --no-tags origin "$base" "$head" "$stage" "$record" "${pins[@]}"
test "$(git show -s --format=%P "$stage")" = "$base $head"
test "$(git rev-parse "$stage^{tree}")" = "$tree"
test "$(git rev-parse "$head^{tree}")" = "$tree"
test "$(git rev-parse "$stage:$prefix")" = f8cf21b098c288ed65aa5fb6e6bb6c35df0e4659
git diff --quiet "$base" "$stage" -- . ":(exclude)$prefix/**"
test "$(git rev-parse "$record:scripts/verify-contract-snapshot.py")" = 6f8fda0e8feceab26b8236acc95a7ddd573aaba5
test "$(git rev-parse "$record:scripts/fixtures/b11-offline-snapshots.json")" = e281b32814a18140f9923aa9f6349bde64ff450b
git show "$record:scripts/verify-contract-snapshot.py" > ../verify.py
git show "$record:scripts/fixtures/b11-offline-snapshots.json" > ../record.json
verify() { python3 ../verify.py --repo "$PWD" --record-commit "$record" "$@"; }
verify > ../default.json
verify --version 230 --stage "nuxt=$stage" > ../candidate.json
git show "$stage:doc/v2.openapi.json" > ../active.json
git show "$stage:$prefix/doc/v2.openapi.json" > ../explicit.json
python3 - "$stage" "$record" <<'PY'
import hashlib,json,sys
from pathlib import Path
def read(name): return (Path("..")/(name+".json")).read_bytes()
def check(ok, why):
    if not ok: raise SystemExit(why)
sets=[]
record=json.loads(read("record"))
for version,result,doc in (("225","default","active"),("230","candidate","explicit")):
    raw=read(doc)
    ops={(m,p) for p,item in json.loads(raw)["paths"].items() for m in item if m in {"get","post","put","delete","patch","options","head","trace"}}
    sets.append(ops)
    expected=record["versions"][version]
    out=json.loads(read(result))
    check(out["record"]==sys.argv[2] and out["version"]==version,"receipt version")
    check(hashlib.sha256(raw).hexdigest()==expected["openapiSha256"]==out["openapiSha256"],"OpenAPI digest")
    check(len(ops)==int(version)==out["contracts"]["operations"]==out["parity"]["operations"],"operation count")
    for stack,pin in expected["stacks"].items():
        got=out["stacks"][stack]
        stage=sys.argv[1] if version=="230" and stack=="nuxt" else None
        check(got["stage"]==stage and all(got[k]==pin[k] for k in ("source","shared","manifestSha256")),"receipt "+stack)
    if version=="230": check(out["stacks"]["nuxt"]["files"]==413,"stage count")
added=sets[1]-sets[0]
history="/api/v2/users/me/search-history"
expected_ops={("get", "/api/v2/search"+suffix) for suffix in ("","/suggestions","/trending")}
expected_ops.update({("get",history),("delete",history)})
check(sets[0]<=sets[1] and added==expected_ops,"operation delta")
print("Default 225, explicit 230. Added operations:", sorted(added))
PY
# Negative cases change only a scratch index in this disposable object store.
export GIT_INDEX_FILE="$work/case.index" GIT_AUTHOR_NAME=fixture GIT_COMMITTER_NAME=fixture
export GIT_AUTHOR_EMAIL=fixture@localhost GIT_COMMITTER_EMAIL=fixture@localhost
path=doc/v2.openapi.json
blob=$(git rev-parse "$stage:$prefix/$path")
for case in missing extra mode bytes; do
  git read-tree "$stage"
  case "$case" in
    missing) git update-index --force-remove "$prefix/$path"; msg="nuxt staged: missing path: $path" ;;
    extra) git update-index --add --cacheinfo "100644,$blob,$prefix/doc/extra.json"; msg='nuxt staged: extra path: doc/extra.json' ;;
    mode) git update-index --cacheinfo "100755,$blob,$prefix/$path"; msg="nuxt: staged mode: $path" ;;
    bytes) git update-index --cacheinfo "100644,$(git rev-parse "$base:$path"),$prefix/$path"; msg="nuxt: staged blob: $path" ;;
  esac
  bad=$(git commit-tree "$(git write-tree)" -p "$stage" -m "$case")
  rc=0
  verify --version 230 --stage "nuxt=$bad" >"../$case.out" 2>"../$case.err" || rc=$?
  test "$rc" = 1 && test ! -s "../$case.out" || exit 1
  grep -Fx "contract snapshot: $msg" "../$case.err"
done
verify_refs
echo "PASS 2 positive / 4 negative; evidence=$work"
