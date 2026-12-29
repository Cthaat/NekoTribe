# D5 可观测性基线

[抓取示例](prometheus.example.yml) · [告警规则](alerts.yml) · [Grafana 面板](grafana-dashboard.json) · [跨端向量](trace-vectors.json) · [版本矩阵](../operations/release-compatibility-matrix.md) · [恢复手册](../operations/dr-recovery-runbook.md)

## 接入

1. 将抓取配置与 `alerts.yml` 放在同一目录。按环境使用独立 Prometheus 或独立查询范围，以免同名 backend 跨环境聚合。替换所有示例地址，逐实例抓取，移除未部署的目标。每个目标保留单一 `backend` 值 `nuxt`、`go` 或 `rust`。不要轮询负载均衡 VIP 的进程计数器。
2. `nekotribe` 任务走私网 HTTPS。把服务端 `METRICS_TOKEN` 对应值只读挂载至示例的 `credentials_file`，仅抓取端可读。未配置服务端令牌时 `GET /metrics` 返回 404，鉴权失败返回 401。不同凭据需拆分任务并同步调整查询。不要公开指标、探针或管理端口。
3. 按 [Prometheus 多目标探测指南](https://prometheus.io/docs/guides/multi-target-exporter/) 在内网准备 Blackbox Exporter，核对 `http_2xx` 与 `tcp_connect` 模块、目标白名单和 TLS 信任链。`/api/ready` 返回 JSON，由 HTTP 探针判断成功，勿向探针转发抓取令牌。`up` 表示抓取成功，`probe_success` 表示探测成功。将 Redis 探针指向实际端口。TCP 成功仍需结合应用 PING 与缓存降级排查。
4. 导入仪表盘，选择 Prometheus 数据源及 Backend。`backend=~"$backend"` 支持多选和全部三端。按部署配置 Alertmanager 路由，保留告警名、backend、instance 和 severity。接收通道、门限和告警恢复通知须在隔离环境验证。
5. 仅给实际负责心跳且已接线的目标设置 `workers: enabled`。按 worker 持续上报时间戳并同步主机时钟。监控覆盖时间戳停滞、目标整组缺失及最近一小时内消失的单序列。新 worker 从未产生样本时，还需对照部署清单人工点验。下表待接线指标没有样本时显示 No data，不能据此判定健康。

## 指标与判读

已核对 [Nuxt 约定](../../specifications/requirements/observability.json) 和 [实现](../../server/utils/observability.ts)（33438fe6）、Go `internal/server/observability_metrics.go`（6d0ac7db）、Rust `src/observability.rs`（5f8f62da）。三端原生指标均带 `nekotribe_` 前缀。以下阈值为建议初值，观察真实流量后调整。

| 类别 | 原生指标（省略前缀）或外部探针 | 触发或说明 |
| --- | --- | --- |
| 就绪与抓取 | 外部 `probe_success`、Prometheus `up` | 连续 2 分钟失败，区分 ready、Redis 端口和指标端点 |
| HTTP | `http_requests_total`、`http_request_duration_seconds_bucket` | 5 分钟速率中 5xx 超 1% 或 P95 超 1 秒，持续 5 分钟。零流量无有效比例 |
| Oracle | `oracle_pool_connections` | 使用中且空闲为零持续 3 分钟。现有指标无池上限、等待或超时计数，需核对驱动超时日志及 ready 结果 |
| Redis | `redis_operations_total` | 端口失败或近 5 分钟有 degraded 读取，持续 2 分钟。未配置也可能降级 |
| AI | `ai_requests_total`、`ai_quota_rejections_total`、`ai_request_duration_seconds_bucket` | 10 分钟 failure 扣除配额拒绝后除以非取消请求，超过 10% 持续 5 分钟。含本地错误，无法单独归因上游。面板另列 P95 和配额 |
| WebSocket | `websocket_connections`、`websocket_channels` | 面板汇总各实例，本地频道计数跨实例可能重复 |

**D5 待接线契约**。以下八个名字不加前缀，当前基线没有这些生产者。累计计数器按进程只计一次，启动时初始化为零。共享队列快照用各副本最大值，若改用分片队列需重新定义聚合。

| 指标 | 类型与语义 | 告警 |
| --- | --- | --- |
| `export_jobs_failed_total` / `export_jobs_pending` | 永久失败 counter / 待处理 gauge | 10 分钟至少 3 次或积压超过 100 持续 10 分钟 |
| `knowledge_index_outbox_dead_total` / `knowledge_index_sync_lag_ms` | 新死信 counter / 最老未同步项滞后毫秒 gauge，无积压为 0 | 10 分钟有死信或滞后超过 30 分钟持续 5 分钟 |
| `push_delivery_outbox_backlog` / `push_delivery_dead_total` | 待处理 gauge / 永久失败 counter，约定有限 `reason="410"` 或 `"other"`，无端点标签 | 积压超过 500 持续 10 分钟、10 分钟有死信或 410 至少 10 次。缺少 reason 时仅总死信规则有效 |
| `worker_heartbeat_timestamp_seconds` / `media_delete_outbox_backlog` | 按有限 `worker` 名的 Unix 秒 gauge / 待删除 gauge | 心跳落后超过 120 秒或缺失持续 2 分钟，删除积压超过 100 持续 10 分钟 |

## 追踪与离线校验

Nuxt HTTP 已接入[追踪中间件](../../server/middleware/00-trace-context.ts)和[公共库](../../server/utils/trace-context.ts)。Nitro 的 [request 钩子](../../server/plugins/03-log.ts)在中间件之前初始化追踪，覆盖提前结束的 CORS 预检。同一 H3 事件复用同一份标识，`event.context` 提供 `traceId`、`spanId`、`traceparent`、`requestId`。正常响应和错误响应均回传 `traceparent` 与 `X-Request-Id`。

按 [W3C v00](https://www.w3.org/TR/trace-context/) 严格检查小写十六进制。合法时沿用 trace ID 和 flags 并新建非零 span。缺失、重复、全零 ID 或畸形时创建新链路。向量中 `traceId: null` 要求重新生成，`parentSpanId: null` 表示无父级。请求 ID 独立校验，缺失、重复或非法时换 UUID v4。

按响应 `traceparent` 的第二段（32 位十六进制）查 `http:request`、`http:response`、[错误日志](../../server/plugins/04-global-hooks.ts)和 [`ai.run` 审计](../../server/services/ai/run-audit.ts)中的 `trace_id`，再用 `request_id` 区分同一链路中的请求。访问日志不输出自由填写的 User-Agent、客户端元数据或请求正文。网关需保留这两个请求头和响应头，关联时只取规范化标识。Nginx 日志配置与浏览器跨域头策略本次未改，端到端转发待验证。Go（6d0ac7db）和 Rust（5f8f62da）基线仅确认请求 ID 关联，W3C 接线待核验。

只有库返回的上下文可传入输出函数。请求 ID 只放不含业务内容的关联标识，外部不可信来源可在入口重新生成。日志附加字段仅接受契约内 method、整数 status、非负有限 duration_ms。禁止记录 Token、Cookie、密钥、推送端点、私信正文、群文档原文或原始请求对象。切勿把这些内容或关联 ID 用作指标标签。

在仓库根目录使用锁文件依赖执行 `node --experimental-transform-types --test tests/trace-context.test.mjs tests/trace-middleware.test.mjs tests/observability-rules.test.mjs`。测试以离线 H3 请求核对响应头、并发隔离、错误及审计关联，并解析 JSON/YAML，检查结构、向量、查询中的指标全集和限定表达式格式。完整 PromQL 语义、实际采样、Grafana 导入和通知链路待隔离验收。
