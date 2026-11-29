#!/usr/bin/env bash
set -euo pipefail

root=$(mktemp -d)
logs="$root/logs"
mkdir -p "$logs"
printf 'Checkout: %s/flutter\nLogs: %s\n' "$root" "$logs"
repo=https://github.com/Cthaat/NekoTribe.git
sha=530ab1bb61e90312ae2f6c29116699d15899b6ce
git init -q "$root/flutter"
cd "$root/flutter"
git fetch -q --depth=1 "$repo" "$sha"
git checkout -q --detach FETCH_HEAD
test "$(git rev-parse HEAD)" = "$sha"
git rev-parse HEAD | tee "$logs/head.txt"
flutter --version | tee "$logs/flutter-version.txt"
grep -Eq '^Flutter 3\.41\.9([[:space:]]|$)' "$logs/flutter-version.txt" || {
  echo 'Required Flutter SDK: 3.41.9' >&2
  exit 1
}

run_check() {
  local name=$1 code=0
  shift
  "$@" >"$logs/$name.log" 2>&1 || code=$?
  printf '%s\t%s\n' "$name" "$code" | tee -a "$logs/results.tsv"
  return "$code"
}

run_check dependencies flutter pub get --enforce-lockfile
tests=(
  test/features/global_search_results_test.dart
  test/features/search_screen_test.dart
  test/shared/routing/app_router_contract_test.dart
)
status=0
run_check analyze flutter analyze --no-fatal-infos || status=1
run_check default-tests flutter test "${tests[@]}" || status=1
run_check enabled-tests flutter test --dart-define=NEKOTRIBE_GLOBAL_SEARCH=true "${tests[@]}" || status=1
run_check enabled-web flutter build web --no-pub --no-web-resources-cdn --pwa-strategy=none --dart-define=NEKOTRIBE_GLOBAL_SEARCH=true || status=1
printf 'Logs: %s\n' "$logs"
exit "$status"
