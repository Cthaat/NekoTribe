# 通话模块与现场见证

Go 原会话交付 `drivers/call`。统一入口发送 `b22-observation/1`，精确 ID 和测量键取 `coverage.json`。同一试次分别保留常规产品路径和独立见证。

| 向量 | 业务驱动 | 部署/DBA 见证 |
| --- | --- | --- |
| participant-call-history | 用真实双方连接、忙线/未准入对照和 `GET /api/v2/calls/history` 验本人方向、有效结果和字段投影。 | 绑定相同隔离会话、终态、未结束控制和持久行计数。 |
| terminal-mapping-and-order | 沿既有信令触发终态、ACCEPT 和 SDP ANSWER，使用 Web 只读续页函数跨栈传原游标。 | Redis TIME、原 deadline、实际扫尾、九字段与 Oracle 同终态的先后。 |
| terminal-replay-unknown-commit | 按方向分别登记生产者/消费端，真实连接尝试无资格动作并最终获取历史。 | 独立控制旧进程中止、占线转属、状态半缺、Oracle 提交丢答和 Redis ACK 丢答；见证 raw ACK 0/1/2、Redis 同槽、重启后耐久及 Oracle 先确证。 |
| call-retention-and-revocation | 原游标在失权后复用，分别看窗口前后和无权的响应。 | Oracle UTC 精确 90 天等点、硬删/重建、同一会话锁和抑制行、同事务批准后擦除与晚到事实。没有实际获批管理入口时，该项单独 BLOCKED。 |
| call-readiness-zero-and-rate | 默认 ICE/WS 对照，启用而不就绪的历史读，匿名/失权与限流信封。 | 部署条件、缺结构的隔离 schema、限流控制，按请求区分会话触达与业务 DML/DDL。 |

HTTP transport 参考 B2.1 `drivers/interop/backend-io.mjs`，现有 WebSocket 连接工具参考 B1.2 `drivers/backend/backend-ws.mjs`。B1.3 `normal-media-witness-integration.md` 的独立观察窗 `start`、`finish`、`cancel` 可复用其协议形态。通话特有信令动作以固定产品源码为准。外层请求由 runner 传 `B22_SITE_FILE` 与 `B22_CANDIDATES_FILE`。独立证据收据必须绑定 run、trial、head、部署回执、来源、观察窗和安全索引。

现场私有配置初稿在 `site.call` 下使用 `http`、`ws` 与 `witnesses`。witnesses 按覆盖表的证据来源键引用已部署的独立控制或只读采集能力。证明资源标识、资格、测量、Oracle 事务和 Redis 原始九字段只留现场。共享输出提供约定测量值和安全收据标识。最终采用的 executable、路径解释和凭据挂载由 Go adapter 交回声明，单入口从 manifest 校验模块文件摘要。
