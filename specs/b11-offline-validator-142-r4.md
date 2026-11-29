# PR #142 第四轮独立服务器验收（e305，full 19 项）

R3 服务器通过日期初始化与八个 pin 检查。在 `9bb4e98799d441256a5003767ff7c38e5a05486e` 上，首例 default 225 报 `flutter ledger: extra path: contracts/requirements/ai-agent-runtime.md`，退出 1，写出 0 行 JSONL。请在独立 Linux 服务器执行下方 full 19 项。

| 固定输入 | Git 对象 |
| --- | --- |
| PR #142 · `feat/b11-offline-contract-validator` | `9c329e7901d3930990ad5613d9893260e8e01e87` |
| `tests/acceptance/b11-offline-contract-snapshot.sh` | `b57e1cad1fb23e82a678a43abf5b2ec3250d6b9d` |
| `scripts/verify-contract-snapshot.py` | `6f8fda0e8feceab26b8236acc95a7ddd573aaba5` |
| `scripts/fixtures/b11-offline-snapshots.json` | `e281b32814a18140f9923aa9f6349bde64ff450b` |

八个源码 pin 在下方命令中按 225、230 分组，每组依次为 Nuxt、Go、Rust、Flutter。两个版本各以本组 Nuxt SHA 为 verifier。准备阶段从 GitHub 拉取这些提交及其完整树；验收阶段可离线运行。

## 冻结树取证

逐端枚举 `requirements/` 和 `scenarios/` 的 Git 叶节点，与同版 Nuxt `specifications/parity.json` 的共享源或 `sharedFiles[].copies[stack]` 比较。下表每格为“源码树实际路径数 / 本端映射数”。八组映射缺失均为 0。

| 版本 | Nuxt | Go | Rust | Flutter |
| --- | ---: | ---: | ---: | ---: |
| 225 | 401 / 401 | 401 / 401 | 401 / 401 | 283 / 282 |
| 230 | 404 / 404 | 404 / 404 | 404 / 404 | 286 / 285 |

两个 Flutter 源树唯一的映射外文件都是 `contracts/requirements/ai-agent-runtime.md`，模式 `100644`，blob `e7b87907a617d94206707c59270ef3e8a417e2bb`。两个权威版本的同名需求均为 blob `cb7e3cc0b5424656c96e62eafddb8c07dfd084ce`，清单仅列 Go、Rust。按 Flutter 映射再加 OpenAPI、runtime-addresses 和 source.json，225 的 285 个文件与 230 的 288 个文件分别重算出已冻结的清单摘要 `491bb82d36ff632b29997e28953fcac15f10dbff66e4e60250d1d594474b033f`、`a2f474500278de5261be38ba549236f9a4619c47668972480709dfedf2bc9bad`；其余六组也全部吻合。[225 权威清单](https://github.com/Cthaat/NekoTribe/blob/23846fd8dd741a5e76f4d1a30d6bfb82022ba1db/specifications/parity.json) · [230 权威清单](https://github.com/Cthaat/NekoTribe/blob/9adf2cba12f92847eabfd83844dcda587a0e210a/specifications/parity.json) · [Flutter 225 文件](https://github.com/Cthaat/NekoTribe/blob/91648270955e94d9072c9240dfbe8f71693573ca/contracts/requirements/ai-agent-runtime.md)

R3 校验器将整个源码目录与本端映射直接比较，独立 stage 构造也递归纳入整个共享目录。R4 依据冻结 ledger 在源模板中识别仅映射到其他端的普通文件，构造 stage 时独立按本端映射取路径。对实际 stage 原树和落盘文件域仍做完整双向集合校验；清单、8 个 pin、身份断言及 19 项矩阵沿用冻结版本。[设计依据](https://github.com/Cthaat/NekoTribe/blob/9bb4e98799d441256a5003767ff7c38e5a05486e/docs/architecture/b11-contract-rollout-proposal.md#L37) · [两文件修复 diff](https://github.com/Cthaat/NekoTribe/commit/9c329e7901d3930990ad5613d9893260e8e01e87)

## 服务器命令

在 Linux Bash 4+ 环境，从可写且允许直接执行临时文件的目录启动。使用 Git 2.38+、Python 3.12+（`python3`）和 Node 22（`node`）。如需指定其他临时盘，在运行前将 `TMPDIR` 设为其绝对路径。命令会实际执行一个临时文件以检查挂载设置，并保留本次证据目录。

```bash
set -euo pipefail
umask 077
unset GIT_AUTHOR_DATE GIT_COMMITTER_DATE
export GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0
work=$(mktemp -d -- "$(realpath -- "${TMPDIR:-$PWD}")/b11-142-full.XXXXXXXX")
printf 'evidence=%s\n' "$work"
export TMPDIR="$work/tmp"
mkdir "$TMPDIR"
printf '#!/bin/sh\nexit 0\n' >"$TMPDIR/exec-probe"
chmod 700 "$TMPDIR/exec-probe"
"$TMPDIR/exec-probe"

head=9c329e7901d3930990ad5613d9893260e8e01e87
script=tests/acceptance/b11-offline-contract-snapshot.sh
verifier=scripts/verify-contract-snapshot.py
record=scripts/fixtures/b11-offline-snapshots.json
pins=(
  23846fd8dd741a5e76f4d1a30d6bfb82022ba1db
  b76b612ba839f761ca3b4b945ffce1925fb82ed5
  e7d37fc850615f9edf01f59f667e4f88318d3f6d
  91648270955e94d9072c9240dfbe8f71693573ca
  9adf2cba12f92847eabfd83844dcda587a0e210a
  d8935793be6f9612a7ec313287b12957e9b1de33
  a2012032388367b1cb520482e21022bc414051f3
  4b3755452ddaa25ede91ceaa80676616cf322e0b
)
{
  uname -srm
  printf 'bash=%s\n' "$BASH_VERSION"
  git --version
  python3 --version
  node --version
  printf 'TMPDIR=%s exec_probe=ok dates=unset\n' "$TMPDIR"
} | tee "$work/environment.txt"
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 12) else "Python 3.12+ required")'
test "$(node -p 'process.versions.node.split(".")[0]')" = 22

git init -q "$work/checkout"
cd "$work/checkout"
git remote add origin https://github.com/Cthaat/NekoTribe.git
git fetch --no-tags --depth=1 origin "$head" "${pins[@]}"
git -c core.autocrlf=false checkout -q --detach "$head"
test "$(git rev-parse HEAD)" = "$head"
test "$(git hash-object --no-filters "$script")" = b57e1cad1fb23e82a678a43abf5b2ec3250d6b9d
test "$(git hash-object --no-filters "$verifier")" = 6f8fda0e8feceab26b8236acc95a7ddd573aaba5
test "$(git hash-object --no-filters "$record")" = e281b32814a18140f9923aa9f6349bde64ff450b
for pin in "${pins[@]}"; do test "$(git cat-file -t "$pin")" = commit; done
python3 - "$record" "${pins[@]}" <<'PY'
import json
import sys

with open(sys.argv[1]) as f:
    versions = json.load(f)["versions"]
expected = []
for version in ("225", "230"):
    v = versions[version]
    expected.extend(v["stacks"][s]["source"] for s in ("nuxt", "go", "rust", "flutter"))
    if v["verifier"] != v["stacks"]["nuxt"]["source"]:
        sys.exit(f"{version} verifier pin mismatch")
if expected != sys.argv[2:] or len(set(expected)) != 8:
    sys.exit("source pin mismatch")
PY

# 从这里起只使用已准备的本地对象。
start=$(date -u +%FT%TZ)
rc=0
bash "$script" . "$head" full >"$work/receipts.jsonl" 2>"$work/stderr.log" || rc=$?
end=$(date -u +%FT%TZ)
printf 'head=%s suite=full start=%s end=%s exit=%s rows=%s evidence=%s\n' \
  "$head" "$start" "$end" "$rc" "$(wc -l < "$work/receipts.jsonl")" "$work" | tee "$work/run.txt"
if (( rc != 0 )); then
  head -n 5 "$work/stderr.log" >&2
  exit "$rc"
fi
python3 - "$work/receipts.jsonl" <<'PY'
import json
import sys

expected = """default explicit staged replay swapped-receipt
missing extra mode link bytes mutable
wrong-nuxt wrong-go wrong-rust wrong-flutter
template-extra retained-mode gate-entry gate-import""".split()
with open(sys.argv[1]) as f:
    rows = [json.loads(line) for line in f]
actual = [row["case"] for row in rows]
if actual != expected:
    sys.exit(f"full case list mismatch: {actual}")
for row in rows[:4]:
    case = row["case"]
    flutter = row["receipt"]["stacks"]["flutter"]
    counts = (flutter["shared"], flutter["files"])
    if counts != ((282, 285) if case == "default" else (285, 288)):
        sys.exit(f"{case}: unexpected Flutter shared/files {counts}")
    print(f"{case}: Flutter shared/files {counts[0]}/{counts[1]}")
print("full case list OK (19/19)")
PY
```

## 判定与回传

| 用例 | 脚本内的预期 |
| --- | --- |
| default、explicit | 225、230 分别通过，核对四端来源、摘要、操作数、共享映射及空 stage |
| staged、replay | 四端 stage 与传入 SHA 对应；仅用固定输入在独立对象库重建，在优化模式验证，回执逐字节相同 |
| swapped-receipt | 拒绝对调 Go、Rust 的 stage 身份，定位到 Go |
| missing、extra、mode、link、bytes、mutable | 六项分别以预期错误退出 1，stdout 为空 |
| wrong-nuxt、wrong-go、wrong-rust、wrong-flutter | 四次传错端的 stage，按各自缺失的 manifest/source 文件拒绝 |
| template-extra、retained-mode、gate-entry、gate-import | 拒绝导出后的额外路径、保留文件权限变化、门禁入口或其依赖字节变化 |

请回传 `environment.txt`、`run.txt`、完整 `receipts.jsonl` 和末段的 Flutter 计数、用例列表检查结果。通过条件为外层脚本退出 0，列表检查输出 `full case list OK (19/19)`。失败时保留实际退出码和已有行数（含 0），附失败阶段或能确认的用例、第一条脱敏错误及证据目录。若在启动验收前失败，回传失败命令和退出码，并注明尚未生成回执。

[冻结脚本](https://github.com/Cthaat/NekoTribe/blob/9c329e7901d3930990ad5613d9893260e8e01e87/tests/acceptance/b11-offline-contract-snapshot.sh) · [冻结校验器](https://github.com/Cthaat/NekoTribe/blob/9c329e7901d3930990ad5613d9893260e8e01e87/scripts/verify-contract-snapshot.py) · [上一轮交接](https://github.com/Cthaat/NekoTribe/blob/b63900f4ed793f81251885556d08fafb7a48c9db/specs/b11-offline-validator-142-r3.md)
