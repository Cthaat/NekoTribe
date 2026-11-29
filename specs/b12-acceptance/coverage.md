# 整棒验收 · 真实环境驱动覆盖

本表记录能观察什么及缺少什么。所有行的实测状态均为「未执行」。backend-coverage.json 是批量入口使用的分派清单。后端代码来自 224d026867adedc71776a1fcbb4b204d3538046c，树 0a32c958439a78ed74417293fe1c7ade72193b37。七个文件逐一保留原 Git blob，发布时须回验模式，backend-driver.mjs 为 100755。配置示例与见证字段见 drivers/backend/INTEGRATION.md。

| 分组 | 当前可执行断言 | 缺口和判定 |
|---|---|---|
| 后端 mode，各三端 | enabled 请求身份、六数、封套、旧接口；default 对比相应正式实例 | 都需隔离站点、制品及同一账号。default 还要本请求观察记录证明 225 和路由未注册。 |
| HTTP · 1 项 | overlap 经普通业务接口完成写入、标记和两次六数比较 | 需独立数据、允许测试写入的配置和有效会话。 |
| HTTP · 10 项 | notification-retention、channel-scope、snapshot-consistency、readonly-and-errors、http-bad-input、http-unauthenticated、http-forbidden、http-rate-limit、http-dependency、cache-unavailable | 需本次请求的动作、权限、事务、零业务写、故障或限流证据，按场景取用。缺少对应见证即 BLOCKED；已观察的断言失败记 FAIL。 |
| HTTP · 2 项 | dm-history 可观察双向拉黑、静音；delivery-isolation 可观察三条 WS、两台本人设备及他人、撤销第二会话、HTTP 校准 | 尚缺公开资料移除；尚缺真实客户端、伪发和 Redis 发布数。已覆盖部分单独留证，整项不能报 PASS；避免重跑同一写入。 |
| HTTP · 4 项专项 | 同一后端入口现已分派 moderator-revoked、invite-expiry、snapshot-ttl、partial-commit，覆盖旧回填释放、微秒边界、5 秒硬过期、真实部分写入和回滚读回。 | 控制器确认只说明状态推进。每个阶段需对应请求 UUID、权威读和数据库/缓存只读证据。缺控制器、权限或见证则记 BLOCKED。客户端显示及原始五路互操作独立验收。 |
| broker · 24 × 3 | 每端 summary-self 与 direct-delete-matches 可核对一次 Redis 发布和两台本人设备各一次投递。chat-matches 还需实际空房间字段。 | direct-matches 仅部分可见，其余 20 项缺完整观测。三端合计 6 项可判、3 项有条件、3 项部分、60 项缺证。内部回声抑制仅有源码依据。 |
| policy · 1 × 3 | 每端固定两个实例及一个异栈对照，依次核实授权、子集、清空、越界、缺件、恢复六阶段。 | 需原子轮换和独立见证绑定请求、版本与实例。现场缺件记 BLOCKED。 |
| interop · 8 | 八个 ID 及各自唯一写入方见 drivers/interop/INTEGRATION.md。每项在同一 trial 核对后端请求与设备响应。 | 缺屏障、资格或设备回调证据的项记 BLOCKED。delivery-isolation 的缺失负向观察单列。 |
| 客户端 mode · 4 项 | Web、Flutter 各跑 default/enabled。默认观察普通列表、WS 重连和整段 TTL 下摘要 GET 为 0；启用逐项对照可见六数与本设备的 HTTP 应答。 | 需匹配本轮构建回执的独占设备、专用代理及 B12_UI_CONFIG；缺租约或观测通道记 BLOCKED。 |
| 客户端 client · 12 项 | lifecycle-reads、reconnect 各覆盖两客户端 × 三后端。观察实际请求、设备状态和新连接。 | 需前后台操作、设备时钟同步；重连需要目标会话的中继和离线提交屏障。现场无法把恢复与 TTL 触发分开时记 BLOCKED。 |
| 客户端 client · 6 项 | late-backend-response 可观察普通换号/端点切换、目的 GET 在途旧摘要清空及释放后的六数。 | 同毫秒旧成功/503 和旧连接回调仍需精确屏障。整项保持 BLOCKED，已有现场步骤留证。 |
| 客户端 client · 30 项 | inflight-hints、revoked-retry、moderator-revoked、invite-expiry、delivery-isolation 各有 6 个目标组合。 | 本固定设备驱动未交付这些完整时序。调度器直接报缺专用屏障。相同 ID 的 HTTP 或 interop 回执独立登记。 |

区分输入能力与现场结果。已集成驱动缺配置或必要证据时自行返回 BLOCKED 并保留已有观测；尚无适配入口时由调度器记录缺驱动。每条路径仅选择一个执行方。后续替换为完整驱动时，应让其持有完整向量，从同一份播种和贯通的请求序列取证。批量入口核对后端证据文件与 stdout 的 id、run、status、observed 和候选 head/tree。私有配置与原始凭据不随交接提交。

客户端来源为 a060f5bae2859b3a4f730c7c3ea2af2811471a14；drivers/client-coverage.json 记录 bundle、tree、六个 blob 与模式。客户端证据需核对本轮目录、运行 ID、目标、候选 heads 和实际设备步骤。
