# B1.3 R3 删除清理验收模块

权威提交为 4968b38d58bf231b8fe93e31eb4c2f7385b97d87。场景来自固定 media-multipart.json，沿用主批次的 Go #181、Nuxt #182、Rust #183 候选完整 SHA 和部署回执。

## 接入

将 outbox_media.py 放在 run-b13.py 和 cross_read.py 同目录。入口在原十行分派中传入已经通过权威摘要检查的完整 case 对象。

    from outbox_media import CASES, observe as observe_outbox
    if case in CASES:
        observe_outbox(site, manifest["heads"], cases[case], target, trace, run=run, trial=trial)

保留统一 JSONL 和退出码。observe 正常返回才可记录 PASS。见证缺失或桥接能力未提供抛出 Blocked，已观察到的违约抛出 Mismatch。trace.outbox 仅记录子项名称、栈、存储类型、请求状态及脱敏错误。配置、原始见证、凭据和对象身份留在场内。

## 私有隔离配置

沿用 site.isolated=true 和数值型 site.trialOwner。site.outboxMedia 需要以下字段。

| 字段 | 要求 |
| --- | --- |
| deployments.local 与 deployments.s3 | 各按 nuxt、go、rust 列出隔离 HTTPS api origin、预期 head、实际 deploymentReceipt、provider 及 ownerToken。同组使用同一受控数据域。禁止使用生产地址、账号、桶或卷。模块通过 GET /api/v2/users/me 核实各端专用 owner。 |
| fixtureCommand | 私有管理程序的绝对路径及字面 argv 数组，映射下述固定动作。安装与访问权限由批次管理员控制。 |
| auditDir | 独立采样器写入的受保护绝对目录。处理 DELETE 的应用与 fixtureCommand 的标准输出均不能替代采样。 |

复用 B1.2 的 fixtureAction、request、run 关联方式，增加 trial、exercise、case、target、variant、store、writer、worker、heads、deployments、owner、media。prepare 的 media 为 null，后续为独占的正整数。arm-delete 另带 arm。输入为单个 stdin JSON。管理程序确认时以 0 退出并返回 run、trial、exercise、action、request、status="READY"，prepare 另给 media。缺能力可返回其他 status。管理确认只允许继续对应步骤。prepare 为每个子项分配独立夹具及回收 TTL。屏障必须有独立租约，在模块中断时自动释放。

每次操作由独立采样器原子发布 auditDir/<request>.<stage>.json。stage 为 prepared、request 或后续固定管理动作名。文件回显 run、trial、exercise、case、target、variant、store、writer、worker、heads、deployments、owner、media、request、stage，另含 sources=["oracle","provider","deploymentAudit"] 及 facts。采样器用请求头 X-Request-ID、X-B13-Run、X-B13-Trial 和 X-B13-Exercise 关联请求，实际核对本进程制品。只读 Oracle 观察器采样资产、会话、意图、epoch 和迁移账本。存储见证来自受保护的 provider 事件和确认性读取。授权审计关联参与写入者、命名空间和屏障。身份字段使用同一场内密钥生成的 64 位小写十六进制摘要，覆盖 media/owner/role、store kind/id、精确键、身份类型和身份值。去重记录按最终保留角色生成摘要。密钥和原始对象身份均留在场内。

## 既有桥接映射

| 栈 | 候选源码接口 | 场内桥接 |
| --- | --- | --- |
| Nuxt #182 | NEKO_MEDIA_DELETE_GUARD_SOCKET。POST /v1/ordinary-delete 的 reserve、delete-if-owned，平铺 tuple 与 request_id。 | 对接同一归属、保留及审计域。由受控实例执行现有 media:reconcile-expired；S3 版本化配置另证旧版本不可读。 |
| Go #181 | LocalStorageConfig.DeleteAdapter 注入 Reserve 和 WithClaim。后台扫描已提交意图。 | 注入证明和防替换实现，关联 Oracle 当前 epoch 与 act 的运行观察。管理桥接须提供现场屏障。 |
| Rust #183 | NEKOTRIBE_B13_DELETE_AUTHORITY。受保护本地程序的 prove_reserve/delete_if_owned，结构化 tuple、lease_epoch、identity 和 witness。后台启动首轮后约每 30 秒扫描。 | 对接同一证明和审计域，由隔离管理器控制重启、失答和旧进程释放。 |

管理桥接由测试服务器配置，目前没有已交付的生产者。缺相应能力时，该行返回 BLOCKED。

## 十行覆盖与现场输入

| 场景与目标 | 驱动执行并断言 | 现场前置 |
| --- | --- | --- |
| delete-outbox-atomic × nuxt、go、rust | 两种存储各观察普通提交、写意图失败、主动回滚及丢提交应答的两种权威结果。确认提交后意图身份，回滚时业务行仍在，采样请求内的零物理删除尝试。启动 peer 恢复已提交记录，观察 Oracle 核查先于存储操作。 | 真实无分片会话的本地与旧 S3 历史行，原代际证明和跨写者排他。arm-delete 按独占请求触发故障并暂挂恢复。restart-and-reconcile 见证新实例、权威提交结果和处理顺序。 |
| delete-outbox-retry × multi-stack | Nuxt→Go、Go→Rust、Rust→Nuxt，各跑 local 和 S3。确认首次失败后记录可重试，重启后保持身份。同一意图丢成功删除回执，等租约过期再释放旧 claimant，验证较新 epoch、独立复读缺失、无重复效果及旧 epoch 确认。 | 同一卷或桶和同一排他/证明域。fail-first-physical-delete、restart-peer-and-lose-delete-ack、reclaim-and-release-stale-worker 捕获真实 provider 尝试、旧新 epoch、旧进程释放与重读。 |
| delete-outbox-guards × nuxt、go、rust | 40901 覆盖活跃、历史、共享引用；50301 覆盖缺历史证明和入队绑定不符。已证外链零意图。提交后加入共享引用、换代、同字节换代和错卷/错桶，保留意图并验证零删除尝试。 | 真实历史关联、旧别名、其他媒体共享物理键和引用见证。introduce-guard-and-replay 仅在隔离域挂载错卷、切换绑定或播种新一代夹具。 |
| delete-outbox-readiness × nuxt、go、rust | 两种存储分别对缺表和索引不兼容验证 50301、零业务删除和意图写入、零请求 DDL。管理员显式应用两次，旧账本摘要一致，第二次零新增，再删除与恢复。 | 可重置的隔离 schema、运行账号的字典读取和无 DDL 权限、冻结迁移入口及真实账本回执。admin-apply-first 与 admin-apply-second 映射现行 migrate-db.mjs admin --apply / --check 流程。第二次必须是独立运行后的观察。 |

事实字段以 outbox_media.py 各阶段 equal、same_ids、required 为清单。prepared 的 namespaceBound 表明隔离存储自身和夹具相符，负例事实由 guardConditionObserved 独立见证。physicalDeletes 数成功的物理效果，providerDeleteAttempts 包含失败请求。业务行和意图数均限定本媒体。历史账本摘要仅覆盖 R2 已存在的记录。S3 版本化须观察不可变 VersionId 与旧版本隔离，未版本化和本地须提供全写者围栏和真实字节身份。缺现场证据时保持相应行 BLOCKED。
