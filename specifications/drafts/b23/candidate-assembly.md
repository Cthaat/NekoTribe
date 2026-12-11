# B2.3 翻译候选组合

本交接锁定候选装配输入。正式 OpenAPI 与观测允许表仍为原始字节，默认 225。三端单独打开翻译并完成本页接线后只新增一个操作。其余七项另随完整 B2.3 候选上到 233。

| 栈 | 固定业务源码与实际入口 | 候选配置映射 |
| --- | --- | --- |
| Nuxt | #224 首片 `2191e5deb7ea27dca1554ebce2e936e8d142699d` 已实读 Nitro 关闭零条、开启一条。直接子 `3b81773accc7b4d86539748ea99a025f2aee98e3` 修订错误封套和只读会话，handler `server/handlers/ai-translation/translate.post.ts` blob `1abf16bd87d4b7b4cebaceea19a2be85bac60754`。最终头重做真实发现。 | 构建和运行 `NEKO_NUXT_B23_TRANSLATION_DRAFT=1`。批准配置 `AI_MODEL_CONFIG_FILE` 或 `AI_MODEL_CONFIG_JSON`，配 `NEKO_NUXT_B23_TRANSLATION_CONFIG_SHA256`、`NEKO_NUXT_B23_TRANSLATION_PROFILE`。缓存 `NEKO_B23_TRANSLATION_DEPLOYMENT`、`NEKO_B23_TRANSLATION_CACHE_KEY_GENERATION`、`NEKO_B23_TRANSLATION_CACHE_KEY_HEX`、`NEKO_B23_TRANSLATION_MODEL_BINDING_GENERATION`。 |
| Go | `feat/go-b23-translation` `c877365df46cab0487052a1bbe99813db8456005` 的 `internal/server/server.go` 在常规路线前分派 `aiTranslationRoute`，handler/服务 `internal/server/ai_translation.go` blob `8ba15f49ba142ac581b8b0cb27aaa5d965288bca`，缓存 `internal/server/ai_translation_cache.go`。 | `NEKO_B23_TRANSLATION=1`，`NEKO_B23_TRANSLATION_MODEL_FILE` 上的受保护模型目录和可选 `bindingGeneration`。缓存部署域变量 `NEKO_B23_TRANSLATION_CACHE_DEPLOYMENT`，密钥及代次沿用上一行共有键名。隔离 Redis 的缓存键须允许 `GETRANGE`、`SET`。 |
| Rust | #223 初片 `653b440625bf6bda42fe3dff1fdeeffaf7ceb7d9`，后继 `f604f40123e82b77ce3a3853e7a364a929a7d363` 改用只读会话证明。实际注册 `src/ai/translation.rs` blob `c6c580d9c69fedfd6d976a2c81c92d4e7c768517`，缓存 `src/ai/translation_cache.rs`。 | `NEKOTRIBE_B23_TRANSLATE=1`，`NEKOTRIBE_B23_TRANSLATE_APPROVAL_FILE` 提供用途、数据类别、批准代次、profile 和可选 `bindingGeneration`。缓存为 `NEKOTRIBE_B23_TRANSLATE_CACHE_DEPLOYMENT`、`NEKOTRIBE_B23_TRANSLATE_CACHE_KEY_GENERATION`、`NEKOTRIBE_B23_TRANSLATE_CACHE_KEY_HEX`。 |

对照同一 Redis DB、部署域、配置修订和模型批准绑定。部署域和模型绑定代次用 1–64 ASCII 字符，首字符字母或数字，后续允许字母、数字、点、下划线和连字符。密钥代次为 1–15 位正十进制、无前导零，禁止单栈接受并归一 `03`。密钥固定 32 字节，由独立部署凭据管理。三套变量名属于各栈适配，运维按共同语义映射。缺证明只禁共享缓存。跨端缓存还须证明实际输出使用同一个下述模板及实时排除新增链接。

## 候选观测允许表

[输入钉点](candidate-inputs.json) 固定三端已有的相同基线，含现有五个 `aiOperations`。从被检出的权威草案中运行 [装配器](assemble-candidate.mjs)，用每个候选的原始允许表作为输入，输出写到隔离路径后再覆盖候选文件。禁用路由时使用 `off`，输出必须逐字节等于正式基线。只启用翻译时选 `translation`，综合实现完成才用 `full`。

```bash
node specifications/drafts/b23/assemble-candidate.mjs observability "$BASE_OBSERVABILITY" translation > "$CANDIDATE_OBSERVABILITY"
```

Nuxt 替换 `specifications/requirements/observability.json`，Go 和 Rust 替换 `contracts/requirements/observability.json`。Nuxt 和 Go 的草稿本机额外登记需收编到这份允许表的有效集合，避免重复 series。Rust 的审计已发事件，未应用候选允许表时指标过滤会漏掉翻译。最终独立批次须核默认关闭无新标签，候选三端共同累加 `translation`，并区分外层准入拒绝与达到 `ai.run` 后的模型 quota；沿原审计范围只把后者计入 AI 配额拒绝计数。

## 纯文本链接规则和缓存提示

模型返回和缓存命中的翻译都必须通过 [参考判定](translation-link-rule.mjs) 和 [公开向量](translation-link-vectors.json)。按文本顺序识别 ASCII 大小写无关的 `http://`、`https://`、`www.`。前一字符不能为 ASCII 字母、数字或 `_.-`，前缀后须有 ASCII 字母、数字或左方括号。其后读取可打印 ASCII，空格、非 ASCII、引号、尖括号、反引号或不匹配的右括号结束 token。括号配对留在 token 内，尾部连续 `.,;:!?` 视为标点，已消费 token 内的另一个前缀不重复计数。

比较原输入与输出的 token 原字节多重集合。允许省略或换序，输出中每个 token 的计数不能超过原文。链接的大小写、百分号编码及其余目标字节不规范化。普通裸域名、其它 URI scheme 和超出此 ASCII 词法的文本仅按普通字面文本处理。客户端渲染为纯文字，服务端不解析文本做导航、请求或工具调用。模型结果违反规则时返回 50301，已使用配额照常记，结果不入缓存。缓存值违反规则时视作未命中，继续正常配额和推理流程。

跨栈共享 `template_version=1` 须发送同一候选模板 [translation-template-v1.json](translation-template-v1.json)，系统模板只替换两个已验证语言槽，用户消息保持原始文本。缓存命中先通过当前权限、批准绑定和输出验证。新推理需要的模型上下文预算只在未命中路径计算，缓存命中无需当前推理预算。同一版本的现有两个黄金键保持原字节。仍使用不同提示或不同数据表示的草稿只能走未缓存路径，直到两端输入和输出对照完成。

## 联合迁移目录

```bash
node specifications/drafts/b23/assemble-candidate.mjs ledger "$REPO" b21-b22
node specifications/drafts/b23/assemble-candidate.mjs ledger "$REPO" b13-b21-b22
node specifications/drafts/b23/assemble-candidate.mjs catalog "$REPO" b21-b22
node specifications/drafts/b23/assemble-candidate.mjs catalog "$REPO" b13-b21-b22
```

生成器从三个固定 Git blob 读取原目录，对每个重叠 ID 比较 checksum，并按 ASCII ID 排序写出历史映射。历史映射的摘要输入是逐条 `ID<TAB>checksum<LF>` 的 UTF-8 原字节。现场按实际安装历史选择目录。

| 现场历史 | 原条目 | 候选总数 | 历史映射 SHA-256 | 候选 JSON 原字节 SHA-256 |
| --- | ---: | ---: | --- | --- |
| [B2.1 + B2.2](knowledge-docs-schema-catalog.b21-b22.json) | 80 | 83 | `a42ea01611d3ff00c3bc666242b2785999c1b273ff574a4211d5d5541c6705d3` | `64d499fb4872b7c75878530a765fce9f01f7bd44e546f9c8a4feea150e74d911` |
| [B1.3 + B2.1 + B2.2](knowledge-docs-schema-catalog.b13-b21-b22.json) | 89 | 92 | `68e47acece7ce7e051169d4878b7c4076b7825d04d8f0d9568d3c7fcf4420690` | `2f588dfcb99cd43456e9fbb23f8b309709a79721fa6ecac7606b95fe3df9870d` |

两套目录原有共同条目均为 64 条。第二套另含三条 B1.1 搜索和六条 B1.3 特有记录。完整逐 ID 对照在生成目录的 `migrationChecksums` 及 `ledger` 命令的 `historical`。

| 新迁移 ID | SQL 原字节 SHA-256 | 迁移器计划及落账 checksum |
| --- | --- | --- |
| `b23-group-knowledge-doc-table-v1` | `b81592dfca50758eef1de5f88d6b80fdf75b2562a80a1a3d2ef233e1a84fff37` | `1f6414cab9d64c136073c22c2c7aa8123aaca70932aea8c7e7d705fa73dfcff8` |
| `b23-group-knowledge-doc-sequence-v1` | `a910fd4c9d566867c2305918b464ebd255cbd293fbe2eddc23fcd756f744edeb` | `7ef954ae4bd615c0590f2f3a6e6ee1fa9bd5ea20a25bae34b25580c06ee54c8c` |
| `b23-group-knowledge-doc-list-v1` | `2dba29066525c5cb9cea9173c09a95e342c5ef093d327eb509a99e2af85d5c20` | `b689a9dace68da1919736e3231e7de1ad81c772bf0a35c99342da067408e451a` |

[候选迁移定义及检查器](knowledge-docs-migrator.mjs) 使用原定义解析器的列和约束形状，显式补全 B23 的新字段。迁移器按 `SHA256(JSON.stringify(step))` 计算完整描述的落账值。候选 CLI 复用现有连接、命令参数和只读执行守卫。下列连接操作只用于独立服务器上的隔离库。先选适合该库的 `SCOPE`，提供受保护的现有 Oracle 配置，并部署能严格接受联合目录的所有旧功能读者。

```bash
node scripts/b23-migrate-db.mjs "$SCOPE" --plan
node scripts/b23-migrate-db.mjs "$SCOPE" --apply
node scripts/b23-migrate-db.mjs "$SCOPE" --check
node scripts/b23-migrate-db.mjs "$SCOPE" --apply
```

候选入口以现有有效 `N_SCHEMA_MIGRATIONS` 和当前 schema 的 `N_GROUPS` 为前置，只安装三步新对象。在原迁移互斥锁内检查所有已记历史 ID 和 checksum，保留此前正常完成的连续前缀。既有对象无记录、已记账缺对象、未知记录或字典偏差均需 DBA 查明后再继续。Oracle DDL 会自动提交，需保留每步 DDL 与落账完成的顺序。序列首次创建固定从 1 开始，因此缺序列但已有文档数据时停止；不会读 `LAST_NUMBER` 来认领无记录的序列。全新候选的首个 `--apply` 应报告三个 `applied` ID，`--check` 应报告三个已记账的 `ready`，第二次 `--apply` 应报告 `applied: []`。迁移前后需留存旧 ID/checksum 一致、未知记录拒绝，以及带记录的偏差库没有新增写入的独立见证。

- Nuxt 在候选请求中以固定 scope 装入 `loadKnowledgeDocsMigrator(scope)`，在所属连接上调用 `assertSchemaReady({ execute })`，由连接适配器返回 Oracle 大写键的对象行。兼容构建中的原 route readiness 也要读取已选联合目录，三份原账本历史继续逐 ID 严格核验。
- Go 和 Rust 从相同候选目录读取 `ledger`、`migrationChecksums`、`feature.steps`。旧条目保留原比较规则。新列 `charUsed: "B"` 核 `CHAR_USED=B` 及 `DATA_LENGTH=256`，显式时间类型核 `TIMESTAMP(6)`。序列核 `MAX_VALUE=999999999999999`、`INCREMENT_BY=1` 和 `CYCLE_FLAG=N`。索引按顺序核 `directions`，降序隐藏列通过该列位的表达式核原列。三个新对象均验 schema owner、符号别名、物理结构及落账，外键验当前 owner 的父列与 `DELETE CASCADE`。
- 整棒保留同名本地对象及 PUBLIC 同义词、BYTE/CHAR 互换、时间精度、索引方向和序列上限的负对照。管理员迁移与请求只读分开留证，后者无 DDL、业务 DML 或 `NEXTVAL`。Oracle 字典字段参考 [列](https://docs.oracle.com/en/database/oracle/oracle-database/19/refrn/ALL_TAB_COLUMNS.html)、[索引](https://docs.oracle.com/en/database/oracle/oracle-database/19/refrn/USER_INDEXES.html)、[索引表达式](https://docs.oracle.com/en/database/oracle/oracle-database/19/refrn/ALL_IND_EXPRESSIONS.html)、[序列](https://docs.oracle.com/en/database/oracle/oracle-database/19/refrn/ALL_SEQUENCES.html)。

## CI 与待核

#224 的 `2191e5de` 作业 46333328039/141567908658 正式四树 225 过，首个 parity 差异为 `server/middleware/rate-limit.ts`。`3b81773a` 对应 46333788458/141569357460，正式四树 225 过，parity 首错 `server/middleware/auth.ts`，应用 check 跳过。单写后继 `f3c1c0d692a8c2669481f094a108b2d81f67f1b2` 只刷新源清单，接入后应以实际新作业为证。

三端接续新增链接、缓存模板、正十进制代次及观测装配，先做静态回审再冻结实现。受控模型服务审批与撤销、现行 Oracle 会话零写、真实 Redis ACL 及同库命中、端到端错误 URL 和响应头，以及联合账本应用仍分别待证。
