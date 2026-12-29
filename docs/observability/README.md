# D5 可观测性基线

[抓取示例](prometheus.example.yml) · [告警规则](alerts.yml) · [Grafana 面板](grafana-dashboard.json) · [跨端向量](trace-vectors.json) · [版本矩阵](../operations/release-compatibility-matrix.md) · [恢复手册](../operations/dr-recovery-runbook.md)

## 接入

1. 将抓取配置与 `alerts.yml` 放在同一目录。按环境使用独立 Prometheus 或独立查询范围，以免同名 backend 跨环境聚合。替换所有示例地址，逐实例抓取，移除未部署的目标。每个目标保留单一 `backend` 值 `nuxt`、`go` 或 `rust`。不要轮询负载均衡 VIP 的进程计数器。
2. `nekotribe` 任务走私网 HTTPS。把服务端 `METRICS_TOKEN` 对应值只读挂载至示例的 `credentials_file`，仅抓取端可读。未配置服务端令牌时 `GET /metrics` 返回 404，鉴权失败返回 401。不同凭据需拆分任务并同步调整查询。不要公开指标、探针或管理端口。
3. 按 [Prometheus 多目标探测指南](https://prometheus.io/docs/guides/multi-target-exporter/) 在内网准备 Blackbox Exporter，核对 `http_2xx` 与 `tcp_connect` 模块、目标白名单和 TLS 信任链。`/api/ready` 返回 JSON，由 HTTP 探针判断成功，勿向探针转发抓取令牌。`up` 表示抓取成功，`probe_success` 表示探测成功。将 Redis 探针指向实际端口。TCP 成功仍需结合应用 PING 与缓存降级排查。
4. 导入仪表盘，选择 Prometheus 数据源及 Backend。`backend=~"$backend"` 支持多选和全部三端。按部署配置 Alertmanager 路由，保留告警名、backend、instance 和 severity。接收通道、门限和告警恢复通知须在隔离环境验证。
5. 仅给独立 Go maintenance-worker 设置 `workers: enabled`，API 与其他目标保留 disabled。设置 `NEKO_MAINTENANCE_HTTP_ADDR` 后通过私网 TLS 代理抓取 worker 的 `/metrics`，沿用 `job="nekotribe"`、`backend="go"` 并保留不同的 instance。普通 Go API 也可能返回零值心跳。核对主机时钟及部署清单，新目标从未产生样本时需要人工点验。

## 指标与判读

原生指标按 [三端约定](../../specifications/requirements/observability.json)和 [Nuxt 实现](../../server/utils/observability.ts)列出。直方图查询使用桶。告警门限为建议初值，按实际负载调整。

| 类别 | 查询指标 | 触发或说明 |
| --- | --- | --- |
| 就绪与抓取 | 外部 `probe_success`、Prometheus `up` | 连续 2 分钟失败，区分 ready、Redis 端口和指标端点 |
| HTTP | `nekotribe_http_requests_total`、`nekotribe_http_request_duration_seconds_bucket` | 5 分钟速率中 5xx 超 1% 或 P95 超 1 秒，持续 5 分钟。零流量无有效比例 |
| Oracle | `nekotribe_oracle_pool_connections` | 使用中且空闲为零持续 3 分钟。结合驱动超时日志及 ready 结果排查 |
| Redis | `nekotribe_redis_operations_total` | 端口失败或近 5 分钟有 degraded 读取，持续 2 分钟。未配置也可能降级 |
| AI | `nekotribe_ai_requests_total`、`nekotribe_ai_quota_rejections_total`、`nekotribe_ai_request_duration_seconds_bucket` | 10 分钟 failure 扣除配额拒绝后除以非取消请求，超过 10% 持续 5 分钟。面板另列 P95 和配额 |
| WebSocket | `nekotribe_websocket_connections`、`nekotribe_websocket_channels` | 面板汇总各实例，本地频道计数跨实例可能重复 |

### 后台任务

进程计数器按实例计算增量后求和。每个进程只抓取一次。共享 Oracle 队列快照取副本最大值。No data 或 NaN 需检查采集和数据库，不能判为零积压。

| 生产端 | 查询指标 | 语义与告警 |
| --- | --- | --- |
| D1 Go | `export_jobs_failed_total`、`export_jobs_pending` | 终态失败计数器 10 分钟至少 3 次，或未过期 pending 存量超过 100 持续 10 分钟 |
| D1 Go | `worker_heartbeat_timestamp_seconds` | Unix 秒，按 instance 检查心跳落后超过 120 秒或缺失持续 2 分钟 |
| D1 Go | `media_delete_outbox_backlog`、`multipart_expired_cleaned_total` | pending、claimed、held 删除积压超过 100 持续 10 分钟。面板另列过期分片清理增量 |
| D2 索引 | `knowledge_index_outbox_backlog`、`knowledge_index_sync_lag_ms` | pending 和 claimed 总数及最老事件等待毫秒，无积压为 0。延迟超过 30 分钟持续 5 分钟告警 |
| D2 索引 | `knowledge_index_outbox_dead_total` | 当前 dead 行数，重放后可降低，按存量大于 0 持续 1 分钟告警 |
| D3 Go | `push_delivery_outbox_backlog`、`push_delivery_dead_total` | pending 和 claimed 总数超过 500 持续 10 分钟，或 10 分钟内新增死信。死信计数器无 reason 标签 |
| D3 Go | `push_delivery_gone_cleaned_total` | 10 分钟内清理至少 10 个失效订阅，含 404 和 410 等清理结果 |
| D3 Go | `push_delivery_sent_total`、`push_delivery_retried_total`、`push_delivery_dropped_total` | 面板显示成功、重试、丢弃增量。仅丢弃按 reason 区分 unconfigured 和 other |

已核对 Go `ad88eda3` 的 maintenance_metrics.go 和 `108c6b06` 的 PushDeliveryWorker.RenderMetrics。D3 需把渲染结果接入抓取端点。[D2 同步程序](../../scripts/knowledge-index/outbox-sync.mjs)在每轮成功的 JSON 输出中提供 prometheus 字段，[存量查询](../../scripts/knowledge-index/outbox-oracle.mjs)直接读 Oracle。采集器需提取该字段并通过独立内网端点提供最新样本，采集失败时停止发布旧值。D2、D3 目标沿用同一 job，backend 分别为 nuxt、go。抓取示例仅含 API，部署时另加 worker 目标。

D4 的五档 Redis 故障计数保留在进程及 `rate-limit` 警告日志中。D5 用 trace_id 和 request_id 关联日志。两者均不新增 Prometheus 标签。

## 追踪与离线校验

Nuxt HTTP 已接入[追踪中间件](../../server/middleware/00-trace-context.ts)和[公共库](../../server/utils/trace-context.ts)。Nitro 的 [request 钩子](../../server/plugins/03-log.ts)在中间件之前初始化追踪，覆盖提前结束的 CORS 预检。同一 H3 事件复用同一份标识，`event.context` 提供 `traceId`、`spanId`、`traceparent`、`requestId`。正常响应和错误响应均回传 `traceparent` 与 `X-Request-Id`。

按 [W3C v00](https://www.w3.org/TR/trace-context/) 严格检查小写十六进制。合法时沿用 trace ID 和 flags 并新建非零 span。缺失、重复、全零 ID 或畸形时创建新链路。向量中 `traceId: null` 要求重新生成，`parentSpanId: null` 表示无父级。请求 ID 独立校验，缺失、重复或非法时换 UUID v4。

按响应 `traceparent` 的第二段（32 位十六进制）查 `http:request`、`http:response`、[错误日志](../../server/plugins/04-global-hooks.ts)和 [`ai.run` 审计](../../server/services/ai/run-audit.ts)中的 `trace_id`，再用 `request_id` 区分同一链路中的请求。访问日志不输出自由填写的 User-Agent、客户端元数据或请求正文。[网关模板](../../nginx/gateway.conf.template)转发两个请求头。Go `7961acb8` 和 Rust `9b967eac` 含 traceparent 处理。实际代理转发、跨域读取和跨端关联仍需隔离验证。

只有库返回的上下文可传入输出函数。请求 ID 只放不含业务内容的关联标识，外部不可信来源可在入口重新生成。日志附加字段仅接受契约内 method、整数 status、非负有限 duration_ms。禁止记录 Token、Cookie、密钥、推送端点、私信正文、群文档原文或原始请求对象。切勿把这些内容或关联 ID 用作指标标签。

在仓库根目录使用锁文件依赖执行 `node --experimental-transform-types --test tests/trace-context.test.mjs tests/trace-middleware.test.mjs tests/observability-rules.test.mjs`。测试以离线 H3 请求核对响应头、并发隔离、错误及审计关联，并解析 JSON/YAML，检查结构、向量、查询中的指标全集和限定表达式格式。完整 PromQL 语义、实际采样、Grafana 导入和通知链路待隔离验收。
