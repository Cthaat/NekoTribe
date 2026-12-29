# NekoTribe AI 智能社区与全栈工程 · 毕设及简历项目完善计划

**[dev-p4 最终交接与独立验收任务书](14-dev-p4-final-handoff.md)** · 四端 M6 固定快照、CI 账本、迁移与配置、五阶段验收及回执

**主计划** · [附录一 · 代码审查](01-code-review.md) · [附录二 · 功能对照](02-feature-matrix.md) · [附录三 · 毕设与简历](03-thesis-and-resume.md)

**[R10 任务书与答辩范围冻结表](06-task-progress-R10.md)** · [通知交付](04-notification-delivery.md) · [群问答演示](05-knowledge-resume-demo.md) · [实验手册](experiment/README.md)

答辩范围以任务书的冻结表为准。下文保留原商业化计划和首轮审查，后续实施记录见第五节。严格签收仍以各版本的 `parity.json` 和实际验收记录为准。

把 NekoTribe 打造成一个能检索社区资料、给出可核对引用、随用户权限变化更新可见内容的 AI 智能社区。用 Web 与 Flutter 展示用户体验，用 Nuxt、Go、Rust 三套后端的行为对照展示全栈工程能力。

## 审查范围

- 核对 Nuxt Web、Flutter 与 Nuxt、Go、Rust 三套后端。追踪页面入口、请求与响应、数据读写、实时事件和失败后的提示。
- 对照项目需求、接口约定和路线图，检查数据、网关、媒体及 AI 等依赖。区分已发现的问题、功能缺口、有意关闭的能力和需要运行才能确认的事项。
- 仅在本地读取项目文件。保留未提交改动，不启动 Docker、服务、构建或测试，不执行部署或开发。

[附录一 · 代码审查发现与修复验收清单](01-code-review.md)

## 本地版本基线

本次按现场工作树判断。Nuxt、Go 和 Rust 有未提交变动，单看提交记录会遗漏这些差异。未联网核对远端。

| 目录 | 本地分支 | HEAD 简写 | 工作树 |
| --- | --- | --- | --- |
| nuxt | master | 5f368e63 | 有改动 |
| flutter | Flutter | b1f509c1 | 干净 |
| go | codex/go | ec6fb1de | 有改动及未跟踪文件 |
| rust | Rust | dedd0dd4 | 有改动 |
| SentimentFlow | main | 744b7a44 | 干净 |

[附录二 · 158 项功能与五端实现登记对照表](02-feature-matrix.md)

## 已确定的方向

已确定以 AI 智能社区与全栈工程作为毕业设计和简历项目方向，按商业产品标准做全项目完善。建议以具备权限控制的检索增强生成（RAG）为核心，创作、群运营和审核作为辅助场景。三后端验证用于说明业务一致性和工程取舍。

[附录三 · 毕设选题、实验设计、答辩与简历](03-thesis-and-resume.md)

## 一、从一条群知识问答展示全栈设计

例如，群主把实验室开放时间从 18 点改成 19 点。成员在 Web 提问，能看到回答依据和版本，回到 Flutter 能继续查看当前有权访问的内容。退群后重新打开会话，旧回答也必须按当前权限处理。论文可用这个例子解释为什么检索命中后还要复核来源和成员资格。

**取舍建议**　把可靠的社区功能作为演示基础。集中完成一条可量化的主线，其他模块保留清单和独立验收结果。暂时无法验证的新入口应明确标记或限制展示。已有三套后端可用于相同业务的行为比较，答辩现场只运行已证实可用的组合。

### AI 场景的优先级与实现边界

| 场景 | 使用者和操作 | 复用的项目入口 | 计划补齐与验收 |
| --- | --- | --- | --- |
| 核心 · 社区问答 | 用户选择公开、个人或群内范围，核对引用 | ai/knowledge.vue、knowledge-generate、knowledge-service.ts | 固定会话范围，补 Flutter 群资料引用。验证无证据、文档修订、退群和索引离线 |
| 重点 · 创作 | 作者选择公开讨论，审阅材料并请求草稿 | ai/writing.vue、AiConversation.vue、ai_writing_screen.dart | 复查可见性，取消和超限不丢草稿，普通发帖仍由本人确认 |
| 扩展 · 群运营 | 管理员按公开素材生成 FAQ 或活动策划 | GroupDraftPanel.vue、group-generate、ai_group_draft_screen.dart | 复核群管理身份，资料不足时提示待确认，不自动发布 |
| 扩展 · 审核辅助 | 审核员查看建议、提供反馈、独立作出处置 | ModerationAdvicePanel.vue、moderation-generate、moderation_advice_dialog.dart | 同建议重复评分不增加样本，业务处置与评分互相独立 |

**技术方案建议**　客户端固定会话范围并展示资料来源。服务端在检索之前核对身份、资料范围和模型授权。词法检索与索引只提供候选，按业务库中的当前版本复核后再送给获准使用的模型。交付和历史读取时再次核验。索引离线时保留同范围的可用检索，证据不足就明确提示，模型失败与无证据分开显示。

**研究重点**　比较同一批问题在词法检索和索引辅助检索下的前五命中率、引用正确率、无依据拒答率和 P95 延迟。分别检查交给模型、返回给客户端和恢复历史三处的越权或失效来源。权限样例有一次违规就暂停该路径演示，定位后重新取证。

依据见 `nuxt/specifications/requirements/ai-knowledge-scope.md`、`ai-product-scope.md`、`ai-group-draft.md`、`ai-moderation-feedback.md` 与 `nuxt/specifications/drafts/b23/contract.md`。接口和组件已存在，实际模型与设备组合尚未运行。

### 全项目修复顺序

| 级别 | 当前审查结论 | 先做什么 | 验收证据 |
| --- | --- | --- | --- |
| P0 | 导出可能误报成功，Flutter 新入口未完成保存 | 对齐真实快照、失败和保存结果 | 三端同一非空账号导出，两客户端可重新打开 |
| P0 | 分享预览可能命中示例，部分存储依赖配置 | 隔离样例、核实正式环境持久化和开关 | 同号真实对象、重启、依赖故障的实际结果 |
| P0 主线 | Flutter 缺群文档引用适配，生成受配置与权限限制 | 先补解析与历史，再启用能力声明 | 授权命中、修订、退群、索引故障四组证据 |
| P1 | 串帖标识、列表分页及推送链路不完整 | 分开处理，优先跨端可见的断点 | 真实串帖可找回、超过 50 条可继续读、投递有回执 |
| P1 | 功能表和部分发布文档滞后 | 校正 13 项未审查记录及过时状态 | 每项有代码入口、测试范围、版本和待办 |
| P2 | 个人封面、到期状态、普通帖表情仍为候选 | 完成主线后评估用户价值 | 单独需求、权限和验收样例 |

这些判断来自工作树、接口与数据访问代码的交叉核对。158 项功能已全部列入对照表，重点链路做了源代码追踪。未逐行评审所有文件，未运行任何业务场景。历史发布记录、功能登记和静态文件存在都不能证明本版已通过。

## 二、分阶段实施建议

以下按一人约 8 周安排，是便于取舍的工作量假设。第 1 周先确认可用时间和外部环境。双端与三后端全面商业化的剩余工作单独排期，不在 8 周内承诺全部上线。

| 周次 | 主要工作 | 依赖 | 阶段交付 |
| --- | --- | --- | --- |
| 第 1 周 | 明确个人贡献、资料范围和 AI 实验条件，选定可演示组合 | 保留工作树差异，核对索引、模型、设备及数据授权 | 选题、版本表、角色表、实验样本初稿、可用能力清单 |
| 第 2 周 | 明确群文档引用与权限规则，处理影响演示的导出、预览及持久化问题 | 区分核心流程和可临时关闭的扩展 | 已核实的主路径、A01–A04 修复或隔离记录、问题样例 |
| 第 3 周 | 群主维护资料，Web 成员提问，核实来源版本与退群行为 | 获准使用的合成资料、模型及词法检索路径 | 有据回答、无依据拒答、修订和撤权四类样例 |
| 第 4 周 | 补 Flutter 引用与会话恢复，Go、Rust 复用同组场景 | 确定引用结构、旧端兼容及能力声明 | 六种组合按实际证据登记，重点记录旧内容处理差异 |
| 第 5 周 | 打通 AI 写作到人工发布，选做群运营、审核反馈及消息恢复 | 核心问答与账号范围已稳定 | 端到端录屏初稿、人工确认与失败处理记录 |
| 第 6 周 | 冻结样本，完成检索质量、权限变化及三后端行为对照 | 固定数据、代码、模型与检索配置 | 原始数据、分组图表、错误分析。有余力再进行性能对照 |
| 第 7 周 | 修复实测问题、复测受影响组合并完成论文初稿 | 失败样例与脱敏日志 | 复测记录、方法与局限、可追溯的实验结论 |
| 第 8 周 | 冻结答辩版，整理项目说明、简历与答辩材料 | 核实个人贡献与可公开范围 | 可重放演示、备用录屏、架构图、实验表和答辩问题清单 |

**时间不足时**　优先保留 Web 和一套后端的群知识问答、Flutter 基础协作、权限反例及可复现实验。依次缩减界面扩展、新社交能力和大规模压测。若模型暂不可用，先完成检索命中率与权限变化实验，保留真实生成和引用准确性待验证，不把模拟回答写入论文结果。

**开发顺序**　先约定请求、响应、错误、权限和兼容样例，再调整数据结构与三套后端，随后更新 Web 和 Flutter。最后验证网关与旧客户端。数据库扩展应先兼容旧版本，先停用新入口再回退应用，避免回退时丢失新数据。保留原有同步导出等稳定路径直至替代方案验收。

## 三、前后端专项清单

下列是各模块接下来的检查和改进任务。除附录一已定位的问题，其余为验证建议。每条需保留成功、失败和权限变化场景。已满足的能力只补证据，避免重写。

### 用户端与业务服务

| 模块 | 当前基础与建议动作 | 通过条件 |
| --- | --- | --- |
| 账号与会话 | auth、passkey-auth、github-oauth 已有实现。核对邮件验证码、二次验证、撤销和重置密码后缓存 | 失效会话不能继续读旧账号，切换账号无串数据，重复提交有提示 |
| 发布与互动 | 复用 post-drafts、post-polls、post-revision 和 bookmark-collections。补冲突、断网与失败反馈 | 草稿可找回，重复点赞不重复计数，编辑冲突保留本地内容，删除后各入口一致 |
| 信息流与搜索 | 已有 discover、tags、群组深链、AppGlobalSearch 和 Flutter 全局搜索。核对历史隔离与分页 | 旧链接和搜索结果按当前可见性展示，空结果有退出路径，返回保持位置 |
| 群组 | 覆盖邀请、申请、审批、禁言、群主移交、解散与群帖收藏 | 成员和群主权限变更同步反映在群帖、文档、聊天与深链 |
| 聊天与通知 | 复用 WebSocket、Redis、未读汇总和历史接口，区分站内通知与离线推送 | 断线恢复不重不漏，双端已读收敛，撤回和静音可解释 |
| 语音视频 | 区分呼叫状态、通话记录、信令和真实媒体。核对不同网络、权限拒绝和取消 | 真实设备双方音视频及挂断可复核，失败不遗留占线和错误记录 |
| 文件与媒体 | 复用 multipart、预览、私有媒体绑定和 media-delete-outbox | 中断后可恢复，重复完成不会重复入库，删除任务可补偿，失效附件不再出现 |
| 个人中心 | 整合个人资源、导出、收藏列表、界面偏好、反馈与账号注销提示 | 保存后重开可恢复，取消不报成功，账号切换后旧文件信息清空 |

### 体验与可访问性

Web 已有 AppCommandPalette、Lightbox、NewPostsPill、ReadingProgressBar 和 SkeletonSwap，Flutter 已有 media_lightbox。优先修复焦点、滚动和状态一致性。别把界面完整度等同于动画数量。

- Web 以键盘完成搜索、开帖、关闭弹窗和返回。检查焦点恢复、窄屏导航、空状态、长用户名、失败重试和弱网重复提交。
- Flutter 优先覆盖 Android 手机、平板横竖屏与 Windows 窗口。核对返回键、键盘遮挡、文件保存、前后台切换和大字号。用真实设备记录卡顿与崩溃信息。
- 双端保留减少动态效果模式。检查屏幕阅读标签、对比度和加载提示。对比长信息流、图片灯箱和聊天列表的帧时间与内存，取得基线后再定优化目标。

### 审核、AI 与运维

| 领域 | 可复用入口 | 下一步与验收 |
| --- | --- | --- |
| 内容治理 | Nuxt moderation 下的 users、content、reports、settings、ai 和 Flutter moderation | 从举报到处置、通知、申诉、复核、解封走一遍。检查角色、操作原因、时间与目标记录 |
| AI 运营 | moderation/ai.vue、ai_operations_tab.dart、模型配置和运行审计 | 对照模型可用、配额耗尽、索引延迟和反馈。让用户知道能否重试，管理员能定位原因 |
| AI 辅助功能 | 写作、翻译、帖子摘要、频道摘要、视觉输入、群运营和审核建议 | 各选一个带权限边界的样例，审核保持人工决策，模型失败不阻塞普通发布 |
| 数据层 | Oracle 结构目录、迁移脚本、Redis、Qdrant、媒体存储 | 建立版本兼容表，核对重复迁移、并发写、失效重建、备份恢复及索引重建。只在隔离副本验证 |
| 网关 | nginx/nginx.conf 与 nginx/nginx.compose.conf 可见 120 秒代理超时、500m 请求体配置 | 联查应用上传限制和代理层，验证分片、长连接、流式响应和跨源能力头。配置文件不代表线上值 |
| 可观测性 | /api/ready、服务日志、CI 及现有 benchmark | 区分进程存活、Oracle 与 Redis 就绪、AI 可用。就绪契约要求两秒内成功或明确 503。记录慢请求、队列积压和失败告警 |
| 发布与恢复 | nuxt/.github/workflows、各端发布包和配置样例 | 生成跨分支版本表、回退步骤、数据恢复记录。安装包和接口组合逐一登记，公开材料移除私密配置 |

## 四、验收、证据和交付边界

以下均为后续获准后在独立服务器与真实客户端执行的计划。本轮没有运行项目、启动 Docker、安装依赖、联网拉代码或改动项目文件，也没有重启此前暂停的验收批次。

| 客户端 | Nuxt API | Go API | Rust API |
| --- | --- | --- | --- |
| Nuxt Web | 未运行 | 未运行 | 未运行 |
| Flutter | 未运行 | 未运行 | 未运行 |

每格先验证账号登录、发帖互动、群组、检索与引用、消息恢复、导出及权限变化。Flutter 按设备另附结果。只有已执行且符合预期的场景计通过，失败需附异常与复现步骤，缺配置标阻塞，未执行单列。

**未来测试交接**　固定仓库、分支、完整提交、依赖版本、样例和命令。服务器从 GitHub 拉取已授权候选，返回实际版本、退出码、脱敏日志、失败子项、原始数据与录屏。未提交差异未进入服务器时，不将结果外推到本机工作树。

**本次检查的本地 HEAD**

- Nuxt master  `5f368e63ade6eda394379523c9928890bd4b5d86`
- Flutter  `b1f509c1e91bec95a0eea3d7f48ffa6fa5530611`
- Go codex/go  `ec6fb1defcfb9216b80d5c79fe93ddc74b153187`
- Rust  `dedd0dd409e271c0af20b2a6194be145d68ba6bf`
- SentimentFlow main  `744b7a448588266f1c54b1d1db38e07ae7e0894e`

Nuxt 本地差异涉及帖子修订、预览、认证和配置测试；Go 涉及通话历史、运行时、结构就绪、启动脚本及未跟踪测试；Rust 涉及就绪和启动脚本。实施前需判定这些差异的归属并保留，不能覆盖。审查未读取账号凭据、上传文件内容或个人业务数据。

**答辩版完成标准**　演示路径具备可重放证据，未通过项如实披露，权限反例可复查，实验原始数据与图表一致，个人贡献能追溯到提交或设计记录，现场有明确的备用方案。

**商业发布的后续标准**　所有公开入口真实可用或清楚标为不可用，关键持久化、权限、升级、恢复、监控和故障处理已有证据，支持的组合经过验证。通过毕业答辩不自动等于达到商业发布条件。

## 五、实施记录

计划已启动。上述基线和六种组合表保留初次只读审查状态。[群知识问答实验手册](experiment/README.md) 收录合成资料、60 道标注问题和独立服务器评分方法。题目仍需人工复核，尚无真实模型实验结果。

工程轮次 A1–A6 与附录一的 A01–A10 是两套编号。工程轮次通过不能抵扣业务验收。

| 工作项 | 已有证据 | 待补证据 |
| --- | --- | --- |
| 工程 A5 | 独立服务器 e50425da，3008 通过、0 失败、12 条件跳过。Compose 另测 4 项通过 | 按环境保留跳过项 |
| 工程 A6 | [afea519f 远程检查](https://github.com/Cthaat/NekoTribe/actions/runs/52197655072) 与独立服务器自动化通过。全量 3010 通过、0 失败、12 条件跳过。专项 180、运行时 7、Compose 4 分列。最大客户端脚本 484918 字节，Sharp 0.35.6 和产物内 libvips 8.18.8 验证通过 | 浏览器实际加载与刷新、12 项条件用例。分包体积不能直接证明首屏提速 |
| A01–A06 早期合成 | 独立服务器核对 13 个 PR 和四端源树成功。Nuxt 70e214c2、Go 2fd09d63、Rust a71fa151、Flutter fe52c859 为 tree 简写。文档 #335 单独统计 | 组合 Nuxt 阶段 uVM 停止，原因未明。四端自动化均未得出完整结论。原阶段二按持久日志续测，不能与 R8 混用 |
| 附录 A05 | [Flutter #322](https://github.com/Cthaat/NekoTribe/pull/322) 与 [Nuxt #323](https://github.com/Cthaat/NekoTribe/pull/323) 有客户端、预检和引用回归用例。[双人复核表 #347](https://github.com/Cthaat/NekoTribe/pull/347) 已通过[题目、资料、角色和阶段一致性检查](https://github.com/Cthaat/NekoTribe/actions/runs/52215693792)。分发与裁决见[主持人说明](experiment/review/README.md)。[Nuxt #356](https://github.com/Cthaat/NekoTribe/pull/356) 在 R4 之上补齐[三阶段采集与历史重读](experiment/capture.md)。[4b6b4ad8 的 CI](https://github.com/Cthaat/NekoTribe/actions/runs/52223310193) 通过，知识问答专项 29 项通过。60 题为合成流程演练，未产生真实模型分数。[Web #361](https://github.com/Cthaat/NekoTribe/pull/361) 和 [Flutter #360](https://github.com/Cthaat/NekoTribe/pull/360) 补充回前台复核，两端 CI 通过。见[答辩流程图、回归证据和取证表](05-knowledge-resume-demo.md) | 两位独立复核人标注与分歧裁决、同一资料的真实两端恢复、修订、退群、授权模型和索引故障 |
| A05 同题对照 R10 | [Nuxt #371](https://github.com/Cthaat/NekoTribe/pull/371) 在 R9 上补齐[双人裁决、冻结和逐题对照报告](experiment/report.md)，沿用另三端提交。首轮 CI 暴露裁决表与原始意见共用嵌套对象，已改为独立副本。[c979c3e2 CI](https://github.com/Cthaat/NekoTribe/actions/runs/52231926343) 的知识问答专项 33 项通过，0 失败，0 跳过。表、语料与标准标注未变 | 两名复核人独立填写，主持人逐条裁决后冻结。词法、索引、受控故障三轮需在同一快照和批准条件下完成，再核对历史覆盖、客户端与权限证据。合成回归不能用于填写论文结果 |
| 附录 A01–A02 | 导出快照与保存候选 [Nuxt #326](https://github.com/Cthaat/NekoTribe/pull/326)、[Go #328](https://github.com/Cthaat/NekoTribe/pull/328)、[Rust #329](https://github.com/Cthaat/NekoTribe/pull/329)、[Flutter #325](https://github.com/Cthaat/NekoTribe/pull/325) 分支 CI 已通过。R7 的 [Nuxt #363](https://github.com/Cthaat/NekoTribe/pull/363)、[Go #364](https://github.com/Cthaat/NekoTribe/pull/364)、[Rust #362](https://github.com/Cthaat/NekoTribe/pull/362) 统一 Oracle UTC 计时并核对清理行数和事务提交。[Nuxt](https://github.com/Cthaat/NekoTribe/actions/runs/52226516512)、[Go](https://github.com/Cthaat/NekoTribe/actions/runs/52226518035)、[Rust](https://github.com/Cthaat/NekoTribe/actions/runs/52226516517) 自动化检查通过 | 旧记录时区、跨后端 24 小时边界、清理后两个产物字段均为空、同账号三种格式、真实 Oracle 并发与重启、Android 和 Windows 重新打开 |
| A01–A02 队列 R8 | [Nuxt #367](https://github.com/Cthaat/NekoTribe/pull/367)、[Go #366](https://github.com/Cthaat/NekoTribe/pull/366)、[Rust #368](https://github.com/Cthaat/NekoTribe/pull/368)、[Flutter #365](https://github.com/Cthaat/NekoTribe/pull/365) 已推送草稿。四端 CI 通过。详见[队列启用、快照与找回约定](https://github.com/Cthaat/NekoTribe/blob/071521663c783a6bad3e93e2cc192ec4b66f0114/specifications/drafts/b31/contract.md)。队列按配置启用，默认仍在请求内生成 | 隔离 Oracle 真实领取、锁释放、重启、并发去重、清理及双端找回。处理进程未部署。失败任务在后续扫描重试直到到期，尚无独立永久失败状态 |
| 附录 A03 | 公开预览接口 [Nuxt #327](https://github.com/Cthaat/NekoTribe/pull/327)、[Go #330](https://github.com/Cthaat/NekoTribe/pull/330)、[Rust #331](https://github.com/Cthaat/NekoTribe/pull/331) 分支 CI 已通过。[分享页 #343](https://github.com/Cthaat/NekoTribe/pull/343) 已在 [GitHub CI](https://github.com/Cthaat/NekoTribe/actions/runs/52214918642) 用构建产物和模拟元数据接口验证匿名 HTML、图标、撤回与受保护路由。CI 未连接 Redis | 真实三后端公开性、缓存撤回、登录与二次验证后回跳、浏览器水合及多语言链接 |
| 附录 A04 | #326、#328、#329 与 [Rust #332](https://github.com/Cthaat/NekoTribe/pull/332) 覆盖持久化失败处理和部分数据库结构校验。R3 增加 [Go 版本和功能校验](https://github.com/Cthaat/NekoTribe/commit/70c171ba0c3e0548d5f68d870f1a7bdde2e27486) 与 [Rust 群帖收藏和反馈索引校验](https://github.com/Cthaat/NekoTribe/commit/292e7d730e8181c174ad2d6ef81ede3430ad338e) | 三端开关、Oracle 索引、双实例读写、就绪信号与故障恢复。合并前核对本地 Go 和 Rust 的未提交改动 |
| 附录 A06 | [Web #333](https://github.com/Cthaat/NekoTribe/pull/333) 和 [Flutter #334](https://github.com/Cthaat/NekoTribe/pull/334) 分支 CI 已通过。普通帖入口已移除，创建后用串内成员编号重新读取 | 同号异作者、删除、换号及旧响应。需在实际设备上从列表重新找到串帖 |
| 附录 A07 | [Go #336](https://github.com/Cthaat/NekoTribe/pull/336)、[Rust #337](https://github.com/Cthaat/NekoTribe/pull/337)、[Nuxt #338](https://github.com/Cthaat/NekoTribe/pull/338)、[Flutter #339](https://github.com/Cthaat/NekoTribe/pull/339) 四端分支 CI 已通过，集成候选包含 A01–A06 历史。增加双来源分页、成员搜索与个人页操作，串帖重读检查可见性 | 真实 Oracle 同刻同号边界与跨后端续读、并发成员上限、授权变化、双端实际操作 |
| 附录 A08 | [Web #340](https://github.com/Cthaat/NekoTribe/pull/340) 与 [Flutter #341](https://github.com/Cthaat/NekoTribe/pull/341) 分支 CI 已通过。移除手填密钥，核对删除回执并清理换号状态。[Nuxt #344](https://github.com/Cthaat/NekoTribe/pull/344)、[Go #345](https://github.com/Cthaat/NekoTribe/pull/345)、[Rust #346](https://github.com/Cthaat/NekoTribe/pull/346) 订阅事务回归 CI 已通过。R3 联合草稿 #348–#351 增加端点唯一索引、跨账号冲突处理和 113 步清单。R4 #352–#355 接入分类提醒和免打扰，补齐 Flutter 开关与 Web 时段草稿。四端分支 CI 通过。详见[通知渠道与验收对照](04-notification-delivery.md) | 隔离 Oracle 升级与跨账号争用、并发配额与重复删除、浏览器订阅持有证明、真实跨实例静默与未读同步、发送器与真实设备回执 |
| A08 单次回执 R9 | [Nuxt #369](https://github.com/Cthaat/NekoTribe/pull/369) 和 [Go #370](https://github.com/Cthaat/NekoTribe/pull/370) 草稿 CI 通过，Rust 与 Flutter 沿用 R8。增加密钥轮换保护、单窗口回执和发送前后重查。见[操作边界](04-notification-delivery.md#r9-单次浏览器回执) | 默认关闭。真实服务商受理与浏览器回执仍待单次授权验收。正式业务投递队列、去重与重试另行实施 |
| 附录 A09 | [#335 逐项审查清单](https://github.com/Cthaat/NekoTribe/blob/2cd3f5a2e3282f4e44dabef3e0743b830a40e713/specifications/review-backlog.md) 独立服务器已核对文档范围与 A6 台账，13 个待审功能和 496 条待分类来源仍保留原状态。组合候选另含 #343 的图标路由，预计共 497 条待分类来源。[#342](https://github.com/Cthaat/NekoTribe/pull/342) 将七项已有部分客户端实现的登记更新为进行中，附源码和测试入口，[分支 CI](https://github.com/Cthaat/NekoTribe/actions/runs/52211852151) 已通过 | 全工作区校验、核对原待办和多端业务实测。未改后端、审查状态或验收记录 |
| 附录 A10 | 个人封面、到期状态、普通帖表情按原计划列为增强候选 | 短信、真实支付、退款未纳入当前演示承诺 |
| 论文与发布 | [实验、答辩与简历约定](03-thesis-and-resume.md) | 人工定稿、原始实验记录、对照分析、个人贡献核实、录屏和发布恢复证据 |
