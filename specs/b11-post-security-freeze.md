# B1.1 清单合入后的四端冻结快照

2026-11-29 UTC。#128–130 各自将目标基线正常合入原分支，旧 head 为第一父、新正式 base 为第二父。#131 自身两端未变，针对变化的三个正式 peer 请求重跑原 contracts 作业。实际 checkout 的 GitHub 合成提交均以该行 base 与 head 为双亲，其树与独立重建的联合树逐项相等。

| PR / 目标 | 正式 base / 正式 tree | 候选 head / 预合并 tree | GitHub 实际 checkout / 清单 blob |
|---|---|---|---|
| [#128](https://github.com/Cthaat/NekoTribe/pull/128) master | `408ff9a423001f330e5ce1816e82ffc2477081ac` / `146282724f7c6954e295c8c281470e4f141833f2` | `9adf2cba12f92847eabfd83844dcda587a0e210a` / `8bde72397a8b816a827e1f7c8f8fd5117bfbd31a` | `7186b4d88fcceee892b2c977f100b7b59228320d` / `25e01494608cb6a1d4a26aafcb97bd1be9d3287a` |
| [#129](https://github.com/Cthaat/NekoTribe/pull/129) codex/go | `b76b612ba839f761ca3b4b945ffce1925fb82ed5` / `0b65281a6a3aa11d8c4195ab7806c56ba8390d03` | `d8935793be6f9612a7ec313287b12957e9b1de33` / `bee96b9e03055d99b46ec5a11b17a9783d3b702b` | `3c75892693da68bada431382ebe6ff2889e4415d` / `9bbc8796fc7d4b507bed564d6fd72fdb9ee2f54c` |
| [#130](https://github.com/Cthaat/NekoTribe/pull/130) Rust | `e7d37fc850615f9edf01f59f667e4f88318d3f6d` / `4fd78a9d8531f0a6ab4d71b41dea8a926799a423` | `a2012032388367b1cb520482e21022bc414051f3` / `0ead96abf7a23b827693e50f874de2c8cab8297d` | `db3119e059e904a4720560bc3306f94a39d51cd3` / `a7119a59e884968f3a7267b9cd3daaebcdd8a390` |
| [#131](https://github.com/Cthaat/NekoTribe/pull/131) Flutter | `91648270955e94d9072c9240dfbe8f71693573ca` / `2f7ee900a1bac30dd00676203ef81b2e26a0c098` | `4b3755452ddaa25ede91ceaa80676616cf322e0b` / `1d0297c567e32b93df204f04686357e4fe19ca51` | `2e6f380e8b32ec76320d8f561d4b584bc90b979a` / 无 |

## GitHub 实际检查

| PR | 安全作业 | contracts 首错 | 其他检查 |
|---|---|---|---|
| #128 | [通过](https://github.com/Cthaat/NekoTribe/actions/runs/46210065358/job/141181555503) | [失败](https://github.com/Cthaat/NekoTribe/actions/runs/46210065358/job/141181555324)，`rust/contracts/v2.openapi.json` 与 Nuxt 源字节／哈希不同 | automation 通过，check 因依赖而跳过 |
| #129 | [通过](https://github.com/Cthaat/NekoTribe/actions/runs/46210075886/job/141181587374) | [失败](https://github.com/Cthaat/NekoTribe/actions/runs/46210075886/job/141181587539)，`go/contracts/v2.openapi.json` 与 Nuxt 源字节／哈希不同 | automation 通过，check 通过 |
| #130 | [通过](https://github.com/Cthaat/NekoTribe/actions/runs/46210085077/job/141181616030) | [失败](https://github.com/Cthaat/NekoTribe/actions/runs/46210085077/job/141181615848)，`rust/contracts/v2.openapi.json` 与 Nuxt 源字节／哈希不同 | automation 通过，check 通过 |
| #131 | 现行工作流无此作业 | [失败](https://github.com/Cthaat/NekoTribe/actions/runs/46160356470/job/141181772473)，`flutter/contracts/v2.openapi.json` 与 Nuxt 源字节／哈希不同 | automation 通过，check 通过 |

三份扫描日志均给出本行正式 base 作为 EVENT_BASE、表列合成提交作为 checkout，并报告零命中。四个 contracts 的日志均显示本端取合成提交、其余三端取对应正式 base，首错在 `Verify all four checkouts` 的第一条契约命令。后续同一步的 parity 没有运行。四个 PR 的发布作业均跳过。

## 同一批冻结输入的两组门禁

按本提交中的[四树脚本](b11-e222-four-trees.sh)实际执行 `bash specs/b11-e222-four-trees.sh preflight`，末尾再次从 GitHub 对照全部八个 ref，退出 0。正式、联合两组均直接执行相应 Nuxt 树的 `node scripts/contracts.mjs check --workspace-root ..` 和 `node scripts/parity.mjs check --workspace-root ..`。

| 快照 | OpenAPI SHA-256 | operations / schemasChecked / schemaGaps | parity features / scenarios / sharedFiles |
|---|---|---|---|
| 四个正式 base | `89129e18441d6fb580d6ddf675389d172c7635edd086385c7bf66c4c1f799dac` | 225 / 5899 / 0 | 148 / 181 / 401 |
| 四个联合候选 | `547f05c11a14f0a4bdce4985f20672a84e591db469ac44b3da21a98faabb37ac` | 230 / 5981 / 0 | 149 / 182 / 404 |

e230 的 Nuxt 组合树 `c8845c27d9f2a69e015dbee22991f7a7593595af` 已含 #135 的两个测试文件，原回执为 2821 通过、0 失败、11 环境跳过。相对这棵树，当前 Nuxt 仅增加 `.gitleaksignore` 的 79 行。Go、Rust 相对原功能 head 也各仅增加同名文件的 79 行；Flutter 的 head 和树均相同。沿用 e260 已有的旧／新清单与清单 PR 自身定向复扫证据，归属其[原冻结范围](https://github.com/Cthaat/NekoTribe/blob/1e19e804fdbb2318732c8d497011b8909c8fbfc2/specs/b11-e245-security-rescan.md)。新范围的扫描依据为表中三个 Actions 作业。独立服务器全套与 13 行矩阵均未重复启动。

## 发布隔离与待裁决项

- 正式 master `408ff9a423001f330e5ce1816e82ffc2477081ac` 在 01:13:02 UTC 已由 `vercel[bot]` 成功部署到 **Production**。前一个正式 master `70cd5a490b3cf633a62b0e45c38905879888f8fd` 也有同一提供方的成功生产记录。GitHub Production 环境返回的 deployment_branch_policy 为 null。当前证据无法保证一次普通 master 合并与生产隔离。[本次部署状态](https://api.github.com/repos/Cthaat/NekoTribe/deployments/8138265580/statuses) · [上次部署状态](https://api.github.com/repos/Cthaat/NekoTribe/deployments/8137860887/statuses)
- 三个后端的正式 push 会触发包和镜像流程，其依赖含 check、contracts、gitleaks；rolling 依赖 package 和 image。Flutter 的正式 push 制品依赖 check 和 contracts，rolling 依赖三平台制品。外部生产消费者是否订阅镜像或滚动渠道，当前无独立隔离回执。四条分支的 GitHub API 均返回 protected=true，生效 rules API 可见 deletion 与 non_fast_forward；不会把这些结果解释成 GitHub 必定强制所有具名作业。[Nuxt 工作流](https://github.com/Cthaat/NekoTribe/blob/408ff9a423001f330e5ce1816e82ffc2477081ac/.github/workflows/ci-nuxt.yml) · [Go](https://github.com/Cthaat/NekoTribe/blob/b76b612ba839f761ca3b4b945ffce1925fb82ed5/.github/workflows/ci-go.yml) · [Rust](https://github.com/Cthaat/NekoTribe/blob/e7d37fc850615f9edf01f59f667e4f88318d3f6d/.github/workflows/ci-rust.yml) · [Flutter](https://github.com/Cthaat/NekoTribe/blob/91648270955e94d9072c9240dfbe8f71693573ca/.github/workflows/ci-flutter.yml)
- 建议本轮仅批准起草独立的双版本分阶段发布及联合 CI 评审 PR，四张功能 PR 继续保持打开。先在保留当前正式契约的同时预置下一版，再对两个版本分别执行严格四树核验；切换活动版本须另获批准，并有部署方确认的生产隔离或兼容期。若仅批准维护窗口，仍须先解决四张 PR 当前的混合契约红灯及外部部署隔离。已审机制生效、四份内容全部就位后，用脚本 `published` 模式核对实际正式树。任一基线、head、树、部署条件变化均停止发布并重新冻结。[既有联合 CI 草案](b11-joint-ci-proposal.md)
