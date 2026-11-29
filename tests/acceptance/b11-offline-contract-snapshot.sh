#!/usr/bin/env bash
# Offline independent-server cases. No branch checkout, remote call or ref update.
set -euo pipefail
umask 077
repo=$(git -C "$1" rev-parse --absolute-git-dir)
record=$2
[[ "$record" =~ ^[0-9a-f]{40}$ ]]
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
db="$work/objects.git"
git init -q --bare "$db"
export GIT_ALTERNATE_OBJECT_DIRECTORIES
GIT_ALTERNATE_OBJECT_DIRECTORIES=$(git --git-dir="$repo" rev-parse --path-format=absolute --git-path objects)
export GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0
export GIT_AUTHOR_NAME=fixture GIT_AUTHOR_EMAIL=fixture@example.invalid
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
export GIT_AUTHOR_DATE='2000-01-01T00:00:00Z' GIT_COMMITTER_DATE="$GIT_AUTHOR_DATE"
g() { git --git-dir="$db" "$@"; }
g show "$record:scripts/verify-contract-snapshot.py" >"$work/verify.py"
g show "$record:scripts/fixtures/b11-offline-snapshots.json" >"$work/record.json"
check() { python3 "$work/verify.py" --repo "$db" --record-commit "$record" "$@"; }

# Construct the packs using independent Git plumbing, without importing the verifier.
openapi=547f05c11a14f0a4bdce4985f20672a84e591db469ac44b3da21a98faabb37ac
file=contracts/v2.openapi.json
stage() {
  local stack=$1 change=$2 src index_tree prefix root oid mode path
  src=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["versions"]["230"]["stacks"][sys.argv[2]]["source"])' "$work/record.json" "$stack")
  export GIT_INDEX_FILE="$work/index"
  g read-tree --empty
  if [[ "$stack" == nuxt ]]; then
    g ls-tree -rz "$src" -- specifications doc/v2.openapi.json doc/runtime-addresses.md doc/contracts.manifest.json |
      g update-index -z --index-info
  else
    path=contracts/manifest.json
    if [[ "$stack" == flutter ]]; then path=contracts/source.json; fi
    g ls-tree -rz "$src" -- contracts/requirements contracts/scenarios "$file" contracts/runtime-addresses.md "$path" |
      g update-index -z --index-info
  fi
  case "$change" in
    clean) ;;
    missing) printf '0 %040d\t%s\n' 0 "$file" | g update-index --index-info ;;
    extra) g update-index --add --cacheinfo "100644,$(g rev-parse "$src:$file"),contracts/extra.json" ;;
    mode|link)
      mode=100755
      if [[ "$change" == link ]]; then mode=120000; fi
      g update-index --cacheinfo "$mode,$(g rev-parse "$src:$file"),$file" ;;
    bytes)
      oid=$(printf 'altered fixture\n' | g hash-object -w --stdin)
      g update-index --cacheinfo "100644,$oid,$file" ;;
    *) return 2 ;;
  esac
  index_tree=$(g write-tree)
  prefix=$(printf '040000 tree %s\t%s\n' "$index_tree" "$openapi" | g mktree)
  root=$(printf '040000 tree %s\tcontract-releases\n' "$prefix" | g mktree)
  g -c commit.gpgSign=false commit-tree "$root" -m "offline fixture $stack $change"
}

positive() {
  local label=$1 version=$2
  shift 2
  check "$@" >"$work/$label.json"
  python3 - "$work/$label.json" "$version" "$label" <<'PY'
import json, sys
r = json.load(open(sys.argv[1]))
v = int(sys.argv[2])
assert r["version"] == str(v) and r["contracts"]["operations"] == r["parity"]["operations"] == v
assert r["parity"]["sharedFiles"] == (401 if v == 225 else 404)
expected = [401, 401, 401, 282] if v == 225 else [404, 404, 404, 285]
assert [r["stacks"][s]["shared"] for s in ("nuxt", "go", "rust", "flutter")] == expected
print(json.dumps({"case": sys.argv[3], "exit": 0, "receipt": r}, sort_keys=True))
PY
}

negative() {
  local label=$1 message=$2 ref=$3 rc=0
  check --version 230 --stage "rust=$ref" >"$work/out" 2>"$work/err" || rc=$?
  if [[ "$rc" != 1 ]] || [[ -s "$work/out" ]] || ! grep -Fxq "contract snapshot: $message" "$work/err"; then
    cat "$work/err" >&2
    printf 'unexpected result for %s (exit %s)\n' "$label" "$rc" >&2
    return 1
  fi
  printf '{"case":"%s","exit":1,"stage":"%s","error":"%s"}\n' "$label" "$ref" "$message"
}

positive default 225
positive explicit 230 --version 230
args=()
for stack in nuxt go rust flutter; do args+=(--stage "$stack=$(stage "$stack" clean)"); done
positive staged 230 --version 230 "${args[@]}"
positive replay 230 --version 230 "${args[@]}"
cmp "$work/staged.json" "$work/replay.json"
negative missing "rust staged: missing path: $file" "$(stage rust missing)"
negative extra "rust staged: extra path: contracts/extra.json" "$(stage rust extra)"
negative mode "rust: staged mode: $file" "$(stage rust mode)"
negative link "rust: staged mode: $file" "$(stage rust link)"
negative bytes "rust: staged blob: $file" "$(stage rust bytes)"
negative mutable 'expected full commit: HEAD' HEAD
