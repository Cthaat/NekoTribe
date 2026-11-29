#!/usr/bin/env bash
# Run in a fresh directory on Ubuntu, Node 22, Git >= 2.38. Read-only on GitHub.
set -euo pipefail
mode=${1:-preflight}
case "$mode" in preflight|published) ;; *) exit 2 ;; esac
tmp=$(mktemp -d)
repo=https://github.com/Cthaat/NekoTribe.git
g="$tmp/objects.git"
git init --bare -q "$g"
git --git-dir="$g" fetch --quiet --depth=32 --filter=blob:none "$repo" \
  '+refs/heads/master:refs/heads/official-nuxt' '+refs/heads/codex/go:refs/heads/official-go' \
  '+refs/heads/Rust:refs/heads/official-rust' '+refs/heads/Flutter:refs/heads/official-flutter' \
  '+refs/pull/128/head:refs/heads/pr-nuxt' '+refs/pull/129/head:refs/heads/pr-go' \
  '+refs/pull/130/head:refs/heads/pr-rust' '+refs/pull/131/head:refs/heads/pr-flutter'
while read -r stack base head; do
  official=$(git --git-dir="$g" rev-parse "official-$stack")
  test "$(git --git-dir="$g" rev-parse "pr-$stack")" = "$head"
  tree=$(git --git-dir="$g" merge-tree --write-tree "$base" "$head")
  if [ "$mode" = preflight ]; then
    test "$official" = "$base"
  else
    test "$(git --git-dir="$g" rev-parse "$official^{tree}")" = "$tree"
  fi
  for layout in official joint; do
    ref="$official"; if [ "$layout" = joint ]; then ref="$tree"; fi
    mkdir -p "$tmp/$layout/$stack"
    git -c core.autocrlf=false --git-dir="$g" archive "$ref" | tar -x -C "$tmp/$layout/$stack"
  done
  printf '%s base=%s head=%s joint_tree=%s official=%s\n' "$stack" "$base" "$head" "$tree" "$official"
done <<'FROZEN'
nuxt 408ff9a423001f330e5ce1816e82ffc2477081ac 9adf2cba12f92847eabfd83844dcda587a0e210a
go b76b612ba839f761ca3b4b945ffce1925fb82ed5 d8935793be6f9612a7ec313287b12957e9b1de33
rust e7d37fc850615f9edf01f59f667e4f88318d3f6d a2012032388367b1cb520482e21022bc414051f3
flutter 91648270955e94d9072c9240dfbe8f71693573ca 4b3755452ddaa25ede91ceaa80676616cf322e0b
FROZEN
for layout in official joint; do
  cd "$tmp/$layout/nuxt"
  for gate in contracts parity; do
    node "scripts/$gate.mjs" check --workspace-root .. >"$tmp/$layout-$gate.json"
    printf '%s %s PASS\n' "$layout" "$gate"
  done
done
for pair in 'nuxt master 128' 'go codex/go 129' 'rust Rust 130' 'flutter Flutter 131'; do
  read -r stack branch pr <<<"$pair"
  git ls-remote --exit-code "$repo" "refs/heads/$branch" "refs/pull/$pr/head" >"$tmp/final-refs"
  for ref in "refs/heads/$branch" "refs/pull/$pr/head"; do
    local_ref="official-$stack"; if [[ "$ref" = refs/pull/* ]]; then local_ref="pr-$stack"; fi
    test "$(awk -v ref="$ref" '$2 == ref { print $1 }' "$tmp/final-refs")" = "$(git --git-dir="$g" rev-parse "$local_ref")"
  done
done
printf 'Full outputs: %s\n' "$tmp"
