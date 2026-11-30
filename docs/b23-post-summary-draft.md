# Go B2.3 普通帖摘要草稿

依据 #222 R2 `bba47af7f89cc5ffdc7c150605deea073acd6988`。本片叠加在 Go 翻译 #225 `c877365df46cab0487052a1bbe99813db8456005` 上。保持候选默认 225，单独启用摘要只注册 `POST /api/v2/ai/posts/{id}/summarize`，翻译与摘要开关独立。共享契约、监控枚举和正式装配由契约作者统一收口。

## 本端草稿装配

- `NEKO_B23_POST_SUMMARY=1` 启用摘要，`NEKO_B23_POST_SUMMARY_APPROVAL_FILE` 指向部署者控制的绝对路径，配置受保护且原子替换。调用者的 JSON 仅允许可选的 `include_comments` 布尔值。
- 批准文件精确包含 `service_binding_id`、`approval_generation`、`purpose`（`post_summary`）、`data_categories` 和 `configuration`。服务标识与批准代次由部署方赋予且不得复用。类别可明确允许 `public-post`、`restricted-post` 或两者，后者覆盖 private、followers、mentioned。普通帖和其评论沿同一数据类别。该入口不读取群帖，群范围不能由这个文件授予。
- `configuration` 内使用原有 `schemaVersion`、`revision`、`providers`、`models` 结构，`bindings` 只含 `post_summary` 到批准 profile 的映射。实际 provider、adapter、URL、model 和凭据引用来自同一批准文件。仍用原生部署凭据解析。群服务、旧 writing 模型和成员密钥不能替代这项批准。

## 观察点

- `internal/server/ai_post_summary_repository.go` 的两次 Oracle READ ONLY 分别验证账号及 JTI、根的关系 ACL 和实际使用的评论。首次先判根范围和批准，再读正文，采样前排除软删、账号失活与双向屏蔽。交付快照重新从完整 CLOB 计算 SHA-256，单源 65536 UTF-8 字节、整批 524288 字节，按完整码点取给模型的前缀。Oracle 19c 与 23 Free 需见证补充字符切在分块与模型前缀边界，以及前缀外更新也返回 40901。
- `internal/server/ai_post_summary.go` 的模型路径在扣额前、真正发送前和交付前分别重读实际批准绑定。空结果零推理及模型配额。JSON 和 SSE 完成帧共用成功信封。SSE 正权重时在推理前只刷一条注释，取证通过才给 done。无法交付时，未刷头用普通 HTTP，已刷头发一个脱敏 failed。没有 provider delta。
- 整棒需见证没有浏览量、历史写入或 request DDL，独立账户的遮挡和 comment 排序，真实 Redis 两级配额，审批被撤回时零出网或只抑制已发起推理的交付，后置变更或撤权、客户端断线及单 SSE 终帧。使用批准的隔离合成模型接收器检查请求只有允许的纯文本，缺真实接收器和 Oracle/Redis 见证时按相应场景记录。
