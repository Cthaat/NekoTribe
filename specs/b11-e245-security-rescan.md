# 工作项 23 e245 · 三端公开游标样例定向复扫

## 可直接转交独立服务器的提示词

请在 Linux x86_64 独立测试服务器上复扫 [Go #138](https://github.com/Cthaat/NekoTribe/pull/138)、[Rust #139](https://github.com/Cthaat/NekoTribe/pull/139)、[Nuxt #140](https://github.com/Cthaat/NekoTribe/pull/140)。使用 Python 3.8+、Git 2.38+、curl、tar、sha256sum。全程在新建临时目录运行，须能访问仓库完整历史与 Gitleaks 官方发布资产。脚本会核验 8.30.1 发布包校验和及版本，使用默认规则、100% 遮盖。运行 13 行，逐行记录选中的清单、真实 Git 范围和退出码。独立技术评审由三端交叉执行，服务器回执单列。

```bash
set -euo pipefail
umask 077
work=$(mktemp -d)
cd "$work"
script=b11-e245-security-rescan.py
url=https://raw.githubusercontent.com/Cthaat/NekoTribe/ce5faa1f57b6637b2fe866e1126872629369e0fa/specs/b11-e245-security-rescan.py
curl -fsSL --retry 3 "$url" -o "$script"
printf '%s  %s\n' e63c2885c9288c6a9aa1e9a96f833b3de05e125992a75b6a4d062ac74e919211 "$script" | sha256sum --check
args=()
if [[ -n "${E245_REUSE_DIR:-}" ]]; then args=(--reuse "$E245_REUSE_DIR"); fi
python3 "$script" "${args[@]}" | tee summary.log
```

回传 13 行的 `stack / 行名 / checkout / ignoreBlob / start..end / Gitleaks 版本及 binarySha256 / paths / exitCode / count / fingerprintSha256 / scan 或 reused / PASS 或 FAIL`。行名在仓外私有证据目录的文件名中。额外或缺失项只报精确指纹、规则和位置，重复项报告数量。缺工具、取对象失败、清单不符或报告缺失记为 BLOCKED/ERROR 并列出受影响行。原始报告、匹配内容和环境配置留在服务器。此轮只验证精确的扫描清单；功能 PR 的实际合成提交 CI、交叉评审及合并授权分别登记。

## 固定输入

| 对象 | Go | Rust | Nuxt |
|---|---|---|---|
| B：正式基线、含已审 76 项 | `28f5d4eb8f56e889ed444caed90ec660c86b8709` | `c1f352748415d8da0ebc31af127f99e2c9738de8` | `70cd5a490b3cf633a62b0e45c38905879888f8fd` |
| R：本安全 PR | #138 `056b77bc7d805f3db34c0d317a23b7a02b16839d` | #139 `5ade054001dece41d3bd8995fa4b839fdb0a6ad2` | #140 `af7635332e03c1dfc5e6d8efceeaf979a3a34f3b` |
| H：功能候选 | #129 `36f074f21d154e35267b4a35f21bf5d1f0dddcfc` | #130 `26596e774a0c577d9f4da09fa059346ca7fc5ede` | #128 `d1fb57ba766676d0e085846664e334ef9e2314b1` |
| I：三个指纹引入提交 | 同 H | 同 H | `da155665593b53aff05b3149261a8b7383f31e5a` |
| P：增量范围起点 | `cf54c11d75d30d04ebe2ca1a72292a8c671b7da6` | `eab8951edc901eb7480d7b695198fb93ce3932c1` | 使用下文 B..M |
| 旧清单 blob（B） | `6ac6743b4d97a6c14201fe2d2f6765ef0b4befc7` | `149b971b705a7813cd5a0d77880eb0093dca9e6d` | `e9162e670abb109952f515b86d898a243cb3bed0` |
| 新清单 blob（R） | `9bbc8796fc7d4b507bed564d6fd72fdb9ee2f54c` | `a7119a59e884968f3a7267b9cd3daaebcdd8a390` | `25e01494608cb6a1d4a26aafcb97bd1be9d3287a` |

Nuxt 的 M 是 e230 诊断所用的可重建双亲预合并提交 `3f7f01c303dcda3a3cd138f281335a9fc39adc2f`，父序 B、H，tree 为 `623fa8c4699abdd3333fd14e497238606946cc37`。脚本在临时克隆中核对 tree、重建 M 并核对完整 SHA，再执行三行相应检查。所有范围采用 Git 的双点提交集合，扫描工具为 `gitleaks git --redact=100 --no-banner --log-opts="start..end" --report-format json --report-path 仓外路径 .`。

## 扫描矩阵与精确摘要

| 适用端 | 行名 | 检出的清单 | 实际范围 | 预期退出码／条数 | 预期指纹摘要 |
|---|---|---|---|---|---|
| Go、Rust 各一行 | old-delta | B | P..I | 1／3 | 对应端三项摘要 |
| Go、Rust 各一行 | old-full | B | B..H | 1／3 | 对应端三项摘要 |
| Go、Rust 各一行 | new-delta | R | P..I | 0／0 | 空集 |
| Go、Rust 各一行 | new-full | R | B..H | 0／0 | 空集 |
| Nuxt | old-full | B | B..M | 1／3 | Nuxt 三项摘要 |
| Nuxt | new-full | R | B..M | 0／0 | 空集 |
| 三端各一行 | self | R | B..R | 0／0 | 空集 |

退出码 1 只在阳性对照且命中集合精确相同时符合预期。集合采用唯一指纹按字节升序，每条后加 LF 的 UTF-8 字节计算 SHA-256，无命中时是零字节。

| 集合 | SHA-256 |
|---|---|
| Go 三项 | `e9d1af3de53ff5cfad594d41fbd45232f37715c0579636492be18d2dc2cc330e` |
| Rust 三项 | `ce209ec03283ace5b4d234b2d66fbd13a469ce37d5752a3a233c6277e0bed9e8` |
| Nuxt 三项 | `e34a2c170ce27386c57727aa800eda2ce7e265d8b8ff1b7ae1520b76cd691e0f` |
| 空集 | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |

每端三个指纹形如 `I:路径:generic-api-key:行号`。Go/Rust 路径为 `contracts/scenarios/global-search.json`，Nuxt 为 `specifications/scenarios/global-search.json`；行号为 33、34、35。脚本逐字节核对旧清单仍是新清单前缀，唯一变更是 .gitleaksignore +3/−0，检查新增集合、样例来源和公开签名。对每行核查所选 checkout 和范围终点的受跟踪路径，以及范围内新增／修改／复制／重命名的路径。沿用 CI 的小写 basename 判定：.env 或 .env.* 且不以 .example 结尾即失败，输出里不含具体私有路径。

## 复用既有证据

- 先检查已有独立服务器日志的完整 start、end、清单 blob、实际 checkout、扫描器版本及二进制摘要、默认规则、100% 遮盖、退出码、脱敏报告。自本脚本首轮起，可将服务器信任的旧证据目录设为 `E245_REUSE_DIR`。脚本验证相同输入、通过的行回执和原报告摘要，重新核对条数、集合及私有环境路径，再标记 reused。复用目录应来自已认证的独立服务器。
- 此前以不同 range、相同 tree、相同数量或不同清单产生的回执可用于交叉比对。本页 13 行由精确输入决定。此前 #132–134 的 76→0、79→3 可作为已验证旧清单背景。Go/Rust 全范围起点现为已合入 76 项的正式基线。Nuxt e230 报告的阳性集合已核实；其合成工作目录和本矩阵的 B checkout 分列。若既有回执没有足以确认相同输入的元数据，本轮正常复扫。新清单负例和 B..R 必须覆盖各自精确范围，不能用功能全套或 PR 的普通绿灯代替。
- Flutter #131 head `4b3755452ddaa25ede91ceaa80676616cf322e0b` 的三项历史集合仅登记，摘要 `d6ba3539f26b383a473978f341cc7f2cd3b14eec4de6310035733eedf46313d6`。本轮交接无 Flutter 扫描行或新增清单。

[已审 76 项及服务器矩阵](https://github.com/Cthaat/NekoTribe/blob/4acafe682cc46fb3a4b4a632409ad097467bfcfa/specs/b11-r2-e199-security-addendum.md) · [三端指纹及 Nuxt 合成树现场记录](https://github.com/Cthaat/NekoTribe/blob/20b725924d3cde7392be57d95c449c6f95d91c12/specs/b11-e222-integration-review.md)
