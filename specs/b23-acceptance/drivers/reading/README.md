# B2.3 reading 观察驱动

Node 22，入口 `drivers/reading/b23-reading.mjs`。由现有 `run-b23.py` 调度，每进程一个 `b23-observation/1` 试次。初始交接树为 `8326e3b91bcfa0adbd1c10a1b53649ed781dbea3`，测量对照 #222 `ba6a9d744185644160f4591028cd5d1cf609d497` 的 R5 权威。入口复核调度清单、权威文件摘要、单向量摘要、栈 head/tree 和部署回执。普通请求复用 B2.2 的 `Observer` 及私有身份预检。随包 `drivers/shared/backend-io.mjs` 兼容原调用，增加两个按请求启用的能力，分别是传递试次头和返回原始响应体及头到达时刻。

| 场景 | HTTP/SSE 观察 | 独立信源 |
| --- | --- | --- |
| `post-summary-root-and-comments` | 合成回文及根帖加 20 条评论引用 | Oracle 限额前 ACL 和 FF6/ID 排序、DBA 浏览量、模型实际 UTF-8 前缀及字段 |
| `post-summary-unavailable-root` | 不存在、软删、阻止和私有根共用 40401，权限设施故障 50301 | 全时窗模型接收与 Redis 推理预留均为零 |
| `post-summary-json-sse` | 同身份同输入的 JSON、单一 done、q=0.0、头前 HTTP、心跳后一帧 failed；五个断开时序 | Oracle 撤权先于末次复核；控制屏障与 DBA 后继工作检测 |
| `post-summary-changed-dependency` | 前缀/后缀变化 40901、已证撤权 40401、证据失效 50301 | Redis 扣额、DBA 零历史、Oracle 完整版本及两次快照中的单条/总字节上限 |
| `channel-digest-current-grant` | 同身份待批、首次授权、撤后重授、私有角色撤销、阻止及隐藏根；旧 GET 前后对照 | Oracle 现权和范围、模型仅接收可见正文 |
| `channel-digest-window-and-limit` | 默认 20、显式排他页、最大 50、越界 51、外部/隐藏/不存在边界 | 同一 Oracle 快照中的 FF6/ID、DBA 无已读或 outbox DML、模型不收作者/引用/附件 |
| `channel-digest-unproved-or-revoked` | 早期时基不可证、根/边界/任一原来源丢权、授权代次变化 40901 后新请求、未变对照、身份失效、末次时基/现权不可证；旧 GET | Oracle 首末快照、模型早期零接收、各独立 cohort 的变更及交付屏障 |

## 现场私有配置

沿用 runner 的 `B23_SITE_FILE`。根对象需含 `isolated: true`、`binding`、`sourceBindings` 和 `deployments[stack]`。每个部署把 `origin` 与现有 `head/tree/receipt` 同时绑定。只为实际存在的独立观察配置 `http/oracle/model/redis/db-audit/control` 各自的 source binding。

`reading` 的字段如下。

- `enabled: true` 和 `captureDir`。后者为仅现场操作者可访问的已建绝对目录。runner 生成 run/trial。可在已知 run 时额外填写 `reading.run`。
- `fixtures[nuxt|go|rust][case]` 包含 `isolated: true`、`disposable: true`、唯一的单用 `lease`、`actors`、`steps` 及可选 `forbiddenMarkers`。同一 lease 首次登记后保留。下一次有独立数据、权限、模型预算和新 lease 才执行。
- `actors[alias]` 为 `{userId, tokenEnv}`，沿用 B2.2 的 `B12_*` 专用环境变量名。测试会话应仅访问所属隔离数据。
- `steps[label]` 至少含 `{id, actor, cohort}`。排他页带 `before`。成功摘要根据独立种子填写按契约顺序的 `refs: [{kind,id}]` 和合成模型 `text`。有效空结果用 `refs: []`。旧 GET 用同一固定列表的已知 `legacy` 响应封套。标签及各键要求的步骤见 `recipes.mjs`，同一对照或重发使用相同账号、资源、请求参数和 cohort。并发反例用彼此隔离的数据，范围变更只作用于指定 cohort。
- 有故障、权限变更或断开时序的步骤需 `control: {path,sha256}`，`path` 为经站点批准的 Node 模块绝对路径；独立信源配置 `evidenceDir` 为绝对目录。控制与读回采集协议见下节。

站点需提供三端固定部署、可预设回复的合成模型、独立 Oracle 权限与时钟、模型实际入口和出网计数、Redis 命令/配额与 DBA 审计、可按请求确认的隔离控制。预填预期文本或规范示例只能做 seed，不能用作接收/授权/零写证据。本包实现了 HTTP/SSE 采集、控制调用与回执验证。现场 Oracle、模型、Redis、DBA 采集器与实际控制桥须另由设施方提供。设施或采集桥缺失时，相关键保持 BLOCKED，仍返回已有 HTTP 及独立证据。三端产品实现的 R5 响应由其固定候选负责。

## 请求时序与信源对接

普通 HTTP/SSE 请求使用相同 run/trial、固定部署与已复核的会话。原始响应体、头、状态、帧类型和到达时刻存于 `captureDir/<trial>/<request>.body|.json`。记录均为现场私有，含资源 ID、正文或响应头。SSE 在读取流时分帧记录，超时、受控断开和正常 EOF 分开。统计的时间点取自 adapter 进程；控制端时间应在同一时基上。有 Oracle SCN 的因果关系另由独立采集器证明。只有封套、布尔值、来源绑定与短回执送给 runner。

控制模块 stdin 为单条 `{protocol:"b23-reading-private/1",binding:<runner request>,lease,operation,siteRequest,at?}`，stdout 为 `{binding:<完整回显的控制入参>,confirmed:true,receipt,observedAt,effectiveAt?}`，时间用 UTC ISO 8601。每次调用会结束进程；现场状态按 run/trial/request 持久关联。

- `arm` 在发起请求前建立该阶段所需的防线或试次隔离故障。请求 ID 和 cohort 已分配。对于 `grant-before-request`、`regrant-before-request`、`remove-private-role-before-request`、`authority-unavailable`、`unproved-before-inference` 和两个 `post-overflow-first-*`，需在发起业务请求前实现设施变化。
- `settle` 确认同一个请求实际经过指定屏障，必须提供实际变化的 `effectiveAt`。在途变更须介于发起和响应头到达之间。源与末次 Oracle 证明不依赖这个时间窗口代替真实快照。
- `heartbeat` 收到第一条 SSE 心跳时调用。撤权提交的 `effectiveAt` 位于心跳与单一 failed 之间。没有调度屏障或授权变化回执时该相关测量不给成功证据。
- `disconnect` 确认指定的请求阶段实际到达后，adapter 断开请求。随后 `release` 解除同一个屏障，允许独立信源检查是否还发生后继工作。阶段为配额前、模型前、模型进行中、末次复核前、交付前。
- `seal` 可等待信源写完同试次证据文件。先读已落盘的 `seal.json` 获取 HTTP 回执与实际送达的 `requests`。每个信源单独写入 `evidenceDir/<trial>/<source>.json`。适配器不重发业务请求或控制变更。R5 `digest-fresh` 为契约要求的一次新请求，仅在同一身份/边界收到完整 40901 后发送。

独立文件使用 `{context,source,binding,trial,complete,receipt,startedAt,finishedAt,values,requestEvidence}`。其中 `context` 与 `captureDir/<trial>/context.json` 完全一致，`binding` 取本信源绑定。每个 `requestEvidence[key]` 用步骤名映射到 seal 的 `{request,sha256,complete,disconnected}` 原条目。窗口必须完整覆盖所引用的请求；取消成功必须引用真实的受控断开。对 true 提供该键的全部相应步骤，对 false 至少关联可证明反例的步骤。无可归属证据的键省略。各源应专门保存原始观察与证明材料，回执不得复用。Oracle 需首末快照、FF6 与 SCN/提交时序；模型需实收 UTF-8 输入与出网窗口；Redis/DBA 需具体连接、命令或资源审计；控制源需确证实际阶段和 cohort 变化。HTTP 结果不得填充这些独立事实。

此交接仅做静态核查，现场业务请求与验收由唯一入口调度。
