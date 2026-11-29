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
export GIT_AUTHOR_DATE='2000-01-01T00:00:00Z'
export GIT_COMMITTER_DATE="$GIT_AUTHOR_DATE"
g() { git --git-dir="$db" "$@"; }
g show "$record:scripts/verify-contract-snapshot.py" >"$work/verify.py"
g show "$record:scripts/fixtures/b11-offline-snapshots.json" >"$work/record.json"
check() { python3 "$work/verify.py" --repo "$db" --record-commit "$record" "$@"; }

# Construct the packs using independent Git plumbing, without importing the verifier.
authority=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["versions"]["230"]["stacks"]["nuxt"]["source"])' "$work/record.json")
openapi=547f05c11a14f0a4bdce4985f20672a84e591db469ac44b3da21a98faabb37ac
file=contracts/v2.openapi.json
suite=${3:-full}
case "$suite" in full|--incremental) ;; *) echo 'expected full or --incremental' >&2; exit 2 ;; esac
stage() {
  local stack=$1 change=$2 src index_tree prefix root oid mode path
  local -a shared
  src=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["versions"]["230"]["stacks"][sys.argv[2]]["source"])' "$work/record.json" "$stack")
  export GIT_INDEX_FILE="$db/fixture.index"
  g read-tree --empty
  if [[ "$stack" == nuxt ]]; then
    g ls-tree -rz "$src" -- specifications doc/v2.openapi.json doc/runtime-addresses.md doc/contracts.manifest.json |
      g update-index -z --index-info
  else
    path=contracts/manifest.json
    if [[ "$stack" == flutter ]]; then path=contracts/source.json; fi
    g show "$authority:specifications/parity.json" | python3 -c '
import json, sys
stack = sys.argv[1]
for row in json.load(sys.stdin)["sharedFiles"]:
    if stack in row["copies"]:
        print(row["copies"][stack])
' "$stack" >"$work/shared-paths" || return 1
    mapfile -t shared <"$work/shared-paths"
    g ls-tree -rz "$src" -- "${shared[@]}" "$file" contracts/runtime-addresses.md "$path" |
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

receipt() {
  local label=$1 version=$2
  shift 2
  python3 - "$work/$label.json" "$version" "$label" "$record" "$work/record.json" "$@" <<'PY'
import json, sys
r = json.load(open(sys.argv[1]))
v = int(sys.argv[2])
snapshot = json.load(open(sys.argv[5]))["versions"][str(v)]
args = sys.argv[6:]
stages = dict(value.split("=", 1) for flag, value in zip(args[::2], args[1::2]) if flag == "--stage")
def expect(ok, label):
    if not ok:
        raise SystemExit("unexpected receipt: " + label)
expect(r["record"] == sys.argv[4] and r["verifier"] == snapshot["verifier"], "anchors")
expect(r["version"] == str(v) and r["contracts"]["operations"] == r["parity"]["operations"] == v, "version")
expect(r["openapiSha256"] == r["contracts"]["sha256"] == snapshot["openapiSha256"], "OpenAPI")
expect(r["parity"]["sharedFiles"] == (401 if v == 225 else 404), "shared mappings")
expect(set(r["stacks"]) == set(snapshot["stacks"]), "stack set")
for stack, pin in snapshot["stacks"].items():
    row = r["stacks"][stack]
    expect(row["stage"] == stages.get(stack), stack + " stage identity")
    expect(all(row[k] == pin[k] for k in ("shared", "source", "manifestSha256")), stack + " source")
print(json.dumps({"case": sys.argv[3], "exit": 0, "receipt": r}, sort_keys=True))
PY
}

positive() {
  local label=$1 version=$2
  shift 2
  check "$@" >"$work/$label.json"
  receipt "$label" "$version" "$@"
}

negative() {
  local label=$1 message=$2 ref=$3 stack=${4:-rust} rc=0
  check --version 230 --stage "$stack=$ref" >"$work/out" 2>"$work/err" || rc=$?
  if [[ "$rc" != 1 ]] || [[ -s "$work/out" ]] || ! grep -Fxq "contract snapshot: $message" "$work/err"; then
    cat "$work/err" >&2
    printf 'unexpected result for %s (exit %s)\n' "$label" "$rc" >&2
    return 1
  fi
  printf '{"case":"%s","exit":1,"stage":"%s","error":"%s"}\n' "$label" "$ref" "$message"
}

positive default 225
positive explicit 230 --version 230
declare -A original
args=()
for stack in nuxt go rust flutter; do
  original[$stack]=$(stage "$stack" clean)
  args+=(--stage "$stack=${original[$stack]}")
done
positive staged 230 --version 230 "${args[@]}"

# Transfer only named immutable inputs. No parent traversal, alternates, objects
# generated by stage(), shared index, or network access in the replay database.
db="$work/rebuild.git"
git init -q --bare "$db"
unset GIT_ALTERNATE_OBJECT_DIRECTORIES
pins=$(python3 -c 'import json,sys; v=json.load(open(sys.argv[1]))["versions"]; print("\n".join(sorted({p["source"] for s in v.values() for p in s["stacks"].values()} | {s["verifier"] for s in v.values()})))' "$work/record.json")
{
  for pin in "$record" $pins; do
    echo "$pin"
    git --git-dir="$repo" rev-parse "$pin^{tree}"
    git --git-dir="$repo" ls-tree -rt "$pin" --format='%(objectname)'
  done
} | LC_ALL=C sort -u | git --git-dir="$repo" pack-objects --stdout | g index-pack --stdin >/dev/null
args=()
for stack in nuxt go rust flutter; do
  if g cat-file -e "${original[$stack]}^{commit}" 2>/dev/null; then exit 1; fi
done
for stack in nuxt go rust flutter; do
  rebuilt=$(stage "$stack" clean)
  test "$rebuilt" = "${original[$stack]}"
  args+=(--stage "$stack=$rebuilt")
done
export PYTHONOPTIMIZE=1
positive replay 230 --version 230 "${args[@]}"
cmp "$work/staged.json" "$work/replay.json"
# Go and Rust have identical pack bytes here, but distinct supplied commits.
if receipt replay 230 --version 230 --stage "nuxt=${original[nuxt]}" --stage "go=${original[rust]}" \
     --stage "rust=${original[go]}" --stage "flutter=${original[flutter]}" >"$work/out" 2>"$work/err"; then exit 1; fi
grep -Fxq 'unexpected receipt: go stage identity' "$work/err"
echo '{"case":"swapped-receipt","rejected":true,"optimized":true}'
if [[ "$suite" == full ]]; then
  negative missing "rust staged: missing path: $file" "$(stage rust missing)"
  negative extra "rust staged: extra path: contracts/extra.json" "$(stage rust extra)"
  negative mode "rust: staged mode: $file" "$(stage rust mode)"
  negative link "rust: staged mode: $file" "$(stage rust link)"
  negative bytes "rust: staged blob: $file" "$(stage rust bytes)"
  negative mutable 'expected full commit: HEAD' HEAD
fi
negative wrong-nuxt 'nuxt staged: missing path: doc/contracts.manifest.json' "${original[go]}" nuxt
negative wrong-go 'go staged: missing path: contracts/manifest.json' "${original[nuxt]}" go
negative wrong-rust 'rust staged: missing path: contracts/manifest.json' "${original[nuxt]}" rust
negative wrong-flutter 'flutter staged: missing path: contracts/source.json' "${original[go]}" flutter

# Faults introduced after source export exercise the on-disk check independently
# of the raw stage checks. No checker hooks or fixture switches in production.
python3 - "$work/verify.py" "$db" "$record" <<'PY'
import importlib.util
import json
from pathlib import Path
import sys
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("frozen_validator", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = mod
spec.loader.exec_module(mod)
repo, record = Path(sys.argv[2]), sys.argv[3]
original_export = mod.export_source
cases = [
    ("template-extra", "go", "contracts/old-copy.json", "go materialized: extra path: contracts/old-copy.json"),
    ("retained-mode", "go", "contracts/public_terms.go", "go materialized: file type/mode: contracts/public_terms.go"),
    ("gate-entry", "nuxt", "scripts/contracts.mjs", "exported verifier: bytes: scripts/contracts.mjs"),
    ("gate-import", "nuxt", "scripts/lib/ai-public-terms-catalog.mjs",
     "exported verifier: bytes: scripts/lib/ai-public-terms-catalog.mjs"),
]
for case, affected, path, expected in cases:
    def changed(repo, source, target, stack):
        original_export(repo, source, target, stack)
        if stack == affected:
            if case == "retained-mode":
                (target / path).chmod(0o755)
            else:
                (target / path).write_bytes(b"offline regression fixture\n")
    with patch.object(mod, "export_source", changed):
        try:
            mod.validate(repo, record, "230", {})
        except ValueError as error:
            if str(error) != expected:
                raise
        else:
            raise SystemExit("fault unexpectedly accepted: " + case)
    print(json.dumps({"case": case, "rejected": True, "error": expected}, sort_keys=True))
PY
