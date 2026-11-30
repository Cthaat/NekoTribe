# B2.3 三栈翻译观察驱动

唯一批量入口注册此目录，运行时 Node 22，入口 `observe.mjs`。驱动读取 `b23-observation/1`，用实际 HTTP transport 调用固定隔离候选，分别采集各来源事实。三个场景共 12 个试次，两个单栈场景各 3，缓存为 6 个有向试次。业务测试留独立批次。

| 场景 | 实际动作 |
| --- | --- |
| `translate-language-and-bytes` | 标签、auto、8192/8193 UTF-8、未知语言/空白/不成对代理、空模型结果、14 个固定链接向量。 |
| `translate-actor-model-and-ttl` | 真 producer 冷写和两栈热读，切账号/语言/revision/同 revision 重建绑定，TTL 不续期及自然到期，坏链接和坏 UTF-8 对照合法 U+FFFD，取消和重发，缩小预算后的冷/热对照，两次 `03`，两条候选实际黄金向量。 |
| `translate-cache-unavailable` | 先暖一个真实缓存。隔离缓存失败、配额 Lua 执行后丢应答、准入失效且旧热值仍在。采集服务日志、独立 Redis 方与模型接收/出网计数。 |

## 私有配置

沿 `B23_SITE_FILE` 原 `isolated=true/binding/deployments/sourceBindings` 设置以下内容。批量入口自己生成运行 UUID；适配器把该 UUID 传入旧 HTTP transport 和每个独立探针。

- `sites[alias].{backend,head,tree,origin}` 是真实固定隔离 origin，复用原 B2.2 HTTP transport。`translation.cases[target][scenario]` 中 `site` 为首 alias、`backends` 为每栈到 alias、`actors.a/b` 为 `{userId,tokenEnv}`。令牌由 `B23_*` 环境变量提供，同一有向 actor 必须为两个后端中的同一真实隔离账号。产品动作前正常 `GET /api/v2/users/me` 核对身份。
- `translation.commands[source]` 是隔离方提供的绝对可执行路径和 argv 数组。可配置 `control,redis,model,artifact,deployment,audit`。子程序无 shell，带明确定时，不回显 stderr，继承环境剔除 actor token。每次控场需自己的 `site.sourceBindings.control`，包括本行没有 control 评分时。
- 模型和 Redis 均须隔离，使用合成输入/已批准监听器、专用 DB/键、接收屏障。只故障本试次目标命令、key 和信道，整台 Redis 掉线无法替代缓存与配额隔离。真实丢应答须在 Lua 执行后观测。测试结束恢复候选配置和代理。
- 三端配置详见权威 `candidate-assembly.md`。Nuxt `NEKO_NUXT_B23_TRANSLATION_DRAFT=1`，缓存 `NEKO_B23_TRANSLATION_DEPLOYMENT`、`NEKO_B23_TRANSLATION_CACHE_KEY_GENERATION`、`NEKO_B23_TRANSLATION_CACHE_KEY_HEX`、`NEKO_B23_TRANSLATION_MODEL_BINDING_GENERATION`。Go `NEKO_B23_TRANSLATION`、`NEKO_B23_TRANSLATION_CACHE_DEPLOYMENT` 及批准目录。Rust `NEKOTRIBE_B23_TRANSLATE`、`NEKOTRIBE_B23_TRANSLATE_CACHE_*` 及批准目录。每端必须核自己的实际配置映射。测试 secret 和账号数据留现场。

## 探针

每个子程序 stdin 单 JSON，`protocol=b23-translation-probe/1`，含 `binding/source/phase/run/trial/case/target/heads/vectorSha256/deploymentReceipts`。stdout 只返回同协议、回显 `binding/source/phase/run/trial/case/target`、独立的 `receipt/startedAt/finishedAt`。`collect` 需 `complete=true` 和 `rows`。制品行按 `stack/head/tree` 绑定。其他行须带 `step/request/stack/head/tree`，逐项比对实际请求标识。独立回执必须是不同的原始来源；禁止用控制计划替代接收事实。

- **控制。** `arm` 用 `step/request/stack/head/tree/actor/action/input/modelText` 和可选 `cacheHex/cacheValue` 预备合成状态；回显 `step/request` 且 `ready=true` 才发产品 HTTP。冷准备只动试次精确缓存项；热阶段及自然过期保留真实 TTL。`model-accepted` 须看到实际隔离模型接收再准许客户端断开。`close` 按 `cancelled` 释放本步。实际换代、`03`、缩小预算及三种故障各自独立。`collect` 给出过期行的 `naturalExpiry{mutationCount,redisNowMs,expiryMs}`、取消行的 `cancellation{modelAcceptedAtMs,socketClosedAtMs,releaseAtMs}`、两种预算行的 `contextBudget{inputBytes,availableBytes}`。
- **Redis。** 每行 `cacheReadAttempts,admissionAttempts,reservationAttempts,reservationCost` 为非负整数。`read` 为 null 或 `{keySha256,hit,valueSha256?,expiryMs?,observedAtMs?}`。`writes[]` 含 `keySha256,applied,mode,ttlMs,expiryMs`，以实际 Redis 绝对到期及 UTC 时钟为准。故障含 `faults[],admissionAck,reservationAck`，成功为 `accepted`，受控异常为 `unavailable/lost-after-execution`。用观察到的原值 SHA 区分 FF、EF BF BD。
- **模型。** `egressCount` 和 `calls[]` 来自独立接收。每条实际 `messages[]` 保留有序 role/content 原文本，带真实 `replyText` 或 `cancelled`。不调用需有覆盖完整窗口的实际接收和出网计数。控制的 `modelText` 仅用于预置输出。应用不一定转发 request ID，应通过独占接收窗和部署/屏障关联。
- **制品。** `collect.publicVectors` 为 `cache-v1` 或 `literal-links`。每栈返回实际候选执行的 `golden[{id,frameHex,key}]`、`links[{id,accept}]`、`acceptsGeneration03`。Nuxt 可调用 `node nuxt-artifact.mjs <Nuxt树> <权威树> <head> <tree>`，依赖候选安装的 esbuild，用实际文件及 native HMAC 捕获调用帧。Go/Rust 的实际导出仍待各端接入同一 artifact 探针。
- **部署。** 实际 `shareSecretSha256,redisIdentity,deployment,binding,revision,keyGeneration`。无密码明文输出。
- **审计。** 每请求的实际完整 `lines[]` 在现场内存核是否出现合成原文或完整原始缓存键。日志缺失不能证明无泄露。

独立输出只含布尔值、绑定、时窗、不透明回执。缺证的键省略，观察到的不符合仍按原入口判 FAIL。当前未接入 Oracle/真实 Redis 或模型，仍缺三端共用隔离配置、命令计量、模型/日志收集、配额应答丢失屏障、实际时钟及部署观察，Go/Rust 实际导出也待接线。
