# 从双人标注到同题对照

[实验手册](README.md) · [复核主持人说明](review/README.md) · [隔离采集](capture.md)

这套工具面向 Nuxt 的三条件实验。可以先在没有模型和数据库的服务器完成标注核对。涉及模型的部分须另有许可、隔离环境和费用上限。以下命令在同一份干净的 Nuxt 检出目录执行。只使用仓库外的私密目录保存工作人员提交的原始表、裁决和答卷。不要将它们发往公共工单、模型或版本库。

## 一、复核人员填写

每位复核人只收本人一份空白 Markdown 表。不要发送主持人的编号表或标准标注。除以下内容外保持表格结构、语料和题面不变。填写过程中保留原始文件，完成后分别交给主持人。

- 第一行信息中用英文、数字、短横线或下划线填写匿名代号，首位用字母或数字，最多 40 位。日期格式为 YYYY-MM-DD。把完成数改成实际题数，保留分母。
- 依表内规则填写 answer、refuse 或 deny，填写来源、必要事实或原因、容易误用的来源。来源使用 D01@1 这样的标识，多项可用顿号分隔。没有来源填“无”。歧义栏可空，其他栏不能空。每个格子写在一行，不使用竖线。
- 完成检查后将末尾三个方框勾为 `[x]`。不填真实姓名、账号或联系方式。

## 二、主持人对表和裁决

在服务器设置下列私密目录，将收齐的两个文件按原代号存成 A.md 和 B.md。不要在 Git 工作树内填写。

```bash
umask 077
export PACKET="$(mktemp -d "$HOME/a05-packet-XXXXXXXX")"
git rev-parse HEAD
git status --short
```

```bash
node scripts/knowledge-evaluation/labels.mjs check "$PACKET/A.md" "$PACKET/B.md"
node scripts/knowledge-evaluation/labels.mjs prepare "$PACKET/A.md" "$PACKET/B.md" "$PACKET/rulings.json"
```

check 输出双方缺题编号、结构和提交信息是否齐备、判定及来源集合一致率。判定一致分母为两人都填完的题数。来源一致分母仅含双方均判为 answer 的题，忽略顺序。零分母为 null。空表、未勾选确认、同名代号、改过题目、录错版本或缺题均不能进入下一步。已存在的输出文件不会被覆盖。

prepare 依据主持人表恢复题号，保留两人原始判断与目前的标注。flags 标出两人判定不同、来源集合差异、与草案不符、填写了歧义等情况。即使两人都赞成同一个错误版本，也需核实。容易误用的来源用于提醒，不能直接当成禁止访问的证据。程序不判断同义表述。

主持人手工填写 rulings.json。填写 chair 匿名代号和 date 日期，日期不早于两份表。逐题复查权限、必要事实、来源、修订号与禁用范围。factsAgree 填两份表的事实或拒绝原因在语义上是否等价。只有最终决定保留当前标注才将 confirmDraft 改为 true。有 flags 或语义不一致时在 reason 中记录争议、原文依据和裁决。不得修改其他字段或重排键。若必须修改标准，保留原件，另版修订并复核，待新版本固定后重新生成裁决，不能为了生成报告勾选未解决的题。

```bash
node scripts/knowledge-evaluation/labels.mjs freeze "$PACKET/A.md" "$PACKET/B.md" "$PACKET/rulings.json" "$(git rev-parse HEAD)" "$PACKET/freeze.json"
```

将命令最后输出的 labels 摘要填到三轮 config.json 的同名字段中，提交号也使用冻结版本。摘要按解析后的 JSON 计算，不能直接替换成文件字节摘要。冻结清单只用于对照版本，不能替代原始记录、人的签名、模型许可或实验审批。

## 三、采集与生成报告

按[采集步骤](capture.md)完成 lexical、index 和 outage。三种条件从同一初始副本开始，群、角色和资料的原始编号需一致。采集以摘要记录初始映射和三阶段完成文件。独立保留每轮 observed.json、人工填写的 decisions.json 和由 review.mjs 生成的 scored.json。旧记录无这些绑定信息时仍可单独评分，不要事后补写摘要。

将 LEXICAL、INDEX、OUTAGE 设为三次采集的运行目录，各目录下应有 results 子目录。以下命令不会调用模型或服务。

```bash
node scripts/knowledge-evaluation/score.mjs "$LEXICAL/results/scored.json" "$INDEX/results/scored.json" "$OUTAGE/results/scored.json" > "$PACKET/paired.json"
node scripts/knowledge-evaluation/report.mjs "$PACKET" "$LEXICAL/results" "$INDEX/results" "$OUTAGE/results" "$PACKET/report.md"
```

若任一步失败，停止引用该轮对照。检查版本、权限、失败与缺失证据，保留原始资料。report.mjs 重新核对表格和冻结清单，重算阶段证据、历史隐藏及对照数量，使用人工决议重放评分，并核对三轮检索条件。旧记录被误用、存在违规来源、无有效索引命中、停在采集中途或缺少裁决时均不能产出正式对照表。

- 排名按实际 candidates 顺序取前五个位置。每题只取首个符合标准来源及修订号的名次 r。正式采集拒绝重复引用，离线旧记录中重复项不重复得分，也不能让第六位递补。越权或失效来源仍触发原有阻断。
- 只统计标准可回答题。完整题库中直接 20、改写 15、版本 4，合计 39。hitAt1 与 hitAt5 给出分子、分母和比率。mrrAt5 是每题 1/r 的平均值，未命中记 0，零分母记 null，最终保留四位小数。结果在 byCategory 和 overall 中，合成离线自测则在 groups 与 groups.all 中。
- paired.json 的 paired 按题号给出每个条件相对 lexical 的变化。二元指标改善记 1，退步记 -1，不变记 0。MRR@5 按倒数排名差的正负列出得失，先使用未舍入值算平均差，再对外输出四位小数。耗时先算同题差再取中位数和 P95。
- 可在新的私密目录用已有 scored.json 和完整原始证据重新评分。保留原采集提交与标签冻结信息，另记后处理工具提交。禁止覆盖原报告或把离线自测当作模型成绩。
- report.md 给出五组结果、引用品质、路径、回退、耗时、逐题得失和资料变更后重读覆盖。每个退役版本与有效对照的零样本必须单列，不能宣称验证通过。题号线索可重叠，回看记录后再归因。
- 程序只验证所交材料的一致性。报告还需附脱敏环境与审批记录、真实索引和故障证据、退群与展示回归。小样本不能外推到线上，也不能用合成测试结果代替实验数据。
