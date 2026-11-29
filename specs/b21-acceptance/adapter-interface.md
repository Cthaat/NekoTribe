# B2.1 三组现场驱动接入

唯一入口 run-b21.py 管批次、顺序、候选和回执，两类跨端各跑九个有方向组合。各原作者只写本组目录，当前草稿里的 coverage.json 是唯一场景/字段顺序。可采用 Python 标准库或 Node 现有传输，使用一个 stdin/stdout CLI。交付本来的固定文件、每文件 SHA-256、运行时、入口和必要私有配置字段，入口不依赖作者一方机器的绝对路径。

| 归属 | 分组 | 范围 |
| --- | --- | --- |
| Go 原会话 | bookmark | 11 个收藏 ID × 三栈，33 行 |
| Rust 原会话 | history | 10 个历史 ID × 三栈，30 行 |
| Web 原会话 | interop | 两个 ID × Nuxt/Go/Rust 有序 9 对，18 行 |

CLI 在 stdin 收单个 b21-observation/1 JSON。完整字段为 run、trial、group、case、target、authority、heads、openedAt、vectorSha256、siteBinding、deploymentReceipts、sourceBindings、measurements。target 是单栈名称或 writer->reader。measurements 只给 source 与 key，期望值由 runner 持有。环境 B21_SITE_FILE 指向只读私有站点 JSON；禁止把密钥、原始帖子/CLOB、URL 或日志原文放进共享产物。

stdout 为单个 JSON，对原请求在 binding 完整回显，status=observed 时填 evidence.<source>。各 evidence 项包含 binding、trial、complete、receipt、startedAt、finishedAt、values。使用本机带时区 ISO 时间覆盖调用中的实际观察，独立来源绑定和回执各自唯一。原始现场记录另外保留 HTTP request-id、Oracle 事务/SCN、锁与审计、角色、观察窗。缺配置、缺遥测或部分观察可回答 status=blocked，或 observed 并省略无证据字段。传入的场景只执行本组；只做真实隔离产品和已获准的管理员行为。不要自行运行/派发，也不要修改总入口或其他组。仅 HTTP 回执不能代替 Oracle 的零 DML、两提交顺序、事务回滚或擦除证据。

现场 proof 映射沿用已有 handoff.md。先复用已有 B1.2 HTTP transport 的请求标识与固定部署校验，B1.3 的独立见证/管理员桥接模式可复用，B1.2/B1.3 的业务数据形状不移植。跨端组合对同一 Oracle 复核写读，撤权复核不能复用旧缓存。禁止将静态夹具或等于预期的合成值伪装为实测。
