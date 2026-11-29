# #142 第二轮离线验收

请取下列固定输入，在独立 Linux 服务器执行。Git 2.38+、Bash、Python 3.12+、Node 22。原 `ea5d7b81bb217daaf8d0a22a45d588a8c478bfea` 的回执归属上一版。已有旧版完整回执时执行下方增量 13 项；若旧版未跑，选择 full，一次覆盖 19 项。两套无需重复。

**可信锚点。** 从协调者确认的仓库、提交 `d36169550b4d8db7dc65699f66c14dd39f4591fb` 取引导脚本、Python 校验器及记录。验收脚本 blob 为 `245e2fb57bd6d071e55694de8d9f84e2320f06a0`，校验器 blob 为 `7f923e188ffa0185a491fee333ef872c66126aeb`。记录路径固定为 `scripts/fixtures/b11-offline-snapshots.json`。每个版本从获准记录选定四个源码提交、清单摘要、verifier 提交；先核对 scripts 树，再对实际导出的两个入口及两个本地依赖校验 Git blob 原始内容、普通文件类型与模式。Git、Node、Python 和基础环境由服务器提供。四个 stage 提交以编排方传入的对应 SHA 为准；相同包字节不证明分支归属。本轮在临时库构造 stage，生产预置计数仍为 0/4。

```bash
set -euo pipefail
umask 077
export GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0
work=$(mktemp -d)
git init -q "$work/checkout"
cd "$work/checkout"
git remote add origin https://github.com/Cthaat/NekoTribe.git
head=d36169550b4d8db7dc65699f66c14dd39f4591fb
git fetch --no-tags --depth=1 origin "$head"
git checkout -q --detach "$head"
test "$(git rev-parse HEAD)" = "$head"
test "$(git hash-object tests/acceptance/b11-offline-contract-snapshot.sh)" = 245e2fb57bd6d071e55694de8d9f84e2320f06a0
test "$(git hash-object scripts/verify-contract-snapshot.py)" = 7f923e188ffa0185a491fee333ef872c66126aeb
mapfile -t pins < <(python3 -c 'import json; v=json.load(open("scripts/fixtures/b11-offline-snapshots.json"))["versions"]; print("\n".join(sorted({p["source"] for r in v.values() for p in r["stacks"].values()} | {r["verifier"] for r in v.values()})))')
git fetch --no-tags --depth=1 origin "${pins[@]}"
for sha in "${pins[@]}"; do test "$(git cat-file -t "$sha")" = commit; done
# 以下可断网。没有旧版完整回执时，将下一行改为 suite=full。
suite=--incremental
python3 --version
node --version
git --version
rc=0
bash tests/acceptance/b11-offline-contract-snapshot.sh . "$head" "$suite" >"$work/receipts.jsonl" 2>"$work/first-error.log" || rc=$?
cat "$work/receipts.jsonl"
printf 'head=%s suite=%s exit=%s evidence=%s\n' "$head" "$suite" "$rc" "$work"
if [[ "$rc" != 0 ]]; then head -n 5 "$work/first-error.log" >&2; exit "$rc"; fi
n=13; if [[ "$suite" == full ]]; then n=19; fi
test "$(wc -l < "$work/receipts.jsonl")" -eq "$n"
```

| 新版矩阵 | 预期回执 |
|---|---|
| default、explicit | 两条原门禁均通过，默认 225、显式 230。逐端核对源 SHA、记录、整包摘要、共享映射和未传 stage 时的空值 |
| staged、replay | 四份 stage 的 SHA 与四个实际参数逐端相符。仅传输固定输入的提交、树和 blob，在第二个无 alternates 的独立对象库重新构造四个 stage，确认构造前均不存在，以优化模式校验，再与首轮逐字节比较回执 |
| swapped-receipt | 交换包字节相同的 Go 与 Rust 的 stage 身份，优化模式回执判定拒绝并定位 go stage identity |
| wrong-nuxt、wrong-go、wrong-rust、wrong-flutter | 各自输入错误端原树，四次均退出 1，分别首报缺 doc/contracts.manifest.json、contracts/manifest.json、contracts/manifest.json、contracts/source.json |
| template-extra、retained-mode | 将额外数据文件留在 Go 的导出模板、改变保留源码的实际权限，两项均在运行门禁前拒绝 |
| gate-entry、gate-import | 导出后改变 contracts 入口或 parity 的传递依赖字节，执行前拒绝并指明文件 |
| 仅 full 增加的六项 | missing、extra、mode、link、bytes、mutable 各以既定首错退出 1 |

外层退出码预期 0。请回传完整 SHA、系统及三个工具版本、选择的矩阵、运行开始／结束时间、外层退出码、13 或 19 行 JSONL；意外失败请附用例名、第一条脱敏错误和证据目录。测试产生的提交只在临时库内。服务可用性、正式发布、生产记录批准和在线分支复读另行验收。

本次 GitHub 安全扫描使用正式 base `23846fd8dd741a5e76f4d1a30d6bfb82022ba1db` 和合成提交 `f3d85d7758249e6cc7622ffa48d748841ef444ee`；实报 3 条，逐条集合仍与旧版证据相同。独立清单 #143 @ `366d469fbd63d01500740075e2f68548486bcac9` 处于单独评审。复核命令见其正文，旧版回执继续保留。[新版脚本](https://github.com/Cthaat/NekoTribe/blob/d36169550b4d8db7dc65699f66c14dd39f4591fb/tests/acceptance/b11-offline-contract-snapshot.sh) · [新版 Actions](https://github.com/Cthaat/NekoTribe/actions/runs/46213917472) · [清单 PR](https://github.com/Cthaat/NekoTribe/pull/143) · [旧版交接](https://github.com/Cthaat/NekoTribe/blob/f68285c1522b1e681fce048b8222ee9d15961b36/specs/b11-offline-validator-142.md)

在本次实际范围用 Gitleaks 8.30.1、默认规则及 100% 遮盖重新取得三个指纹，排序后每项以 LF 结束的 SHA-256 为 `8dcd5c304c8bd40c1b638229d3c50bc051cb87f31c412d3e3b5f71a36daa4038`，与 #143 提审的三行集合完全一致，双向差集均为空。三个引入位置仍为旧提交 `ea5d7b81bb217daaf8d0a22a45d588a8c478bfea` 的 fixture 第 6、32 行及验收脚本第 24 行。#143 正文中用于 3/0/0 对照的旧范围仍以 `05d9389e8cee3ab3aad8e5a5cde2b053ec2ff61d` 为终点。[新扫描作业](https://github.com/Cthaat/NekoTribe/actions/runs/46213917472/job/141193526726)
