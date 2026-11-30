# B2.2 call 五向量

唯一调用入口为 Node.js 22 的 `drivers/call/call-observe.mjs`，stdin/stdout 用 `b22-observation/1`。把本目录全部文件按清单原字节安装到 runner 的 `drivers/call`，在 `candidates.json` 登记 `{runtime:"node",entry:"call-observe.mjs",files:{...}}`。跨端游标还需要在相邻 `drivers/search/continue-page.mjs` 固定 Web bundle `ba06286` 的原版，缺它只阻塞相应续页。正常 WS 依赖冻结 Nuxt 候选树已有的 `ws`，通过 `B22_CANDIDATE_TREES/nuxt/package.json` 解析。安装或送跑由整棒负责。

`backend-io.mjs` 是 B2.1 已交付传输的原字节副本，SHA-256 为 `8996eeac82e0d204aad6ddc22853765901491dd5dAD30A44E53F5D66C3901866`（比较忽略字母大小写）。`call-ws.mjs` 沿 B1.2 的连接地址、认证、Origin、超时与载荷上限，增加按试次和信令类型采样。HTTP 通过原传输的 `X-Request-ID` 和 `X-B12-Step=<trial>.<step>` 关联。WS 使用 `X-Request-ID`、`X-Neko-B22-Trial` 及该试次生成的 call UUID。独立收据可用这些标识关联，不需要保留 SDP、ICE、令牌或原始消息在公开输出。

## 私有现场配置

通过 runner 的 `B22_SITE_FILE`、`B22_CANDIDATES_FILE` 提供。site 的 `isolated` 必须为 true，`binding`、候选 head/tree 和部署回执须与请求一致。示意结构如下，标识和环境变量由现场填入。

```json
{
  "call": {
    "http": {
      "receiptDir": "/protected/trial-receipts",
      "endpoints": {
        "go-main": {"backend":"go","head":"<fixed>","tree":"<fixed>","deploymentReceipt":"<receipt>","origin":"https://isolated.example/"}
      },
      "fixtures": {
        "go": {
          "participant-call-history": {
            "site":"go-main",
            "conversationId":123,
            "disposableWrites":true,
            "actors":{"a":{"userId":21,"tokenEnv":"B22_A"},"b":{"userId":22,"tokenEnv":"B22_B"},"outsider":{"userId":23,"tokenEnv":"B22_OUT"}},
            "revokedActor":"outsider",
            "refs":{"forbidden":["<uuid>"]}
          }
        }
      }
    },
    "witnesses": {
      "oracle-transaction":{"isolated":true,"binding":"<unique-source-binding>","executable":"/protected/b22-ora-collector"}
    }
  }
}
```

- 执行器验证 `GET /api/v2/users/me` 与 actor 绑定，所有信令使用专用可变更会话和隔离账号。存放收据的绝对目录由现场预创建并限制访问。HTTP/WS 的聚合值和安全索引进 runner，日志留该目录。已有局部观察也保留私有索引。
- `fixtures[target][case]` 各行独立。正常端点 role 为 `site`。跨栈用 `consumerSite`，必须绑定 target 的消费端。readiness 另需 `legacySite`、`incompleteSite`、`rateSite`，分别为开关关闭、缺结构和隔离限流的真实实例。三类实例各自经部署收据覆盖。
- 映射需 `refs.cursor` 预置至少两个同 UTC 微秒的 UUID，且测试账号第一页以这些记录开始。每个信令样本使用新 UUID。活跃截止需现场已设置有界观察窗，可设 `deadlineObserveMs`。默认等待活跃 Redis broker 状态。现场只有显式认可合法的本机隔离观察时可设该试次 `requireBroker:false`。
- 保留场景需 `refs.inside/at/outside`，并种出一页可续页数据。撤权观察由 Oracle 见证确认已经提交，适配器读取旧游标和全第一页。禁止用时钟推算替代 Oracle UTC 等点。readiness 的限流测量发一次正常读取，阈值状态由隔离见证准备。
- `site.call.ws` 预留为部署组的 WS 端点能力记录。本模块复用同源 HTTP fixture 的派工身份和真实 `/_ws` 入口。实际连通与 broker 用 WS 观察。端点无需额外录入另一个 origin。

## 独立见证

按 B1.3 的 `start/finish/cancel` 观察窗形态接 `b22-call-witness/1`。每来源独立的受保护绝对 executable 经 stdin/stdout 交换 JSON 且完整回显为 `binding`。输入含 run、trial、case、target、source、sourceBinding、authority、vectorSha256、heads、siteBinding、deploymentReceipts 和本来源 keys。START 接收预计关联的 UUID 和种子行，返回 `status:"ready",startedAt`。FINISH 收到实际 HTTP 请求 ID、连接索引与试次 UUID，返回 `status:"observed",complete:true,windowClosed:true,startedAt,finishedAt,receipt,values`。收据时间必须位于 runner 本试次时间窗内。异常观察窗按原绑定 CANCEL。不同来源独立产生 receipt。

只有需要现场准备的四类检查点使用 `phase:"checkpoint"`。参数为 `name,refs,startedAt`，回复需回显输入，并给出 `status:"ready",startedAt,observedAt,receipt`。它们只关联隔离设施的既有状态和独立回执。程序不会执行仓库中任意脚本，也不会导入产品的 Redis/Oracle 写入器。

| 来源 | 检查点及现场证据 |
| --- | --- |
| redis-clock | `active-deadline-fixture`。已知原 deadline、权威 Redis TIME、实际处理时点与晚扫原 ended_at。 |
| fault-control | `unbound-at-deadline`、`release-producer-consumer-recovery`。由隔离设施见证旧进程、中断、恢复就绪、Oracle 提交丢答和 Redis ACK 丢答。 |
| redis-state | `unbound-no-terminal` 见证无资格动作后仍无终态。FINISH 独立核对同槽、九字段、原字节 ACK 0/1/2、只留 done 及不恢复过期事实。 |
| redis-durability | 已验证重启恢复、转属占线键及状态持久性。 |
| oracle-fixture / oracle-clock | 从实际库装配和 UTC 观测证实活动行对照及 90 天边界。 |
| oracle-transaction / oracle-audit / oracle-dictionary | `revocation-committed` 绑定原游标请求；独立完成同一 trial 的确认、硬删和恢复、零 DML/DDL、结构与审计。 |
| management-audit | 另需三个不同安全索引 `approvalReceipt,invocationReceipt,transactionReceipt`，分别来自实际批准、正常管理流程调用和事务。部署中缺真实获批调用者时，该子项和组合的正向擦除证明都保持 BLOCKED。 |
| rate-control | `isolated-read-tier-saturated`。提供实际 bucket 现场观测，再由普通 HTTP 核对错误封套和四头。 |

## 覆盖

五个向量覆盖 15 个单栈试次，加终态顺序及恢复两个向量各 6 个方向，共 27 个 runner 行。正常信令经真实 WS 发送、接收和关闭。跨端游标在实际 producer 读取后原样交 Web helper 再访问 consumer，跨端终态另需独立见证确认实际消费者及事务。Oracle、Redis 和管理见证的实际缺失在各自 key 留空或标 BLOCKED。聚合字段如同时要求两个实测条件，其中一项不完整即保持 BLOCKED。与预期相违的已完整观察以 false 或实际值交 runner。源码固定和静态检查回执只证明装配。
