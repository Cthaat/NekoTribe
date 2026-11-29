#!/usr/bin/env bash
set -euo pipefail

root=$(mktemp -d)
logs="$root/logs"
mkdir -p "$logs"
printf 'Checkout: %s/flutter\nLogs: %s\n' "$root" "$logs"
repo=https://github.com/Cthaat/NekoTribe.git
sha=79949a25ee359261a72acfdbffe7888f9fb0ab8d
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
name='global search is opt-in and uses the explicit discovery action'
run_check enabled-discovery-action flutter test --dart-define=NEKOTRIBE_GLOBAL_SEARCH=true \
  --plain-name "$name" test/features/search_screen_test.dart || status=1
run_check analyze flutter analyze --no-fatal-infos || status=1
run_check default-tests flutter test "${tests[@]}" || status=1
run_check enabled-tests flutter test --dart-define=NEKOTRIBE_GLOBAL_SEARCH=true "${tests[@]}" || status=1
# Only a widget test changed since the previous receipt. Set VERIFY_WEB=1
# when a fresh build artifact is also needed for the enabled configuration.
if [[ ${VERIFY_WEB:-0} == 1 ]]; then
  run_check enabled-web flutter build web --no-pub --no-web-resources-cdn --pwa-strategy=none --dart-define=NEKOTRIBE_GLOBAL_SEARCH=true || status=1
else
  printf 'enabled-web\tSKIPPED (test-only change)\n' | tee -a "$logs/results.tsv"
fi
printf 'Return head.txt, flutter-version.txt, results.tsv, and test totals (expected: targeted 1/1, default 17/17, enabled 17/17).\n'
printf 'For each failure attach its log with the first error, expected/actual, and stack.\n'
printf 'Logs: %s\n' "$logs"
exit "$status"
