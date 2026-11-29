#!/usr/bin/env bash
set -euo pipefail

root=$(mktemp -d)
logs="$root/logs"
mkdir -p "$logs"
printf 'Checkout: %s/nuxt\nLogs: %s\n' "$root" "$logs"
repo=https://github.com/Cthaat/NekoTribe.git
sha=218effd3195744b4e720973a44354511241a8d26
git init -q "$root/nuxt"
cd "$root/nuxt"
git fetch -q --depth=1 "$repo" "$sha"
git checkout -q --detach FETCH_HEAD
test "$(git rev-parse HEAD)" = "$sha"
git rev-parse HEAD | tee "$logs/head.txt"
node --version
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major === 22 && minor >= 12 ? 0 : 1)'
corepack yarn --version
test "$(corepack yarn --version)" = 1.22.22

run_check() {
  local name=$1 code=0
  shift
  "$@" >"$logs/$name.log" 2>&1 || code=$?
  printf '%s\t%s\n' "$name" "$code" | tee -a "$logs/results.tsv"
  return "$code"
}
run_check install corepack yarn install --frozen-lockfile
status=0
run_check search-tests node --test tests/global-search-client.test.mjs tests/tag-search-client.test.mjs || status=1
run_check typecheck corepack yarn typecheck --dotenv .env.example || status=1
run_check build corepack yarn build || status=1
printf 'Logs: %s\n' "$logs"
exit "$status"
