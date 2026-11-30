# B2.3 Go 翻译草稿

本片基于 Go `b76b612ba839f761ca3b4b945ffce1925fb82ed5`，对照 #222 R3 `4a1ba286e80aa817dc1a04a08df86fa45dd827ee`。原生服务在 `internal/server/server.go` 接入 `POST /api/v2/ai/translate`。未启用时沿用既有 225 操作。单独启用本片只增加该操作，完整 233 候选由后续组合装配。

## 隔离候选配置

- `NEKO_B23_TRANSLATION=1` 显式注册翻译。
- `NEKO_B23_TRANSLATION_MODEL_FILE` 指向部署管理员维护的绝对路径。文件须来自明确批准处理翻译请求文本的模型配置，按既有 schemaVersion、revision、providers、models 结构填写，`bindings` 只写 `translation` 到文本模型 profile 的映射。凭据仍通过 provider 的 `apiKeyEnv` 取得。文件及凭据不可被用户或模型写入，更新用原子替换。缺失、无效或当前绑定改动返回 50301。部署须批准实际服务、模型及到该端点的出网路径。
- 可选的顶层 `bindingGeneration` 是部署分配的 ASCII 代次。启用跨栈缓存时，每次批准端点、适配器、profile、模型、版本或凭据代系改变及删除重建，均须分配未使用过的代次。各栈使用相同模型配置 revision 及代次。无法证明时省略该字段，仍可使用明确批准的模型。
- 启用缓存还需同组 `NEKO_B23_TRANSLATION_CACHE_DEPLOYMENT`、`NEKO_B23_TRANSLATION_CACHE_KEY_GENERATION`、`NEKO_B23_TRANSLATION_CACHE_KEY_HEX`。部署域及绑定代次使用 1–64 个字符且首字符为字母或数字的 ASCII 标识，后续可包含点、下划线和连字符。密钥代次为 1–15 位无前导零十进制，密钥为独立的 32 字节秘密，以 64 个十六进制字符注入。三端在相同隔离领域与 Redis DB 共用这些值。若 Redis 启用了命令或键 ACL，Go 缓存路径还需允许对缓存前缀执行 `GETRANGE` 和 `SET`。任一配置值缺证时停止缓存，配额仍使用既有连接和双键。
- 以上变量属于本端草稿接线。范围只含调用者本次提交的原文及规范语言参数。网关继续使用原会话签名、Oracle 会话查询及共享准入桶。

## 源码和现场验收

- `internal/server/ai_translation.go` 验证当前账号和 JTI、外层准入、原文和语言。模型输送仅有固定翻译指令及本次文本。配额等待后、交付前重新核定会话和批准绑定。输送关闭工具及流式输出，只有完整且有界的纯文本通过。
- `internal/server/ai_translation_cache.go` 以原始 UTF-8 构造定长前缀帧，缓存命中仍经过真实准入和交付复核，跳过推理配额。新值只在可交付结果且请求仍活跃时尝试 `SET NX EX 120`。等待 Redis 后再次核会话和批准绑定，才交付 HTTP。读取不续期，缓存故障可按普通 miss 路径检查配额。两份固定向量在 `ai_translation_cache_test.go` 接实际键构造。
- 系统消息与 `translation-template-v1.json` 的精确模板一致，只替换两个语言槽。上游和缓存纯文本都使用 `ai_translation_links.go` 对照原文链接 token 的字节和次数。上游新增或改写链接返回 50301，坏缓存走普通未命中。整棒确认三端模板与输出前应省略共享缓存配置。采用新部署域或密钥代次隔离任何曾由 R2 提示填充的缓存。
- `internal/server/admission.go` 保留外层三头与真实拒绝秒数。准入不可用走 50301。模型配额拒绝沿用平铺 42901 和自身 Retry-After。隔离候选构建前，用 #222 装配器的 `observability ... translation` 输出覆盖候选的 `contracts/requirements/observability.json`，使最小 `translation` 审计指标归同一共享允许表。正式文件保留基线。
- 整棒需用独立 Oracle 会话、隔离的共享 Redis、批准的合成模型接收器和三端同一缓存代次验收。分别观察输入精确字节、撤销 JTI 或轮换审批、缓存 miss/hit/TTL 等点、跨账号与模型隔离、外层及 Lua 失败、上游取消和坏输出、两级拒绝头与脱敏审计。Redis 已收到缓存写命令但回执丢失时，需用 Redis 的实际写入与 TTL 作证。
