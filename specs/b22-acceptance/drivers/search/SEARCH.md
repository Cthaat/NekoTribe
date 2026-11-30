# #199 R5 搜索验收驱动

Node.js 22，入口 `b22-search.mjs`，Git 模式 100755。由唯一 runner 以 `b22-observation/1` 调用。输入一条 JSON，stdout 一条 JSON，退出 0 表示交付协议结果。六个 search ID 的 `measurements` 由总入口提供。三栈各可独立测六项，`mixed-sources-stable-page` 另支持 `producer->consumer`。有向行第一请求在 producer，第二请求消费其原始三元组。B2.1 的 `backend-io.mjs` 逐字节复用，SHA-256 为 `8996eeac82e0d204aad6ddc22853765901491dd5dad30a44e53f5d66c3901866`。

| 向量 | 实际 HTTP 字段 | 独立证据 |
|---|---|---|
| mixed-sources-stable-page | `keysByPage`、`lastNextBefore`、`hasNextByPage`。核验 FF6 等时、类型位次、每页形状与完整续页。 | `oracle-fixture.sameAuthorizedFixture` 须关联两请求，含同一用户/Oracle、四条可见记录与隐藏/已删哨兵。 |
| literal-filters-unicode | `literalAndRangeMatches`、`byteLimitAndInvalidInputs`。字面三字符、Unicode、FF6 边界、显式偏移、sender 和范围的交集、400/401 字节及非法日期。 | `oracle-fixture.literalAndTimestampControls` 证明实际种子含近似项、首尾边界、发送人对照，并从独立数据回读得到私有比较项。 |
| current-membership-window | `grantAndDirectMatrix`。逐一读取公开/私密非成员、等待审批、等点、持续禁言、退出/重加、解封、ACL 复授、旧根、缺证失败；双身份私信归档、禁陌生发信、全局软删及双方阻断对照。 | `oracle-fixture.grantStateTransitions`、`grant-history.effectiveGrantLinked`、`clock.grantBoundaryLinked` 关联本次状态、实际成员行及精确授权时间。 |
| historical-clock-provenance | `utcAndMissingSourceMatrix`。双 Oracle 查询会话时区各读取 20+1 并对照精确 FF6，读取含歧义源失败、独立有证源通过、原频道和私信过滤对照。 | `oracle-fixture.separateHistoricalSources`、`clock.threeWriterClocksAndDestinations`，含频道/成员宿主历史与私信写会话两种来源、历史时段、本轮 DST 折叠及实际查询会话时区。 |
| search-zero-business-writes | `twoSourcesAndNextPage`。仅发送新搜索 GET，不传旧 `mark_read`，关联两页原请求。 | `oracle-scn.singleReadSnapshot` 表示每个 GET 内部授权、两源和构页共用快照，允许两页间重核。 `oracle-audit.businessDml`、`requestDdl`、`authTouchSeparated` 须同时关联两次搜索 GET。 |
| bad-auth-query-rate | `authQueryAndCacheEnvelope`、`rateCode`、`requiredRateHeaders`。匿名、真实撤销会话、非法 query、合法空集、42901、四头及私有缓存。 | `rate-control.readTierSaturated` 须指向该 429 请求，并核对实际 read 桶、上限与 Redis 报告的剩余毫秒。 |

部分测量不齐时省略对应值。私有 `search-http-<trial>.json` 保存具体子项的 BLOCKED 和已观察的对照状态，及完整请求 UUID、时间和状态。固定期望由总入口比较。共享回执仅使用允许的字段、冻结场景中的种子标签、数值和不透明审计索引。

## 私有站点字段

- `B22_SITE_FILE`、`B22_CANDIDATES_FILE` 由总入口提供。原有 `isolated:true`、`binding`、`sourceBindings`、`deployments.<stack>.{head,tree,receipt}` 继续使用。各栈补充同一已登记制品的 `origin`，仅可用经过现场确认的隔离 HTTP(S) origin。每栈 head/tree 对比候选清单。
- `search.receiptDir` 是私有、已存在、可写的绝对目录。试次按 run+lease 排重，保留一次性 claim 供中止后按原动作对账。`search.auditDir` 是独立观察进程写入的绝对目录。`search.controller.{executable,sha256}` 指向已有隔离控制器与固定文件摘要。普通读可在仅具备已准备租约时独立观察。确需控制的子项缺控制器则记录 BLOCKED。
- `search.fixtures.<case>.<target>` 提供每格独占 `lease`、`disposable:true`、`actors.owner.{userId,tokenEnv}`。B1.2 传输约束 tokenEnv 使用 `B12_` 前缀。复授双账号补 `actors.peer`，认证探测补实际撤销的 `actors.revoked`。两个方向使用同一个 owner，正常 `/api/v2/users/me` 在实际栈核对。频道/私信/线程需要 `channelId`、`conversationId`、`rootId`。 `q` 是已播种的私有搜索词。历史缺证用 `ambiguousScope` 指定 channel 或 direct。
- `probes.<步骤>` 对 `matchSeed` 对照提供 `query`（只使用 q、scope、sender_id、start_at、end_at、limit）和 `rows`（有序的 `[kind:id, UTC FF6]`，由隔离种子预先回读确定）。`utc-bounds` 与 `offset-bounds` 绑定同一实例范围，`sender-and-range` 绑定精确发送人。 `clock-session-a/b` 各有 21 项。legacy 步骤提供 `query.q` 及 `messageIds`。三个 `*-old-root` 子项提供早于当前获权的 `rootId`。具体阶段名在 `search-cases.mjs`。
- 控制器 stdin 为 `{binding}`。binding 含原 runner 请求、trees、lease、phase、action UUID、details、已观察 requests。返回 `{binding,available:true}`。begin 对齐孤立租约，arm 按 details.step、details.request 和 stack/actor 安排下一实际请求，seal 绑定所有证据。控制动作执行一次，由场内已有管理员入口实施。每次发出的搜索 HTTP 复用传输的 X-Request-ID、X-B12-Run/Case/Target/Step，Step 以 b22- 开头。关联 ID 由现场从实际请求核实。
- 独立观测写 `auditDir/<trial>.<source>.json`。结构为 `{context,evidence,measurementRequests}`。context 与 seal binding 完全相同。evidence 沿用主协议时间窗、来源 binding 和独立 receipt。measurementRequests 是 key 到实际 HTTP 请求 UUID 数组的映射，不能引用其他试次或只有准备器回执的动作。零写与 SCN 键必须覆盖两次搜索，rate-control 必须指向实际限流 GET。各独立键的最低请求覆盖见 witness-steps.mjs。其余来源逐个子项从真实部署、Oracle 和时钟观测生成。

## 共用续页函数

`continue-page.mjs` 导出 `continuePage(kind, context, original, send)`，kind 支持 search、thread、call。context 需要 run、trial、target（`producer->consumer`）、heads、deploymentReceipts、actor。original 与 send 的结果含 run、trial、stack、head、deploymentReceipt、actor、request（真实 UUID）、status、json。send 接收冻结的原游标字段，调用者用同一认证角色与原查询加上游标发一次正常 GET。三个搜索键、两个线程键或两个通话键按原值传递，FF6 字符串和 UUID 不经过时间转换。producer 返回缺页或非法游标时抛 `CursorMismatch`，试次或制品错配抛 `TypeError`。函数返回实际消费回执，调用者按自己的向量核对页数据及证据。线程和通话继续由各自的适配器负责。

本批交付只做静态核对，现场用例结果全部待测。
