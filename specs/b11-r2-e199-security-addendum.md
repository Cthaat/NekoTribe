# 工作项 23 · B1.1 R2 增补复测

请独立服务器执行以下两组增量并分别回传。原 [R2 冻结提示词](https://github.com/Cthaat/NekoTribe/blob/c1401cae88a0693adc84ebb85f7a2cb97fe98a3a/specs/b11-candidate-server-handoff-r2.md) 的四个候选如下。已开跑的原轮保持原工作树和日志，可复用对应 SHA 的 contracts/parity、38 场景、启动安全定向、依赖和 Oracle 回执。原已报告的 7 项 Oracle BLOCKED 继续按原轮列示。若原 R2 尚未启动，原候选必验项仍按 R2 执行。

| 冻结候选 | 完整提交 |
|---|---|
| Nuxt #128 | `d1fb57ba766676d0e085846664e334ef9e2314b1` |
| Go #129 | `36f074f21d154e35267b4a35f21bf5d1f0dddcfc` |
| Rust #130 | `26596e774a0c577d9f4da09fa059346ca7fc5ede` |
| Flutter #131 | `4b3755452ddaa25ede91ceaa80676616cf322e0b` |

## A. #135 两文件组合

在 Ubuntu 新建独立、干净的 Nuxt 检出，以冻结的 #128 为基线，仅从 [#135](https://github.com/Cthaat/NekoTribe/pull/135) 的 `326d350c5c4fc73f1c8c85dcf0b3401902f2368f` 提取以下两个文件。已实际暂存并通过 `git write-tree` 核实组合树为 `c8845c27d9f2a69e015dbee22991f7a7593595af`。这份组合仅供测试。四张功能 PR 的身份仍如上表。

| 路径 | 补丁 blob | 差异 |
|---|---|---|
| tests/ai-model-config.test.mjs | `6146884db8823d43d741c5db7b16c270eb2ba34e` | +7/−2 |
| tests/helpers/stale-status-fetch.mjs | `7a8d297171e91de0c95919651cf17465a97059bf` | +6/−0 |

使用原服务器 Node v22.23.5、Yarn 1.22.22 和原默认文件并发参数。在同一 Bash 会话执行。若已有原始 R2 基线定向日志，运行前设 `R2_BEFORE_LOG` 为该日志的绝对路径；否则命令会补跑一次基线定向。组合后的三轮定向、整文件和一次全套各记录真实结果。

```bash
set -euo pipefail
repo=https://github.com/Cthaat/NekoTribe.git
root=$(mktemp -d)
logs="$root/results"
mkdir -p "$logs"
git init -q "$root/nuxt-combined"
cd "$root/nuxt-combined"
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
target=${files[0]}
pattern='active model verification can wait for all instances within one deadline'
run() {
  local name=$1 rc=0
  shift
  "$@" >"$logs/$name.log" 2>&1 || rc=$?
  printf '%s\t%s\n' "$name" "$rc" | tee -a "$logs/exit.tsv"
}
if [ -n "${R2_BEFORE_LOG:-}" ]; then
  test -s "$R2_BEFORE_LOG"
  printf 'before-focus: reuse %s at %s\n' "$R2_BEFORE_LOG" "$base"
else
  run before-focus node --experimental-transform-types --test --test-name-pattern="$pattern" "$target"
fi
test -z "$(git status --porcelain --untracked-files=no)"
git restore --source="$fix" --staged --worktree -- "${files[@]}"
git diff --cached --exit-code "$fix" -- "${files[@]}"
test "$(git diff --cached --name-only)" = "$(printf '%s\n' "${files[@]}")"
test "$(git rev-parse ":${files[0]}")" = 6146884db8823d43d741c5db7b16c270eb2ba34e
test "$(git rev-parse ":${files[1]}")" = 7a8d297171e91de0c95919651cf17465a97059bf
test "$(git write-tree)" = "$tree"
git diff --cached --check
git diff --cached --numstat
for n in 1 2 3; do
  run "after-focus-$n" node --experimental-transform-types --test --test-name-pattern="$pattern" "$target"
done
run after-file node --experimental-transform-types --test "$target"
run after-suite yarn test
cat "$logs/exit.tsv"
printf 'logs=%s combined_tree=%s\n' "$logs" "$tree"
```

预期三轮定向均通过，整文件 72/72，同一组合树全套中该断言零失败。该断言要求退出码 1、target 1、ok false、code REVISION_MISMATCH、revision 4。旧轮实得 STATUS_UNAVAILABLE。若同一组合树的全套仍复现此条，核实两个 blob 后再作一次串行对照，保留两种并发的真实结果。

```bash
run after-serial node --experimental-transform-types --test --test-concurrency=1 tests/*.test.mjs server/utils/*.test.ts
```

回传基线 SHA、补丁 SHA、两个 blob、实际组合树、Node/Yarn、平台及可用 CPU、并发参数、NODE_OPTIONS 是否设置、每轮退出码及通过／失败／跳过数。记录失败标题、耗时、断言位置及 expected/actual 的 code 和 revision，日志仅分享脱敏片段。

## B. Go/Rust 精确清单的服务器复扫

两端独立技术交叉评审均已通过。Go 为 [#134](https://github.com/Cthaat/NekoTribe/pull/134) 的 `66c46ce47a40c7001b4b32b2c4fa499b5b43ff8e`，Rust 为 [#133](https://github.com/Cthaat/NekoTribe/pull/133) 的 `0331700a3fdfd5ce0dd0fb26d00f60b1a45eebc3`。复用此前已单独发布的[两端正式复扫命令](https://github.com/Cthaat/NekoTribe/blob/15408380b531498c838c2f1999fc31265301be1d/specs/b11-candidate-server-handoff-r2.md#同轮安全清单定向复扫)。下面给出同一命令块。若服务器已按这两个固定安全 SHA 完成，引用该回执及集合摘要即可。只运行本节也可从新的临时目录开始。

```bash
set -euo pipefail
repo=https://github.com/Cthaat/NekoTribe.git
root=$(mktemp -d)
cd "$root"
mkdir -p security-r2/tool
tool="$root/security-r2/tool"
cd "$tool"
v=8.30.1
asset="gitleaks_${v}_linux_x64.tar.gz"
sums="gitleaks_${v}_checksums.txt"
url="https://github.com/gitleaks/gitleaks/releases/download/v$v"
curl -fsSL --retry 3 -O "$url/$asset"
curl -fsSL --retry 3 -O "$url/$sums"
grep -F " $asset" "$sums" | sha256sum --check
tar -xzf "$asset" gitleaks
"$tool/gitleaks" version
while read -r stack base intro candidate review expected; do
  dir="$root/security-r2/$stack"
  git init -q "$dir"
  cd "$dir"
  git fetch -q --depth=3 "$repo" "$candidate" "$review"
  test "$(git rev-parse "$candidate^")" = "$intro"
  test "$(git rev-parse "$intro^")" = "$base"
  test "$(git rev-parse "$review^")" = "$base"
  out="$root/security-r2/$stack-results"
  mkdir -p "$out"
  for head in "$intro" "$candidate" "$review"; do
    git ls-tree -rz --name-only "$head" >"$out/paths"
    git log --diff-filter=AMCR --name-only --format= -z "$base..$head" >>"$out/paths"
    python3 - "$out/paths" <<'PATHS'
import sys
from pathlib import Path
names = [p.rsplit(b'/',1)[-1].lower() for p in Path(sys.argv[1]).read_bytes().split(b'\0')]
if any((n == b'.env' or n.startswith(b'.env.')) and not n.endswith(b'.example') for n in names):
    raise SystemExit('Private environment path found; report the gate failure only.')
PATHS
    printf 'private-env gate PASS %s %s..%s\n' "$stack" "$base" "$head"
  done
  scan() {
    local label=$1 range=$2 count=$3 rc=0
    "$tool/gitleaks" git --redact=100 --no-banner --log-opts="$range" --report-format json --report-path "$out/$label.json" . >"$out/$label.log" 2>&1 || rc=$?
    printf '%s %s %s exit=%s\n' "$stack" "$label" "$range" "$rc"
    if [ "$count" -eq 0 ]; then test "$rc" -eq 0; else test "$rc" -eq 1; fi
    python3 - "$out" "$label" "$count" <<'SUMMARY'
import hashlib, json, sys
from pathlib import Path
folder, label, count = Path(sys.argv[1]), sys.argv[2], int(sys.argv[3])
records = json.loads((folder/(label+'.json')).read_bytes())
fps = sorted({x['Fingerprint'] for x in records})
assert len(records) == len(fps) == count
data = ''.join(f+'\n' for f in fps).encode()
(folder/(label+'.fps')).write_bytes(data)
print(label, 'count', count, 'set_sha256', hashlib.sha256(data).hexdigest())
SUMMARY
  }
  git checkout -q --detach "$base"
  scan old-original "$base..$intro" 76
  scan old-current "$base..$candidate" 79
  scan introduced "$intro..$candidate" 3
  git checkout -q --detach "$review"
  scan reviewed-original "$base..$intro" 0
  scan reviewed-current "$base..$candidate" 3
  scan review-itself "$base..$review" 0
  git diff --unified=0 "$base" "$review" -- .gitleaksignore | sed -n 's/^+\([0-9a-f]\{40\}:.*\)$/\1/p' | LC_ALL=C sort -u >"$out/proposed.fps"
  cmp "$out/proposed.fps" "$out/old-original.fps"
  printf '%s  %s\n' "$expected" "$out/proposed.fps" | sha256sum --check
  LC_ALL=C comm -13 "$out/old-original.fps" "$out/old-current.fps" >"$out/extra.fps"
  cmp "$out/extra.fps" "$out/introduced.fps"
  cmp "$out/introduced.fps" "$out/reviewed-current.fps"
  for n in 33 34 35; do printf '%s:contracts/scenarios/global-search.json:generic-api-key:%s\n' "$candidate" "$n"; done >"$out/expected-three.fps"
  cmp "$out/expected-three.fps" "$out/reviewed-current.fps"
done <<'SECURITY_HEADS'
go 6fcfe153dbf301b5723863d37d0744dd28da36bf cf54c11d75d30d04ebe2ca1a72292a8c671b7da6 36f074f21d154e35267b4a35f21bf5d1f0dddcfc 66c46ce47a40c7001b4b32b2c4fa499b5b43ff8e a5e8c656df9ba03a02a286907a5d3fbdab92bf54a262c0534d733d2ad02a45b3
rust 6129365b51cace9fe8fed0e07afedc2b84444419 eab8951edc901eb7480d7b695198fb93ce3932c1 26596e774a0c577d9f4da09fa059346ca7fc5ede 0331700a3fdfd5ce0dd0fb26d00f60b1a45eebc3 a26d2ea0db77cb41452165cbac7182757a9b789f27cc30e58da938a85cdc9d35
SECURITY_HEADS
```

两端分别预期原范围 76→0、当前候选 79→3、安全 PR 自身 0；三个剩余指纹应与对应端增量集合相同。Go 预期剩余集合 SHA-256 为 `e9d1af3de53ff5cfad594d41fbd45232f37715c0579636492be18d2dc2cc330e`。Rust 的摘要单列。原始扫描 JSON 留在隔离目录，回传不含 Secret、Match 或原始行。
