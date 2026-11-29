# #142 独立服务器验收 · 离线双版本校验器首片

请在一次性 Linux 目录运行以下命令。需要 Git、Bash、Python 3.12+ 和 Node 22。仅准备阶段访问 GitHub。手动矩阵使用本地 Git 对象和临时投影，不访问生产、Oracle 或 Redis，也不调用 GitHub API。请保留日志及退出状态。功能全套与 e260 的历史扫描不在本轮重跑。

```bash
set -euo pipefail
umask 077
work=$(mktemp -d)
cd "$work"
git init -q checkout
cd checkout
git remote add origin https://github.com/Cthaat/NekoTribe.git
head=ea5d7b81bb217daaf8d0a22a45d588a8c478bfea
git fetch --no-tags --depth=1 origin "$head"
git checkout -q --detach "$head"
test "$(git rev-parse HEAD)" = "$head"
mapfile -t pins < <(python3 -c 'import json; d=json.load(open("scripts/fixtures/b11-offline-snapshots.json")); print("\n".join(sorted({s["source"] for v in d["versions"].values() for s in v["stacks"].values()} | {v["verifier"] for v in d["versions"].values()})))')
git fetch --no-tags --depth=1 origin "${pins[@]}"
for sha in "${pins[@]}"; do test "$(git cat-file -t "$sha")" = commit; done
# 以下可在断网环境执行；保留 stderr 用于定位首错。
python3 --version
node --version
git --version
set +e
bash tests/acceptance/b11-offline-contract-snapshot.sh . "$head" >"$work/receipts.jsonl" 2>"$work/first-error.log"
rc=$?
set -e
cat "$work/receipts.jsonl"
printf 'head=%s exit=%s evidence=%s\n' "$head" "$rc" "$work"
if [[ "$rc" != 0 ]]; then head -n 5 "$work/first-error.log" >&2; exit "$rc"; fi
test "$(wc -l <"$work/receipts.jsonl")" -eq 10
```

| 用例 | 预期 |
|---|---|
| default | 退出 0，默认 225，contracts/parity 均 225。Nuxt/Go/Rust/Flutter 共享映射数依次 401/401/401/282 |
| explicit | 退出 0，显式 230，两个门禁均 230。共享映射 404/404/404/285 |
| staged、replay | 四端临时旁路树均取固定 Git 提交，均退出 0。两次完整回执逐字节一致；四份临时资料仅用于离线夹具，正式预置仍为 0/4 |
| missing、extra | 各退出 1，首错分别定位 Rust 缺失的 OpenAPI 和多余的 contracts/extra.json |
| mode、link、bytes | 各退出 1，分别定位 Rust OpenAPI 的可执行位、符号链接模式和内容 blob 差异。原树先失败，源码中的正确旧件不能补齐 |
| mutable | 退出 1，明确拒绝 HEAD 作为 stage 的提交身份 |

外层总退出码预期 0，正向 4 行、预期失败 6 行。请回传系统/工具版本、PR 与完整 SHA、总退出码、10 行 JSONL；意外失败时附首个失败用例及脱敏错误，不上传原始仓库、扫描匹配值或环境变量。逐端回执给出所选来源提交、源码树、旁路提交、清单 SHA-256、共享映射数和两条既有门禁的结果。相同 head、记录与全部输入的回执才可复用。本轮服务器回执在收到前记为待验。

## 已有扫描证据

GitHub Gitleaks 实际范围为 `23846fd8dd741a5e76f4d1a30d6bfb82022ba1db..05d9389e8cee3ab3aad8e5a5cde2b053ec2ff61d`，返回 1，报告 3 项。同版本 8.30.1 在此范围的脱敏报告列出以下精确指纹。独立读取所指行，并分别从 225 来源 `23846fd8dd741a5e76f4d1a30d6bfb82022ba1db` 和 230 来源 `9adf2cba12f92847eabfd83844dcda587a0e210a` 重算 `doc/v2.openapi.json` 原始 Git 字节的 SHA-256，三行依次对应 225 摘要、230 摘要、230 旁路目录键。三条都是本次新增的公开内容摘要，与原迁移及游标的指纹范围不同。[失败作业](https://github.com/Cthaat/NekoTribe/actions/runs/46212891367/job/141190335609)

```text
ea5d7b81bb217daaf8d0a22a45d588a8c478bfea:scripts/fixtures/b11-offline-snapshots.json:generic-api-key:6
ea5d7b81bb217daaf8d0a22a45d588a8c478bfea:scripts/fixtures/b11-offline-snapshots.json:generic-api-key:32
ea5d7b81bb217daaf8d0a22a45d588a8c478bfea:tests/acceptance/b11-offline-contract-snapshot.sh:generic-api-key:24
```

集合按指纹排序、每项以 LF 结束的 SHA-256 为 `8dcd5c304c8bd40c1b638229d3c50bc051cb87f31c412d3e3b5f71a36daa4038`。同范围扫描可复用以上证据。校验器验收结果与安全门禁分别登记。

代码分支仅新增校验器、离线记录夹具与手动脚本，首片采用已审源码快照。在线分支冻结／复读沿用既有四树脚本；生产发布记录批准、默认选择切换、双制品构建和部署回读取证各自另审。[固定草稿代码](https://github.com/Cthaat/NekoTribe/tree/ea5d7b81bb217daaf8d0a22a45d588a8c478bfea) · [既有四树脚本](https://github.com/Cthaat/NekoTribe/blob/b0cb24a73e6d69cc3438365a4e62ca45e0550a9e/specs/b11-e222-four-trees.sh)
