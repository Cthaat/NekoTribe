#!/usr/bin/env bash
set -euo pipefail
repo=https://github.com/Cthaat/NekoTribe.git
root=$(mktemp -d)
logs="$root/results"
mkdir -p "$logs"
printf 'Result directory: %s\n' "$logs"
# Use the four-directory layout expected by the contract, package and native startup tests.
while read -r dir sha; do
  git init -q "$root/$dir"
  git -C "$root/$dir" fetch -q --no-tags --depth=1 "$repo" "$sha"
  git -C "$root/$dir" checkout -q --detach FETCH_HEAD
  test "$(git -C "$root/$dir" rev-parse HEAD)" = "$sha"
  printf '%s %s\n' "$dir" "$sha" | tee -a "$logs/heads.txt"
done <<'SIBLINGS'
go 36f074f21d154e35267b4a35f21bf5d1f0dddcfc
rust 26596e774a0c577d9f4da09fa059346ca7fc5ede
flutter 4b3755452ddaa25ede91ceaa80676616cf322e0b
SIBLINGS
git init -q "$root/nuxt"
cd "$root/nuxt"
base=d1fb57ba766676d0e085846664e334ef9e2314b1
fix=326d350c5c4fc73f1c8c85dcf0b3401902f2368f
tree=c8845c27d9f2a69e015dbee22991f7a7593595af
git fetch -q --no-tags --depth=2 "$repo" "$base" "$fix"
git checkout -q --detach "$base"
test "$(git rev-parse HEAD)" = "$base"
test -z "$(git status --porcelain)"
files=(tests/ai-model-config.test.mjs tests/helpers/stale-status-fetch.mjs)
test "$(git diff --name-only "$fix^" "$fix")" = "$(printf '%s\n' "${files[@]}")"
test "$(node -v)" = v22.23.5
test "$(yarn -v)" = 1.22.22
node -p 'JSON.stringify({node:process.version,platform:process.platform,arch:process.arch,workers:require("node:os").availableParallelism(),nodeOptionsSet:Boolean(process.env.NODE_OPTIONS)})'
yarn install --frozen-lockfile >"$logs/install.log" 2>&1
test -z "$(git status --porcelain --untracked-files=no)"
git restore --source="$fix" --staged --worktree -- "${files[@]}"
git diff --cached --exit-code "$fix" -- "${files[@]}"
test "$(git diff --cached --name-only)" = "$(printf '%s\n' "${files[@]}")"
test "$(git rev-parse ":${files[0]}")" = 6146884db8823d43d741c5db7b16c270eb2ba34e
test "$(git rev-parse ":${files[1]}")" = 7a8d297171e91de0c95919651cf17465a97059bf
test "$(git write-tree)" = "$tree"
git diff --cached --check
git diff --cached --numstat
printf 'nuxt %s\npatch %s\ncombined_tree %s\n' "$base" "$fix" "$tree" | tee -a "$logs/heads.txt"
rc=0
yarn test >"$logs/suite.log" 2>&1 || rc=$?
printf 'suite exit=%s logs=%s\n' "$rc" "$logs" | tee "$logs/result.txt"
tail -n 15 "$logs/suite.log"
exit "$rc"
