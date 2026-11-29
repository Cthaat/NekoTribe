# B1.2 三栈审核资格轮换

契约 #158 R3 的平台显式资格、撤权后读取及脱敏失败语义适用。整棒负责人只需在 run-b12.py 的 live 分派中为下表三行选择 `[node, HERE/drivers/policy/policy.mjs]`，放在通用 driver 回退之前。将本包的 drivers/ 下三份文件原样纳入整棒。Observer 从相邻的 drivers/backend/backend-io.mjs 引入，Git blob 为 `ce40b3c7d4d89c4127f86d998114ac2d8010731b`。启动仍由整棒唯一入口控制。

| 整棒行 | 两个独立直连实例 | 第三个交叉对照实例（推荐配置） | 现场状态 |
|---|---|---|---|
| policy.nuxt.two-instances-atomic-revocation | Nuxt 1、2 | Go 1 | 未执行 |
| policy.go.two-instances-atomic-revocation | Go 1、2 | Rust 1 | 未执行 |
| policy.rust.two-instances-atomic-revocation | Rust 1、2 | Nuxt 1 | 未执行 |

每行独占一次夹具租约。Go 作者持有 http 各端的单实例 moderator-revoked；其旧填充、五秒缓存释放、客户端隐藏及 interop 的组合结论均须由对应负责人取证。本表三行只计独立的多实例配置轮换。三栈均使用相同平台显式上限及隔离数据库，普通账号 b 为群主，ALLOW_ALL 已开启。a、keeper、b 均为活动账号，会话和群角色全程固定，恰有两个 pending 案件。a 和 keeper 具平台显式资格。按手册预置各栈开关和名单挂载。驱动仅向已配站点发普通本人 GET；名单由部署方的隔离控制器原子切换。缺少授权或控制器时记 BLOCKED。

| 阶段 | 已生效名单 | a | keeper | b |
|---|---|---:|---:|---:|
| granted | a、keeper | 2 | 2 | 0 |
| subset | keeper | 0 | 2 | 0 |
| empty | 空文件 | 0 | 0 | 0 |
| outside | a 与越界的 b | 50301 | — | 50301 |
| missing | 文件缺失 | 50301 | — | — |
| restored | a、keeper | 2 | 2 | 0 |

数字为 HTTP 200 的 moderation_pending；50301 同验 HTTP 503、标准错误封套和常见诊断泄漏。每阶段同一名单、同一版本并发取三个站点的结果。每条成功 GET 均核对完整六数形状、时间与私有缓存头。只验证现场请求开始后可见的版本，无法由客户端回执推断两个采样之间的传播时延。

## 批量输入输出

沿用 stdin 的 group、target、case、heads、trees、checkouts、run，run 为结果目录名。Node 从 B12_BACKEND_CONFIG 的绝对路径读取同轮 isolated 配置，沿用已有 sites 和 disposable actors。为各 target 增加 `cases.<target>.two-instances-atomic-revocation`，其中 `site` 为第一实例别名，`replica` 同栈，`peer` 异栈，`exclusivePolicyLease` 为 true，`actors` 含 a、keeper、b，每项沿用 userId、tokenEnv。在三个 site 定义中各加入稳定非敏感 `instance` 别名。site 名和 instance 均用小写 ASCII 字母开头，余为小写字母、数字、下划线或连字符，总长不超过 48。每个 site 的 origin、head、tree 必须匹配本轮独立部署和整棒 pin。夹具需允许三处验证同一用户的 bearer；各请求先经原有鉴权与 Read 准入。

结果行采用 `{id,run,status,observed,evidence}`；PASS/FAIL/BLOCKED 的退出码为 0/1/2。集成方应复读 evidence，核对父目录为本轮 policy-evidence、id/run/status/observed 与 stdout 一致、head/tree 等于该 target 的 pin，交叉站点的 pin 在 steps 内。缺会话、权限、轮换、当前请求见证或可比较的同钟时间戳记 BLOCKED。有可信见证的旧版本、错误计数或封套记 FAIL。证据记录时序、别名、版本、六数与脱敏断言；保留在私有结果目录。任何失败提前退出时部署方依租约回收测试名单。

## 部署方已有可见点的绑定

使用仅部署侧与整棒用户可访问的私有目录，预置 B12_POLICY_CONTROL_DIR（含 requests 和 receipts）及 B12_BACKEND_AUDIT_DIR。控制器把既有原子轮换/观测能力接到以下记录。部署方须先授权该 run、target、三站及独占夹具；未知请求或权限不足以 available=false 拒绝。每轮只允许列出的六种预置状态，顺序推进，不接受 URL、配置路径、脚本或账户改动。控制器持有超时恢复租约，退出或中断均能回收。没有现成控制能力则保持 BLOCKED。

1. 驱动生成随机 nonce，用独占创建写入 `requests/<nonce>.json`，字段为 run、target、case、phase、nonce、previous、sites；previous 首次为 0（新租约），后续为上一已确认的版本号。部署侧读取完整 JSON 后，对单一共享源实施一次状态切换。就绪确认在源提交时签发，禁止等实例重启、探测 GET 通过或逐节点补写才应答。新版本保持到本阶段请求全部完成。
2. 部署方原子发布 `receipts/<nonce>.json`。回显 run/target/case/phase/nonce/previous；version 为严格递增正整数，committedAt 为该切换 UTC epoch 毫秒。available、atomic、sharedSource、isolatedLease、stableUntilNext、automaticCleanup 均须属实。fixtureVersion、ceilingDigest 为 64 位小写十六进制摘要，源于实际不变夹具和平台上限。另给出实查的 ceilingIds、groupOwnerId、liveIds、fileState（present 或 missing，缺失时 liveIds 为 null）、pendingCases、accountsUnchanged、rolesVerified、allowAll。控制器核实各实例同一上限及实际账户状态。不得用请求模板回显充当观测。
3. 站点的部署观测方通过 X-Request-ID 关联真实 GET，X-B12-Step 携带本阶段 nonce，原子发布 `B12_BACKEND_AUDIT_DIR/<request>.json`，内容包括 request、run、case、target、site、head、tree、nonce、instance、version、visibleAt、receivedAt、ownerId、fixtureVersion、ceilingDigest、authorityChecked、bootDigest、dependenciesHealthy、policyDecision。bootDigest 为该实例进程启动标识的 64 位小写十六进制摘要，轮换期间必须保持一致。部署侧独立确认同次依赖均健康，policyDecision 采用实际资格决定 eligible、ordinary、outside-ceiling 或 missing-source，避免其他故障的 503 遮盖名单错误。target 是批量行所归栈；交叉站点的 head/tree 是该实际服务制品的值。nonce 标识当前控制轮换，version 必须取自该实例对本请求所见的文件或缺失状态版本，两者应可独立对照。visibleAt 是该实例可观察到这个版本的时间，receivedAt 是收到这次请求的时间。失败路径也要从可信挂载/审计观察实际状态和身份；authorityChecked 表示本次资格读取实际发生或可从授权快照证明。ACL、可见点或可比较时钟不可得时留空并记 BLOCKED，不猜测版本。服务端材料使用预置实例身份和本次请求的绑定，不依赖业务响应附加字段。
4. 轮换回执时限 15 秒，请求见证 3 秒，HTTP 使用原 Observer 的 7 秒界限。收齐每阶段三处 GET 后再进入下一阶段。证据保留源提交、收到回执、本机发出和完成请求、实例可见及收到请求的时间。受控时钟必须能比较这些时间；网络往返间隙从这些记录中可见。重复 GET 不用于消除撤权后的第一次不一致。

本交付只静态核对接口和分组，现场权限、共享挂载、准入、时钟同步、真实 Oracle 及三栈热撤权均待整棒原定验收。
