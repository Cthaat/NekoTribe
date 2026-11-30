# B2.2 发布观察

发布组入口为 Node 22 `b22-rollout.mjs`。唯一 runner 按栈发起 `rollout-durable-witness` 的试次。现场配置受保护的绝对目录 `rollout.witnessDir`。获准的部署方可配置绝对可执行文件 `rollout.collector` 和原字节 SHA-256 `rollout.collectorSha256`。适配器验证摘要后以 stdin 交一次完整试次，由该程序协调各独立观察方在该目录以 `<trial>.<source>.json` 原子写入回执。程序退回后读已完成的来源。未配置或没有确证回执的来源按缺项处理。

私有文件包含 `protocol: "b22-rollout-witness/1"`、`request` 原试次、`source`、`binding`、`receipt`、`startedAt`、`finishedAt`、`complete`、`values`。时间为 UTC ISO 字符串，值只能是实际观察所得的布尔量或两个整数。独立回执记录原操作与结果并保留分类证据。当缺文件或缺某个测量时省略该来源或字段。

| 来源 | 独立证据 |
| --- | --- |
| git | 正式四树和启用组合的实际 OpenAPI 计数、同字节镜像，以及对应 Git SHA、tree、输入清单。 |
| nitro | 用候选原配置发现默认及启用注册，核三条 GET、原 POST 方法/路径/handler/blob 和路由负例。 |
| native-route | 当前候选的实际路由与请求分发、默认关闭、显式启用及原 POST 的线程拒绝形状。 |
| deployment | 仍接流量的各实例发布记录、旧写端清退和获准写入启用顺序。 |
| oracle-dictionary | 独立已迁移、部分与漂移对照，核索引、约束、账本、时基和零请求 DDL。 |
| migration | 权威并集原校验和、实际账本总数和第二次显式迁移应用数。 |
| redis-durability | Lua 字节、同槽、时间来源、待确认保持、重启或切换后恢复及共用 ACK。 |

正式 Gitleaks 原作业结果与候选范围的脱敏逐项差集作为发布附页保留。现场生产者、最终版本和作业结果留整棒。
