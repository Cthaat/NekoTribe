# A05 群文档词法对照和三后端 HTTP 核验

[实验设计](README.md) · [采集前置](capture.md) · [词法规格](../../../../specifications/requirements/group-document-lexical-v1.json)

## 固定规则

只变更获准群文档的词法查询，不改变群帖、评论、公开资料、索引和引用协议。NFKC 规范化问题，ASCII 英文字母小写化。原文或规范化后超过 256 个 UTF-8 字节、控制字符、没有有效词项时不发起文档查询。标点作为分隔，按固定疑问词及虚词列表切断，汉字连续段取相邻二元组，ASCII 字母数字连续段成词。只保留首次出现的 12 个不同词项。短语奖励保留原问句规范化后的标点与停用词。

三端从同一份 JSON 取得 SQL 模板。授权子查询限制群、成员、账号、文档内容长度，之后才打分和截取。每词标题命中加 3，正文命中加 1。同一字段同一词项只计一次。各文档分母都是本题词项数，按分子排序即可。连续短语命中任一字段再加 49，超过 12 个词项的最大合计 48。同分按 doc_id 递减，限制 1–20 行。所有查询值均绑定。Oracle 对原始标题及完整 CLOB 使用 LOWER 和字面子串匹配。不会改写历史正文或版本摘要，未做存量文档的全 Unicode 宽窄转换，非规范化原文可能漏召回。需在隔离 Oracle 复核 CLOB 成本和实际排序。

## 合成离线自测，非论文最终成绩

在 Nuxt 根目录、Node 22 下运行。不会使用模型或数据库。直接组目标 Hit@5 至少 75%。使用题库中的合成文档编号模拟 doc_id，相同分数的顺序可能与不同导入顺序的数据库有差异。无答案和拒绝访问不计入命中率分母。改写组据实报告，禁止按题号调分。检查无越权不等于证明真实 Oracle 或模型权限。

```bash
node --test tests/document-lexical.test.mjs tests/cross-backend-parity.test.mjs
node scripts/knowledge-evaluation/lexical-offline.mjs
```

## 黑盒对照

只在已授权的隔离副本、真实人工冻结、模型预算和审批都就绪后执行。与主实验分开，用相同起点的独立副本，避免额外会话污染主实验。三个服务各自绑定回环端口，读取同一合成账号与文档快照。共 180 个建会话请求，预计 15 次拒绝，最多另有 165 次生成请求。先预留配额。下列 JSON 结构中的占位值必须替换，不能伪造审批。四个账号的令牌由安全环境注入，沿用 capture.md 的四个变量，或按后端使用 NEKO_A05_GO_MEMBER_TOKEN 等同名变体。不得把令牌写进 JSON、终端回显或结果文件。

```json
{
  "ports":{"nuxt":3101,"go":3102,"rust":3103},
  "groups":{"lab":101,"club":202},
  "commits":{"nuxt":"完整提交","go":"完整提交","rust":"完整提交"},
  "dataset":"题库摘要","labels":"人工冻结摘要","mode":"lexical",
  "model":"模型版本","prompt":"提示词版本","profile":"隔离环境编号"
}
```

先由操作者核实实际部署 SHA、端口、账号和数据。命令要求 NEKO_A05_ISOLATED、NEKO_A05_APPROVED、NEKO_A05_PARITY_APPROVED 均为 1。配置路径 CFG 与新输出路径 OUT 使用绝对路径，OUT 尚不存在。每个命令独立运行。

```bash
node scripts/knowledge-evaluation/cross-backend-parity.mjs "$CFG" initial "$OUT"
# 群主按 capture.md 更新 D01、D04、D15，确认三端可读新版本。
node scripts/knowledge-evaluation/cross-backend-parity.mjs "$CFG" updated "$OUT"
# 群主删除 D01。
node scripts/knowledge-evaluation/cross-backend-parity.mjs "$CFG" deleted "$OUT"
```

每阶段读取各群主库存、逐题建会话、发送、生成、两次读取，复查旧答案和库存。对照各次 HTTP 状态、结果类别及有序引用列表。Q46–Q50 必须在建会话时为 403。引用须有且仅有 kind/group_id/doc_id/revision/version，按库存重算并转换成合成编号，拒绝外群、失效版本或未知引用。已引用的修订或删除依据必须触发无引用的失效占位。无法从黑盒观察未引用的模型依据，若仅见无法解释的占位，标记 BLOCKED。

仅可回传各阶段 comparison.json、comparison.md。private.json 包含续测标识，仅留在受限目录，不上传。退出码 0 表示本阶段观察项相符，1 表示差异或失败，2 表示占位覆盖证据不足。出现 STOP 立即停止对应链路，保留脱敏证据，不覆盖旧目录。单一阶段不能代表三轮通过。黑盒通过不能证明候选或模型输入阶段无泄漏，仍需 Nuxt 完整阶段观测及人工判断。
