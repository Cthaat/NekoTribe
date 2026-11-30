#!/usr/bin/env bash
set -eu
umask 077
root=${1:?absolute run directory required}
handoff=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
mkdir -p "$root/gates"

capture() {
    local name=$1
    shift
    local rc
    if "$@" >"$root/gates/$name.out" 2>"$root/gates/$name.err"; then rc=0; else rc=$?; fi
    printf '%s\n' "$rc" >"$root/gates/$name.rc"
}

blocked() {
    printf '%s\n' "$2" >"$root/gates/$1.blocked"
}

run_in() {
    local path=$1
    shift
    (cd -- "$path" && "$@")
}

python3 "$handoff/prepare-b22.py" "$root" >"$root/checkout.out" 2>"$root/checkout.err"
python3 "$handoff/run-b22.py" --plan >"$root/plan.json"
args=(--authority "$root/authority" --trees "$root/trees" --formal "$root/formal")
if [[ -n "${B22_SITE_FILE:-}" ]]; then args+=(--site "$B22_SITE_FILE"); fi
python3 "$handoff/run-b22.py" --preflight "${args[@]}" >"$root/preflight.json"

if [[ -f "$root/formal/nuxt/.git" && -f "$root/formal/go/.git" &&
      -f "$root/formal/rust/.git" && -f "$root/formal/flutter/.git" ]]; then
    capture formal-225 run_in "$root/formal/nuxt" node scripts/contracts.mjs check --workspace-root "$root/formal"
else
    blocked formal-225 'Incomplete formal four-tree checkout'
fi

if [[ -f "$root/trees/nuxt/.git" ]]; then
    capture nuxt-dependencies run_in "$root/trees/nuxt" yarn install --frozen-lockfile
    capture nuxt-source-parity run_in "$root/trees/nuxt" node scripts/parity.mjs check
else
    blocked nuxt-dependencies 'Nuxt checkout unavailable'
    blocked nuxt-source-parity 'Nuxt checkout unavailable'
fi
if [[ -f "$root/assembled/nuxt.ready" && -f "$root/assembled/go.ready" &&
      -f "$root/assembled/rust.ready" && -f "$root/assembled/flutter.ready" &&
      -f "$root/gates/nuxt-dependencies.rc" && "$(<"$root/gates/nuxt-dependencies.rc")" = 0 ]]; then
    ln -s -- "$root/trees/nuxt/node_modules" "$root/assembled/nuxt/node_modules"
    for stack in nuxt go rust flutter; do
        git -C "$root/assembled/$stack" diff --name-status >"$root/gates/assembled-$stack.diff"
    done
    candidate=$(git -C "$root/assembled/nuxt" rev-parse HEAD)
    capture candidate-228 run_in "$root/assembled/nuxt" env NEKO_NUXT_CHAT_THREADS_DRAFT=1 \
        NEKO_NUXT_CHAT_SEARCH_DRAFT=1 NEKO_NUXT_CALL_HISTORY_DRAFT=1 node scripts/contracts.mjs \
        check --workspace-root "$root/assembled" --b22-candidate "$candidate"
    capture candidate-disabled-negative run_in "$root/assembled/nuxt" env NEKO_NUXT_CHAT_THREADS_DRAFT=0 \
        NEKO_NUXT_CHAT_SEARCH_DRAFT=0 NEKO_NUXT_CALL_HISTORY_DRAFT=0 node scripts/contracts.mjs \
        check --workspace-root "$root/assembled" --b22-candidate "$candidate"
else
    blocked candidate-228 'Missing four-tree assembly or locked Nuxt dependencies'
    blocked candidate-disabled-negative 'Missing four-tree assembly or locked Nuxt dependencies'
fi

if [[ -f "$root/b21-catalog.json" ]]; then
    plan_args=()
    if [[ -n "${B22_COMBINED_PLAN:-}" ]]; then plan_args+=("$B22_COMBINED_PLAN"); fi
    capture combined-catalog node "$root/authority/scripts/b22-combined-ledger.mjs" \
        "$root/b21-catalog.json" "${plan_args[@]}"
else
    blocked combined-catalog 'Missing fixed B2.1 catalog bytes'
fi

if python3 "$handoff/run-b22.py" --execute "${args[@]}" --out "$root/receipts.jsonl" >"$root/summary.json"; then
    rc=0
else
    rc=$?
fi
printf 'product_rc=%s artifacts=%s\n' "$rc" "$root"
exit "$rc"
