# B1.3 认证、权限、限流与就绪验收

由契约作者在唯一入口 `run-b13.py` 旁集成 `access_media.py`。向该模块的 `CASES` 分派 5 个 `each` ID，每项分别在 Nuxt、Go、Rust 调用 `observe(site, heads, case, target, trace, run=run, trial=trial)`。复用 `cross_read.Blocked`、`Mismatch`、`origin`、`require` 和现有 Playwright APIRequestContext、`black.png`。没有独立执行入口。契约由批量入口按冻结输入读入。固定依赖摘要在 [access-media-coverage.json](access-media-coverage.json)。批量编排可将 module SHA-256 纳入发布清单，复读后记录 15 行。

| ID | 每栈必须观察 | 独立见证缺口 |
|---|---|---|
| authentication | 两路 POST 各以匿名、已撤销凭据、有效但账号禁止的凭据提交正常 JSON。依次核对 40101、40101、40301 和请求零业务写、零存储调用。 | 确认凭据实际撤销，禁止账号的凭据仍有效，三个请求分类在真实策略链中生效。 |
| owner-and-expiry | 同一个 A 的 open S3 MPU 使用相同正确收据，B 冒用、A 探测不存在的 v4、准确到期时 A 尝试 complete。三个均为 40401 且零 provider 读写。 | 其他身份探测时确实未过期，数据库记录了不存在的生成 UUID，时钟命中 `dbNowMinusExpiresUs=0`。 |
| private-bind | 私密 post/chat 分别用普通 complete 发布原图；验证投影、无衍生、原始字节和 MIME；用普通发帖/发频道消息绑定。按 owner、能看绑定资源的 reader、无权 outsider，分别观察未绑、绑定、撤权后三阶段的 GET、HEAD、Range。 | Oracle 关联已提交及保留，实际私有物理对象，拒绝的请求零 provider 读取。用群移除撤销 chat、再以账号拉黑撤销 post；先覆盖 chat，避免拉黑干扰起始状态。 |
| rate-limit | init 和 complete 各一次，校验 Transfer 42901 完整封套，四个十进制头正好对应同一次 Redis 判定且无业务调度、存储调用与副作用。 | 专用隔离入口 IP、真实共享 Redis 窗口、阈值与毫秒判定；先用现有常规准入夹具耗尽配额。 |
| readiness | 各自在缺会话表、缺可空列、到期索引不兼容、缺私密 T19 发实际 init，要求 50301、零请求 DDL/写入/存储。由显式管理员 CLI 正常修复并执行两次，保留历史每步 checksum，复跑实际 init 返回有效 S3 计划。 | 同一缺陷 schema 上的审计、管理员 CLI 两次真实回执、第二次零新增及目录兼容；恢复后本次新 open MPU 可由预置隔离生命周期清理。 |

### 现场接面

- 复用原私有 `servers.<stack>.{head,api,ownerToken,deploymentReceipt}` 和 `isolated:true`。各栈真实隔离 HTTPS 制品身份必须能由现场方核对。`site.accessMedia` 另提供 `fixtureCommand`（现有现场准备器的绝对路径 argv）、`auditDir`（独立只读观察回执的绝对目录），以及 `cases.<stack>.<case>` 中的隔离材料。配置、私密上传 ID、收据、凭据、Redis 键/IP、DB 连接和原始响应留在服务器。
- `cases.<stack>.<case>.tokens` 使用实际 bearer，`authentication` 提供 revoked 和 prohibited，`owner-and-expiry` 提供 other，`private-bind` 提供 reader、outsider。该项另提供 readerUserId、groupId、channelId 和 disposableWrites:true，A 是该隔离群有权限的发布者和管理者。每个 HTTP 试探使用新的请求上下文，匿名请求无认证头或历史 cookie。
- 各负向 complete 使用 `uploads.<case>` 下的 uploadId 与 parts。私密项用 `uploads.chat`、`uploads.post`，预先以正常 init 和分片 PUT 准备两份真实 open MPU，内容须与批量入口旁固定 `black.png` 一致。负向项用已正确收据的有效会话。配置中的 parts 只含有序 part_number、带双引号的 etag；模块只把它们发回同源应用 complete。准备器应在 preflight 核查各场景的专属资源、读写能力和清理责任。没有写重试。
- 准备器接收一条 JSON，对应 run、trial、case、target、head、ref、phase、params。返回可用时，stdout 为同样的绑定字段（省略 params）和 `available:true`。ref 是 UUIDv4。按 trial/ref 幂等拒绝重复管理员或配置动作。preflight 和场景的 ready 阶段只确认已有种子和采集能力；`arm-db-equality` 仅在该请求的 Oracle 授权查找命中原 expires_at；`arm-transfer-quota` 安排下一实际请求被专用 Transfer 窗口拒绝。readiness 的 `prepare-readiness` / `apply-readiness-first` / `apply-readiness-second` 使用同一隔离 schema 和相同 fault，按正常管理员入口执行。对于迁移 CLI 不能自行接管的既有不兼容对象，应由隔离 DBA 先处理该对象并保留现场审计，再显式执行两次 CLI；禁止请求内 DDL、覆盖历史 checksum 或拿另一个 schema 的成功回执拼接。
- 观察器独立写 `<ref>.<phase>.json`，同一绑定字段及 `facts`，HTTP 阶段统一文件后缀 `.request.json`，按透传的 X-Request-ID、X-B13-Run、X-B13-Trial 与候选制品归属匹配。阶段字段和预期见模块中的 `fixture` / `record`。配额记录真实 limit 与 remainingMsAtDecision，迁移回执给各步的 `ledger` 映射（step→checksum）以逐步比较。应用与 DBA 观察进程只写已实际测得的数据。准备器 stdout 自身不能作为证据。请求 ID、阶段、摘要和有限的脱敏测量保留在批量 trace。
- 环境没有可用桥、未能捕获同一 HTTP 请求、缺精确时钟或管理员记录、依赖或证据未配齐时，该行保留 BLOCKED。实际观察到与契约不符时记 FAIL。有副作用的场景试验中断后，先按原试验对账再由现场方安排隔离重置。草稿阶段只验证代码和依赖，十五行均未执行。
