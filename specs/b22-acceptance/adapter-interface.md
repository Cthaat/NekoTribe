# B2.2 唯一入口与模块接口

模块按固定向量 ID 接入 `run-b22.py`。唯一 runner、共享清单、权威 POST、四树启用发现和发布证据由共享契约单写者维护。模块代码仅写本组目录。

| 组 | 唯一归属 | 向量 |
| --- | --- | --- |
| search | Web 原会话 | mixed-sources-stable-page、literal-filters-unicode、current-membership-window、historical-clock-provenance、search-zero-business-writes、bad-auth-query-rate |
| thread | Flutter 原会话 | thread-root-first-and-next、thread-hidden-root-and-target、thread-create-rollback、forward-projection、thread-schema-partial |
| call | Go 原会话 | participant-call-history、terminal-mapping-and-order、terminal-replay-unknown-commit、call-retention-and-revocation、call-readiness-zero-and-rate |
| rollout | 共享契约单写者 | rollout-durable-witness |

Web 另提供跨栈续页的可复用函数。输入为 producer 的原响应、producer/consumer 的调度身份、同一试次以及请求 ID，不转换或重造游标。线程续页由 Flutter 的 thread 向量消费该函数，通话续页由 call 向量消费，均由原向量所有者汇报。跨栈终态传递归 call，和 HTTP 续页分开。

## 进出程约定

使用标准输入输出的一次性 Python 或 Node CLI。stdin 为单个 JSON，字段沿 B2.1 的观察信封。

```text
protocol=b22-observation/1
run trial group case target authority heads vectorSha256 openedAt
siteBinding deploymentReceipts sourceBindings measurements
```

target 为 nuxt/go/rust 或 `producer->consumer`，方向是业务写入、游标产生或终态产生的实际顺序。heads 的值是该试次使用的候选提交。deploymentReceipts 从隔离制品绑定而来。sourceBindings 只列已配置的独立来源。measurements 是 `[{source,key}]`，由 runner 从覆盖表生成，不向 adapter 传预期答案。私有配置路径仅通过 `B22_SITE_FILE` 提供，manifest 路径通过 `B22_CANDIDATES_FILE` 提供。固定输入目录分别用 `B22_AUTHORITY_TREE`、`B22_FORMAL_TREES`、`B22_CANDIDATE_TREES` 提供。

stdout 为单个 JSON。binding 完整回显请求，status 为 observed 或 blocked。observed 的 evidence 按来源为对象。每项为 `{binding,trial,complete,receipt,startedAt,finishedAt,values}`，values 的键取调用列出的 measurement key。runner 只请求已绑定来源的测量，同时仍对照整行覆盖表登记缺项。未实际观察时省略相应来源或字段。receipt 是不含账号、地址、内容和请求凭据的私有日志索引。缺少现场配置或采集能力时返回 blocked，或保留已有 evidence 用于部分回执。进程退出码 0 表示成功交付 JSON，结果由 runner 评定。日志和错误详情留私有现场，stdout 不带多余文本。

## 证据边界与交回内容

search 与 thread 模块可自行发起真实隔离 HTTP/WS 业务操作。部署、获权历史、Redis 故障、Oracle SCN/审计/管理擦除来自独立的部署或 DBA witness。前端、静态夹具、模拟值和同机 Redis 回环不得冒充其余证据。每个 adapter 只测其所属 ID，可调用只读测量函数；对同一 trial 的管理动作执行一次并以独立回执核对。

各模块交付独立目录 `drivers/search`、`drivers/thread` 或 `drivers/call`，附相对入口、runtime、每文件 SHA-256、场景与测量键覆盖、所需私有配置/见证和缺失项。测试由最终统一交接调用。
