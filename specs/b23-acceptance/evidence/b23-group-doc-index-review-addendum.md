# B2.3 共用索引增量与 Nuxt 评审回执

当前组合 #241 `fe4a7870573b52f335926219457e5443370e74ab`，tree `a2739da4eb370716df75e147a6f2bd69b5b12b47`。原群管理 #239 `e256b59abac3c154d050b68aecf2622d455c646e` 及最终翻译 #224 `e4503ecf3b470551e0dd31dcaf915ab198958951` 均为祖先。权威 #222 `ba6a9d744185644160f4591028cd5d1cf609d497` 和 #230 `992eeb84794f0c9667ceb7d5fe6c1c7b33d25725`。

## 协议增量

文档能力 `group-knowledge-doc-v1` 接面与原固定样例 `b23-group-doc-index-wire.md` 相同。文档响应的 `chunk` 为必填整数 0–102，任一无效或缺失就放弃文档索引结果。已删除、换版本或成员失效由 Oracle 核证并剔除。正常文档引用仍严格为五字段，chunk 不写历史。

为保留混布期间已批准的旧群帖与评论语义检索，服务新增可选 `X-Neko-Knowledge-Capability: group-knowledge-approved-v1`。仍为内部 `POST /internal/v1/knowledge/group-search`、现有服务 bearer，请求严格为 `{query,limit,group_id,viewer_id}`。合成例 `{"query":"Release","limit":10,"group_id":42,"viewer_id":93}`。响应示例 `{"version":1,"capability":"group-knowledge-approved-v1","group_id":42,"candidates":[{"kind":"group_post","id":7,"version":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","chunk":0}]}`。此模式仅接受 `group_post` 和 `group_comment`，保持可省略 chunk。旧的无能力头协议保持原边界。

兼容模式独立绑定现有 `AI_INDEX_GROUP_ACTIVE_PROFILE` 和受保护绝对路径 `AI_B23_KNOWLEDGE_GROUP_EMBEDDING_APPROVAL_FILE`。批准记录含 `bindingId,approvalGeneration,purpose,dataCategories,groupIds,embeddingFingerprint`，purpose 为 `knowledge_index_embedding`，类别数组精确包含 `group-post` 与 `group-comment`，fingerprint 使用原规范化 group profile 调同一去集合名的 `documentEmbeddingFingerprint`。缺批准、撤销、错误群或当前成员不可证时禁止该语义查找；Nuxt 继续以本群、批准范围和最新 Oracle 为界退到字面候选。旧协议能力既不授予文档，也不能替代这份批准。

## 评审与真值

- #239 原审已确认群锁返回后的会话/JTI 优先检查和管理 GET 查询缓存显式旁路。实际群锁等待、撤销与解散同时发生后的 40101/40401、零持久 DML 和暖读移交留现场。
- #241 父版原审确认八个 handler blob、当前授权/版本水合和旧端占位，并提出三个问题。当前修订补频道输出拦截显式联系/标识/引文、兼容旧语义索引的独立批准、文档 chunk 失败关闭，已送原审回看。模型返回的正文无法为无标记自然语言姓名证明匿名，统一批次还要审合成输入、模型输出和实际交付字段。
- 组合静态检查包括 Node 语法、服务器 TypeScript、Vue 模板与本地化、原有夹具加载边界和实际 Nitro 路由。联集加载器回读 83/92 条，两套都保留原 64 项校验和。留整棒见证真实只读 Oracle、Redis 与 Qdrant、实时撤销与模型已发调用、真实预排名过滤、重建发布、过期向量、旧读者及三端组合。无单独产品测试、模型调用或迁移。

