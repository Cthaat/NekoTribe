# B1.3 R3 恢复与引用验收模块

权威 #169 R3 `4968b38d58bf231b8fe93e31eb4c2f7385b97d87`。整棒已有 `run-b13.py`、`cross_read.py` 和 1600×800 的 `black.png`。PNG SHA-256 为 `461028f5b2c7ccef4602439c641d1c7d0d5315f48f7f89cb1ffb5dc9ed9644de`。

## 接入唯一入口

把 `b13_recovery_references.py` 放到三者同目录。用现有冻结清单纳入模块及 PNG 的摘要，加载模块后以 `CASES` 接入既有矩阵，并按当前行调用 `observe(site, manifest["heads"], cases[case], target, trace, run=run, trial=trial)`。批量入口仍负责唯一 run/trial 和覆盖统计。Python 3.10+、标准库、现有 `cross_read.Blocked` 与 `cross_read.require` 是模块依赖。

模块逐阶段消费现场的独立观察，缺部署、管理员能力、来源回执或可读字段会抛出 `Blocked`。已关联的有效观察若不满足约束，会由 `require` 抛出 `Mismatch`。共享 `trace` 只记录已观察到的阶段名，原始响应、ETag、凭据、管理回执及现场错误留在管理员保护范围内。

## 隔离现场能力

现场私有 JSON 沿用 `isolated: true`、`servers.<stack>.head`、`servers.<stack>.deploymentReceipt`、正整数 `trialOwner` 和共同的 `storeId`。新增一个 `recoveryReferenceWitness` 段，由管理员按实际批准范围配置。

| 私有字段 | 要求 |
| --- | --- |
| `approvedCases` | 管理员已授权的隔离场景 ID。 |
| `executable` 与 `executableSha256` | 管理员保护的本地绝对可执行入口及固定 SHA-256。由入口内部持有隔离部署地址和凭据。 |
| `siteBinding` | 隔离试验场的非空绑定标识。 |
| `bindings` | `http`、`control`、`oracle`、`storage` 四个独立来源在本试验场的不同标识。Oracle 以独立只读观察查询已提交状态，存储以独立调用记录及对象观察确认实际效果。 |

入口进程从 stdin 接收一条 JSON，字段为 `run/trial/case/target/authority/heads/fixture/fixtureSha256/trialOwner/storeId/siteBinding`。管理员只对指定试验的临时会话、临时媒体和隔离命名空间执行已批准动作，并在私有审计中登记请求、提交或回滚结局、保留/清理措施。驱动通过 stdout 返回一个 JSON 对象，回显 `run/trial/case/target/heads/fixtureSha256/authority/siteBinding`，包含 `status: "observed"` 和有序 `phases`。能力缺失可返回 `status: "blocked"`。进程限时 300 秒，JSON 输出限制 1 MiB。

各阶段包含 `name`、`stack`、`witnesses`、`data`。阶段名称、顺序、栈和所需来源以模块里的 `phase` / `new_upload` 调用为准。每个来源回执含唯一 `id`、同一 `trial`、对应 `phase`、匹配现场配置的 `binding`。各检查函数定义 `data` 字段与类型。HTTP 回执给出实际状态、解析后的 v2 业务码和适用时的媒体 ID。精确时间取 Oracle UTC，允许 0 至 9 位小数，跨存储的先后顺序须由控制方将对象事件关联到该事务时间线。会话、资产和对象字段来自各自权威观察。`*Calls`、`*Keys` 和 `*Ids` 是同试验同阶段相应范围的完整清单，空值必须有采集回执。回执指纹使用冻结的 SHA-256，签名 URL、ETag 和生产数据无需进入模块。

## 覆盖表

| 场景 | 运行行 | 判定 | 当前现场依赖 |
| --- | --- | --- | --- |
| claim-race | 1 联合 | Go 暂停持有 claim，Rust 同回执 40901，Go 单行提交，Nuxt 同回执同 ID 且零 provider 调用，改回执 40901。 | BLOCKED，需 claim 屏障、Oracle 行与 provider 观察。 |
| uncertain-commit | 1 联合 | 两个新会话分别丢提交回执。区分实际提交/回滚，保留已验证原件和派生，Rust 复用同键且无额外创建/删除。 | BLOCKED，需精确 commit 故障和两种结局见证。 |
| expired-lease | 1 联合 | Rust 在 lease 到期后取得更高 epoch，Go 恢复时维持新认领且零发布/删除，Rust 只提交一行，删后 Nuxt 重放 40401 且无复活。 | BLOCKED，需两端屏障、Oracle 时钟与存储调用观察。 |
| lease-deadline-order | 1 联合 | open 在 expires_at 等点 40401，已 claim 的相同及已过期不同回执 40901，扫任务保留 verifying，Go/Rust 在 lease 等点仅单胜者，Nuxt 重放同 ID。 | BLOCKED，需精确 Oracle 时间、实扫及同点并发回执。 |
| orphan-promotion | 1 联合 | 创建后提交前崩溃。匹配对象由 Rust 验原件、两派生的键、字节、尺寸和元数据后复用，异源碰撞 50301。两支均零重写、零删、零新 ID。 | BLOCKED，需 create-only 屏障、外来源碰撞夹具和存储访问记录。 |
| references-and-cleanup | 3 逐栈 | 有引用的删除 40901 且零物理请求。解除引用后事务提交，受控存储失败留下对象，确认重试仅触及已证实的三类键。 | BLOCKED，需引用夹具、事务回执、故障及维护驱动。 |
| variant-alias-lock | 3 逐栈 | 每栈九种变体与前缀组合，实际锁住原媒体行，竞争删除 40901、持久 URL 归一到原件。含历史 cover/list 与三类拒绝对照。 | BLOCKED，需锁等待、持久化引用与零物理调用见证。 |

Rust `NEKOTRIBE_B13_DELETE_AUTHORITY` 属于产品 outbox 的历史归属与删除能力。该桥既不创建这里的 claim/commit 故障，也不提供测试用唤醒或时钟接口。产品桥说明已给 Go 作者，四项普通删除 outbox 验收继续由其维护。[Rust #183](https://github.com/Cthaat/NekoTribe/pull/183)

交付前只解析 Python 语法并静态核对入口、矩阵与既有 PNG。当前没有上述现场驱动及回执，11 个运行行留统一批次。