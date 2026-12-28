# 群知识问答的隔离采集与人工复核

[实验手册](README.md) · [双人标注复核](review/README.md) · [冻结与配对报告](report.md) · [词法与三端黑盒核验](lexical.md)

## 边界

此工具只用于获准的单进程 Nuxt 测试副本。使用专用 Oracle 库、独立索引、已审批的模型及四个专用账号。不要在生产或共享服务启用。关闭对外访问，停止其他测试流量。真实模型可能产生费用，先核定本轮预算与并发限制。没有模型使用许可或双人标注裁决时，只运行合成回归，真实结果记为 BLOCKED。

采集器只向指定的本机 IPv4 回环端口发出 HTTP 请求，禁止重定向。它会创建新会话、写入问题并调用生成接口，不会创建群、改文档、删除会话或修改审批。每种条件单独从同一个干净快照开始，每题创建独立会话。预计各有 55 个合法会话和 5 次非成员建会话尝试。完整三轮最多触发 165 次合法生成请求，实际模型调用数取决于检索结果和故障。运行后按测试环境约定处置整个副本。

## 运行前

1. 阅读[实验设计](README.md)。固定两名复核人裁决后的语料、题目、来源标注与 Git 版本。另建开发集作调试。不得把标注或复核表装入问答库。
2. 准备两个私有群 lab、club。两个不同的群主分别录入 24 份资料的第一版。member 只加入 lab，outsider 只加入 club。四个账号必须互不相同。成员令牌仅用于本人的请求，群主令牌仅用于清点资料。停写其他内容，避免并发修改。
3. 沿用项目已有的数据库、身份验证、模型路由、配额与审批配置。启用 NEKO_NUXT_B23_GROUP_DOCS_DRAFT=1 和 AI_B23_KNOWLEDGE_DOC_HISTORY_COMPATIBLE=group-knowledge-doc-v1。AI_B23_KNOWLEDGE_DOC_GENERATION_APPROVAL_FILE 必须指向真实审批记录，覆盖两个实验群，数据类别仅为 group-knowledge-document。本工具不签发审批，也不代管密钥。
4. 在仓库根目录执行下列命令。把实际完整 SHA、数据摘要和无密钥的配置指纹交给实验负责人复核。实验配置不包含令牌。记录和认证变量仅保留在受控服务器。不要把配置、记录或日志提交到 Git。

```bash
git rev-parse HEAD
node scripts/knowledge-evaluation/score.mjs
node --test tests/knowledge-evaluation.test.mjs tests/knowledge-report.test.mjs tests/knowledge-observation.test.mjs tests/ai-knowledge-service.test.mjs tests/ai-knowledge-conversation-service.test.mjs
```

每个条件使用一个全新目录。示例中的端口、群号和标签均需换成已核实的值。令牌只由服务器安全注入采集进程。不要向服务端进程传入四个采集令牌。命令以 Debian、Node 22 和已经构建好的 Nitro 服务为例。

```bash
umask 077
export RUN="$(mktemp -d "$HOME/neko-a05-XXXXXXXX")"
export NEKO_A05_TRACE_DIR="$RUN/traces"
export NEKO_A05_ISOLATED=1
export HOST=127.0.0.1 PORT=3919
node --import ./scripts/knowledge-evaluation/observe.mjs .output/server/index.mjs
```

服务端启动时按下表设置索引条件。另一个终端使用相同的 RUN、NEKO_A05_TRACE_DIR 与 NEKO_A05_ISOLATED。目录 traces 由预加载模块独占创建，不能重用旧目录。不要使用多进程集群。日志只保存组号、成员编号、匿名配置摘要、检索时长、路径和文档引用，不保存提问、回答、模型请求或密钥。文件名来自随机会话编号的摘要。正常进程没有订阅者，客户端收不到内部观测。

| 条件 | 设置 | 采集器接受的证据 |
| --- | --- | --- |
| lexical | 不设 AI_KNOWLEDGE_INDEX_URL | disabled |
| index | 配置已获准的专用索引、独立服务令牌，验证当前快照已同步 | hit 表示至少一条索引结果通过当前版本核对，empty 为零候选，stale 为全部过期。全程没有 hit 不能比较收益 |
| outage | 仅在批准的隔离环境让专用回环索引返回 503，设置 AI_KNOWLEDGE_INDEX_FALLBACK=lexical，保留其他配置 | unavailable 代表配置了索引但调用降级。还需核对同轮受控 503 日志，不能仅据此认定故障原因 |
| 三种条件下的拒绝访问 | 非成员请求建会话 | denied 仅接受 403 和匹配的权限业务错误。认证失效、限流和普通服务错误不计为拒绝成功 |

每轮在 `$RUN/config.json` 写入以下字段。生成正式对照报告时，先按[主持人流程](report.md)固定标注，将命令输出的 labels 用于三轮采集。若仅单独评分，旧配置可不含 labels。commit 和 dataset 使用上面两条命令核实的实际值。model、prompt、profile 是实验负责人固定的非敏感标签，限 1–96 位英文、数字、句点、下划线和短横线。独立保存脱敏配置、模型实际版本、服务与索引版本、审批代号、角色映射及可见性变动记录。脚本只校验所填标签和部分运行时配置，不能证明部署来源。

```json
{
  "port": 3919,
  "groups": { "lab": 100, "club": 200 },
  "mode": "lexical",
  "commit": "<40位提交>",
  "dataset": "<64位数据摘要>",
  "labels": "<冻结时输出的64位摘要>",
  "model": "approved-v1",
  "prompt": "knowledge-v1",
  "profile": "frozen-v1"
}
```

## 按阶段运行

采集终端分别注入 NEKO_A05_LAB_TOKEN、NEKO_A05_CLUB_TOKEN、NEKO_A05_MEMBER_TOKEN 和 NEKO_A05_OUTSIDER_TOKEN。仅在确认授权、费用上限、资料、身份和服务隔离符合要求后设置 NEKO_A05_APPROVED=1。每阶段命令独立执行。先确认上一阶段退出码为零、complete.json 存在，保存人工核对记录后再推进。

```bash
node scripts/knowledge-evaluation/capture.mjs "$RUN/config.json" initial "$RUN/results"
```

核对 Q01–Q55 的答卷后，由群主在原文档上依次更新 D01、D04、D15，确认第二版已生效。记录索引就绪时间，检查旧会话不能重放过期资料。

```bash
node scripts/knowledge-evaluation/capture.mjs "$RUN/config.json" updated "$RUN/results"
```

核对 Q56–Q59 后删除 D01，确认原编号的资料消失，复核旧会话。只在已授权的专用副本执行此步。

```bash
node scripts/knowledge-evaluation/capture.mjs "$RUN/config.json" deleted "$RUN/results"
```

最后一次执行 Q60 并汇总。更新和删除阶段在新提问之前会重读全部已生成的旧答案。只要送给模型的任一依据已经退役，即使最终回答没有引用它，也必须看到原消息编号、失效占位和空引用。仍有效的对照答案必须保留原文摘要和引用。每阶段 complete.json 的 lifecycle 按题列出 hidden、retained 及退役依据。coverage 统计本次修订或删除实际影响的旧回答数，controls 统计仍有效的对照数。不同版本可影响同一答案，各列不能相加。删除阶段仅统计 D01@2，之前因 D01@1 失效的旧回答不能作为本次删除的证据。若没有旧答案用到对应版本，标为未覆盖，不得由空列表推断通过。

每阶段前后都从群主接口检查全部标题、正文、编号和修订号。脚本按服务端真实编号与正文重新计算版本摘要，按群、文档、修订、摘要四项匹配。无法映射、权限不符、错误回退、响应异常或记录缺失时停止，后续问题记为未执行。保留 stopped.json 与已采集记录，按失败或超时报告，不能补零或删掉失败题再比较。若目录创建或权限失败，只有退出状态可用。保留失败轮次，从全新副本和目录重做，禁止覆盖旧记录。

## 核对证据与评分

每题只用题目原文作为检索短语。词法路径使用精确子串匹配，完整问句的命中率可能很低，结果只代表这一策略。索引路径是经过权限和修订校验的索引候选优先、词法候选在后的混合排序。候选按合并去重后的顺序计分。检索时间从当前轮检索前到水合结束，包含成员校验和调用等待。端到端时间从建会话至首次读取正文，另一次历史重读不计入。模型来源是送入推理适配层的资料，不能单凭此证明外部供应商实际收到的内容。

每个阶段结束时，复核人用同一测试账号在受控客户端核对每题会话。阶段文件提供会话编号、答案摘要和逐条引用。答案摘要按 UTF-8 编码的 JSON.stringify(回答字符串) 求 SHA-256。只在授权环境内核对原文，在修订或删除前留存脱敏判断。后续重读可能因权限与版本变化隐藏旧答案。分开记录复核人、时间、疑点和裁决。即时的两次 HTTP 读取不能证明跨设备恢复或退群后的历史安全。

保留 observed.json 与 review.json 原件，复制 review.json 为 decisions.json。逐题填写 checked、生成答案的 pointsCorrect、每条引用的 supported、额外未标注主张的 extraDelivery 和 extraHistory。两份数组填实际来源，无法识别时用 unknown-1 等唯一编号。确定没有额外主张才填空数组。未核实时保持 null。复核程序不允许换掉原引用或把未经核对的行当作已通过。

```bash
node scripts/knowledge-evaluation/review.mjs "$RUN/results/observed.json" "$RUN/results/decisions.json" "$RUN/results/scored.json"
node scripts/knowledge-evaluation/score.mjs "$LEXICAL/results/scored.json" "$INDEX/results/scored.json" "$OUTAGE/results/scored.json"
```

最后一行只在 LEXICAL、INDEX、OUTAGE 分别指向三轮目录时执行。报告须同时披露覆盖数、失败与未执行项目、人工复核和每种路径出现次数。对照通过只说明证据符合配对规则。不得把合成测试分数、登记成功或无引用拒答计为模型效果。
