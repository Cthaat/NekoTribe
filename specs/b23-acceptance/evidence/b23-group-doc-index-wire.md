# B2.3 群文档索引固定接面

共用索引实现 `0244f7a215ab390db91540f5bf67d62c479e9512`，组合候选 `43f6c3aa89c3cc4617323294b3ea47242c004d1e`，tree `475aaf917a1d83ccd1a119648bf6f7b5b7c5abb4`。权威业务语义 #222 `ba6a9d744185644160f4591028cd5d1cf609d497`，迁移制品 #230 `992eeb84794f0c9667ceb7d5fe6c1c7b33d25725`。

复用内部 `POST /internal/v1/knowledge/group-search` 与服务 bearer `AI_INDEX_SERVICE_TOKEN`。服务只信任现有内部可信调用者提供的 viewer，仍在 Oracle 逐次证明该 viewer 当前为该群活跃成员。客户端首先应在自己的 Oracle 快照证明当前会话与群授权，然后才调用此内部服务。

启用请求需 `Content-Type: application/json` 和 `X-Neko-Knowledge-Capability: group-knowledge-doc-v1`。完整公开合成输入如下。

```json
{"query":"Release","limit":10,"group_id":42,"viewer_id":93}
```

`group_id/viewer_id` 为 1–999999999999999 的整数，query 为原有界限下去边缘空白后的 1–256 UTF-8 字节，limit 为 1–20。精确响应为以下四字段。无命中 `candidates:[]`，不含源正文、向量、标题和作者。

```json
{"version":1,"capability":"group-knowledge-doc-v1","group_id":42,"candidates":[{"kind":"group_knowledge_doc","group_id":42,"doc_id":7,"revision":2,"version":"94745c12e89bda5c484cca94b22b003bd8ace3e649f0ebda0b4ea1902d7a59f3","chunk":0}]}
```

文档 version 的公开样例标题为 `Release notes`，正文为 `Current target`。SHA-256 小写十六进制，各字段前加 4 字节无符号大端 UTF-8 长度，字段顺序为域 `neko-group-knowledge-doc-v1`、group、doc、revision 的无前导零十进制、标题、完整正文。chunk 对 `title+"\n"+content` 按 Unicode 码点，起点 `chunk * 640`，最长 768；0–102。持久依赖及客户端引用只用五字段 `kind,group_id,doc_id,revision,version`，chunk 仅站内检索，正文入口仍是 Oracle。

没有能力头时保留旧 `{query,limit,group_id}` 和旧文档外响应。能力拒绝、旧服务或缺证不接受为文档索引。调用方仍可走其现有的同群 Oracle 回退，独立确认接收模型的相关数据类别及群范围；文档能力、批准或当前版本缺证时舍弃文档，既有批准的群帖和评论可继续。响应中任何异群、错误能力或不合法形状应弃整份索引结果；同群已删或旧版正常丢弃，继续当前回退。新客户端调用现有问答和历史接口也带同名能力头，但启用端还需有部署证明所有共享历史读取器支持新形状才会写新引用。

索引装配须有受保护的绝对路径 `AI_B23_KNOWLEDGE_DOC_ACTIVE_PROFILE`、`AI_B23_KNOWLEDGE_DOC_EMBEDDING_APPROVAL_FILE`，以及现有服务 bearer、Qdrant 配置、`AI_INDEX_ORACLE_USER/PASSWORD/CONNECT` 只读查询与受信 #230 目录。使用 `NEKO_NUXT_B23_AUTHORITY_ROOT` 和 `NEKO_NUXT_B23_LEDGER_SCOPE` 选择实际历史的 83/92 目录。嵌入 profile 使用 `scope:"group-document"`、独立的 `neko_group_doc_*` 集合。独立批准文件的精确字段为 `bindingId,approvalGeneration,purpose,dataCategory,groupIds,embeddingFingerprint`；purpose 是 `knowledge_index_embedding`，dataCategory 是 `group-knowledge-document`，群 ID 最多 128 个，fingerprint 使用代码 `documentEmbeddingFingerprint(parseProfile(profile))`，覆盖实际适配器/地址/模型/版本/维度/密钥引用并独立于 staging 集合名。批准文件摘要与实际凭据在每次出网前后、结果交付与激活前比较，出网尝试只记事件及条目数。查询先核 Oracle 当前成员，Qdrant 预排名过滤 scope、capability、kind、group_id，返回前再以同一新快照复核成员和每条文档版本。

管理员种子/重建沿用库内真实文档，不创建示例文档。唯一正常命令是 `node scripts/knowledge-index/cli.mjs rebuild-group-docs /absolute/path/to/new-profile.json`（打包版使用 `node index.mjs rebuild-group-docs ...`）。新集合在独立锁里读取每组 Oracle 文档，批次嵌入前后核当前版本，成功 seal 及计数、最后批准之后原子切换活动文件。逻辑删除与修订提交后下一次搜索和问答/历史水合立即拒绝旧版；旧集合/过时向量的物理处理随运维重建或保留策略，索引不成为源权限。索引挂载与实库、失权排序、双部署能力闸、撤销时零外发/零发布、Qdrant 实际预排名过滤、文档版本等点与跨栈读取均留整棒。

Nuxt 生成文件 `AI_B23_KNOWLEDGE_DOC_GENERATION_APPROVAL_FILE` 单独限定 `bindingId,approvalGeneration,purpose,dataCategories,groupIds,profile,configSha256`。purpose 为 `knowledge_answer`；按实际范围允许 `group-post`、`group-comment`、`group-knowledge-document`，实际 profile/config 字节和凭据锁定。Nuxt 仅在 `NEKO_NUXT_B23_GROUP_DOCS_DRAFT=1`、收到能力头且部署证明 `AI_B23_KNOWLEDGE_DOC_HISTORY_COMPATIBLE=group-knowledge-doc-v1` 时台前读写新文档引用。UI 已在 group scope 的现有生成和翻页上明确协商；旧历史客户端对依赖新版文档的整条答案获得现有不可用占位。

