# B1.1 四仓联动预检与扫描裁决 · 工作项 23 e222 后

GitHub 开放 PR 和远端分支已查。#128–131 仍为下列冻结提交；#135 为 AI 测试修复，#136、#137 为客户端在途实现，#110 涉及 Flutter 工作流。交接分支已有独立服务器的联合套件脚本。此次只发布静态验证脚本及报告。复测命令使用 Node 22 和 Bash，从干净目录运行，不需要写权限。[已有服务器组合验收脚本](https://github.com/Cthaat/NekoTribe/blob/4171c88d138d687ef0fd0dfb727948bd744ef0d3/specs/b11-r2-combined-verify.sh)

| 端／PR | 现正式 SHA | 冻结 head | 原生 Git 无冲突预合并 tree |
|---|---|---|---|
| Nuxt #128 | `70cd5a490b3cf633a62b0e45c38905879888f8fd` | `d1fb57ba766676d0e085846664e334ef9e2314b1` | `623fa8c4699abdd3333fd14e497238606946cc37` |
| Go #129 | `28f5d4eb8f56e889ed444caed90ec660c86b8709` | `36f074f21d154e35267b4a35f21bf5d1f0dddcfc` | `8da49fa56d6fadbab00d6c018bc86a5f43b0b948` |
| Rust #130 | `c1f352748415d8da0ebc31af127f99e2c9738de8` | `26596e774a0c577d9f4da09fa059346ca7fc5ede` | `b1367c65ba00ac8f93b35cb12e3ff90fc7bcace6` |
| Flutter #131 | `91648270955e94d9072c9240dfbe8f71693573ca` | `4b3755452ddaa25ede91ceaa80676616cf322e0b` | `1d0297c567e32b93df204f04686357e4fe19ca51` |

工作项 e230 已回执：冻结四端与 #135 两文件组合树 `c8845c27d9f2a69e015dbee22991f7a7593595af` 的默认并发全套 2821 通过、0 失败、11 项环境跳过。#135 已合入 master。最新 Nuxt 预合并树与 e230 树的完整差异只有 `.gitleaksignore` +76/−0，其 blob 等于已合并 #132 的 `e9162e670abb109952f515b86d898a243cb3bed0`。两个测试文件、其余源码、依赖及共享契约逐字节相同。复用 e230 的代码测试证据；本次增量复验为当前四树的 contracts/parity、所用清单及残余指纹。GitHub 旧作业时间点和本次基线分列如下。

## 最近一次 contracts 的实取对象

顺序为 Nuxt／Go／Rust／Flutter；表内短 SHA 均来自各自作业的 checkout 日志。“合成”表示该 PR 当次 github.sha。四个作业均在第一条 contracts 命令退出，随后 parity 未执行。

| 作业 | 实际四元组 | 首个 bytes/hash drift |
|---|---|---|
| [#128](https://github.com/Cthaat/NekoTribe/actions/runs/46160928527/job/141027843121) | e0ff9748（合成）／6fcfe153／6129365b／91648270 | rust/contracts/v2.openapi.json |
| [#129](https://github.com/Cthaat/NekoTribe/actions/runs/46160356247/job/141026076631) | ccb7651e／fcd941ea（合成）／6129365b／91648270 | go/contracts/v2.openapi.json |
| [#130](https://github.com/Cthaat/NekoTribe/actions/runs/46160355531/job/141026073750) | ccb7651e／6fcfe153／d38514a7（合成）／91648270 | rust/contracts/v2.openapi.json |
| [#131](https://github.com/Cthaat/NekoTribe/actions/runs/46160356470/job/141026076968) | ccb7651e／6fcfe153／6129365b／2e6f380e（合成） | flutter/contracts/v2.openapi.json |

四份 ci-*.yml 的 contracts 均以 github.sha 检出本端，另三端取正式 refs/heads。Flutter 在验证前另有 RC8 回执行尾处理。对当前正式四树与预合并四树分别用仓库原版 `contracts.mjs check --workspace-root ..`、`parity.mjs check --workspace-root ..` 实测，均退出 0，正式两项均为 225 operations，预合并两项均为 230 operations。直接在同一实际快照上执行的跨仓检查覆盖此次基线变化，无需重跑代码套件来解释混合版本的字节漂移。

## 可执行的验证顺序及发布边界

独立的[联合 CI 评审草案](b11-joint-ci-proposal.md)列出受信清单来源、各阶段状态含义和发布停止条件。旧 GitHub 运行的触发基线保留在下表，另以当前 master 70cd5a49 和冻结 head 在临时预合并树 623fa8c4 上实际运行 Gitleaks 8.30.1、默认配置、100% 遮盖。新的完整范围实报 3 项，三条精确指纹与原 #128 残余集合逐条一致。此次没有添加扫描例外。

1. 立即使用 `bash specs/b11-e222-four-trees.sh preflight` 复核上表。脚本冻结四组 base/head，冲突或远端漂移即退出；正式及联合快照分别真实执行原版两条命令。本次已从 GitHub 拉取并实跑。本命令不改 PR 状态。
2. 建议单独评审 CI 联动：以受信目标分支中批准的四组 PR、base/head 和树为输入，PR 事件在完整组合上运行原 contracts/parity；仍运行独立正式四树检查，保留各端扫描、构建、评审、push/schedule 的正式检查。候选 PR 自行提供的 peer ref 不可作为批准凭据。校验结果应记录八个输入与四个树，传给所有下游 check；独立手工作业的成功不能覆盖原失败作业。CI 改动先在旧的四仓正式快照上独立评审。任何基线或 head 变化均重冻清单、重算四树并复验相关门禁。
3. 当前固定 canonical 路径要求四份 OpenAPI 相同。逐张普通合并的任何首步都会形成一组旧、新混用的正式分支，即使四张候选各自通过联合验证也会发生。要求正式门禁全程通过时，没有合法的四张串行合入顺序。若评审人选择联合发布，仅在托管的发布机制能校验每张正常 PR 的批准及全部必需检查、锁定四个 base、原子推进四个常规快进 ref 时执行；任一条件、树或引用不符整个批次停止。当前未核实存在这样的托管机制，因此还没有发布许可；不能以直接推送、管理员合并或覆盖检查替代。若只支持逐张 GitHub merge，先另审可同时保留两个契约版本的分阶段发布设计。
4. 经批准发布后运行 `bash specs/b11-e222-four-trees.sh published`，它从四个实际正式 ref 回读，逐个要求 Git 树等于受检树，然后执行 contracts/parity；没有部署新版本时此命令应拒绝。该模式会取 PR refs 以核对冻结身份。若另审 CI 或例外使任一树发生变化，发布前须更新受审清单和脚本。正式组合未核准以前冻结发布，保留既有服务器回执，不把这个预检登记为功能或 Oracle 验收。

## 扫描基线和残余项

| 作业 | 变更范围起点／实际 checkout | 实际选用清单与结果 |
|---|---|---|
| [#128](https://github.com/Cthaat/NekoTribe/actions/runs/46160928527/job/141027843329) | 日志 EVENT_BASE=ccb7651e；checkout=e0ff9748，双亲 16e463b1、d1fb57ba | 清单 blob e9162e67（含 #132）；GitHub 3 项 |
| [#129](https://github.com/Cthaat/NekoTribe/actions/runs/46160356247/job/141026076340) | EVENT_BASE=6fcfe153；checkout=fcd941ea | 当次 blob 58c02339（旧）；GitHub 79 项。合入 #134 后 codex/go 清单 blob 6ac6743b |
| [#130](https://github.com/Cthaat/NekoTribe/actions/runs/46160355531/job/141026074001) | EVENT_BASE=6129365b；checkout=d38514a7 | 当次 blob 844a8191（旧）；GitHub 79 项。合入 #133 后 Rust 清单 blob 149b971b |
| #131 | 当前 Flutter CI 没有 gitleaks 作业 | 冻结提交单次增量只读复扫 3 项，不能登记为 GitHub 扫描通过或失败 |

Go/Rust 两个新正式基线相对其旧基线都只增加 .gitleaksignore 原 76 行。分别复用既有原范围 76→0、R2 候选 79→3、独立清单 PR 自身 0 的比对；残余集合等于各端 R2 增量的三条，两个清单已独立评审。e222 仅授权这两个既有 76 项清单合并。不能把这些比对写成 #129/#130 已在新基线跑过 GitHub CI。[固定复扫矩阵及回传标准](https://github.com/Cthaat/NekoTribe/blob/4acafe682cc46fb3a4b4a632409ad097467bfcfa/specs/b11-r2-e199-security-addendum.md)

三项来自固定的公开 search/history/等价 JSON 转义验签用例，键为顺次 0–31 的公开字节序列；已逐端重算 HMAC 并比对扫描匹配位置。以下是真实指纹，按各端原始脱敏报告列出。行 33、34、35 顺序对应上述三个用例。不同提交／路径构成各端自己的集合。

```text
da155665593b53aff05b3149261a8b7383f31e5a:specifications/scenarios/global-search.json:generic-api-key:33
da155665593b53aff05b3149261a8b7383f31e5a:specifications/scenarios/global-search.json:generic-api-key:34
da155665593b53aff05b3149261a8b7383f31e5a:specifications/scenarios/global-search.json:generic-api-key:35
36f074f21d154e35267b4a35f21bf5d1f0dddcfc:contracts/scenarios/global-search.json:generic-api-key:33
36f074f21d154e35267b4a35f21bf5d1f0dddcfc:contracts/scenarios/global-search.json:generic-api-key:34
36f074f21d154e35267b4a35f21bf5d1f0dddcfc:contracts/scenarios/global-search.json:generic-api-key:35
26596e774a0c577d9f4da09fa059346ca7fc5ede:contracts/scenarios/global-search.json:generic-api-key:33
26596e774a0c577d9f4da09fa059346ca7fc5ede:contracts/scenarios/global-search.json:generic-api-key:34
26596e774a0c577d9f4da09fa059346ca7fc5ede:contracts/scenarios/global-search.json:generic-api-key:35
4b3755452ddaa25ede91ceaa80676616cf322e0b:contracts/scenarios/global-search.json:generic-api-key:33
4b3755452ddaa25ede91ceaa80676616cf322e0b:contracts/scenarios/global-search.json:generic-api-key:34
4b3755452ddaa25ede91ceaa80676616cf322e0b:contracts/scenarios/global-search.json:generic-api-key:35
```

| 集合 | 排序去重，UTF-8 + 行尾 LF 的 SHA-256 |
|---|---|
| Nuxt | `e34a2c170ce27386c57727aa800eda2ce7e265d8b8ff1b7ae1520b76cd691e0f` |
| Go | `e9d1af3de53ff5cfad594d41fbd45232f37715c0579636492be18d2dc2cc330e` |
| Rust | `ce209ec03283ace5b4d234b2d66fbd13a469ce37d5752a3a233c6277e0bed9e8` |
| Flutter | `d6ba3539f26b383a473978f341cc7f2cd3b14eec4de6310035733eedf46313d6` |

**请主人裁决。** 建议只授权 Nuxt、Go、Rust 各自把本表精确三条提交独立安全评审（共 9 条），Flutter 三条先只登记，待 #110 或其实际门禁确定后另裁决。每个独立评审检查精确集合与上述摘要，并保留未应用清单时能报三条的对照；若此后另准合并，按更新后的正式基线刷新合成提交再跑扫描和契约门禁。不需要改 token、改写历史或轮换凭据。若不批准，三个后端扫描继续阻塞。联动 CI 和批量发布机制需分别评审，任何选择均不授权合并功能 PR。
