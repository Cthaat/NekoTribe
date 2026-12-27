# 附录一 · 代码审查发现与修复验收清单

[主计划](README.md) · **附录一 · 代码审查** · [附录二 · 功能对照](02-feature-matrix.md) · [附录三 · 毕设与简历](03-thesis-and-resume.md)

本附录以 C:/Code/NekoTribe 当前文件为准。路径均相对该目录，行号会随改动变化。P0 表示会破坏数据可信度、演示或发布承诺，P1 表示重要功能缺口，P2 表示增强候选。仅有静态证据的风险要先复现再定性。

## 01　先保护数据与演示可信度

### A01 · P0　异步导出可能生成空内容并报告成功

Go 的 b31BuildExportPayload 和 Rust 的 build_payload 只接收账号、格式和时间，JSON 与 ZIP 的帖子内容为空，Markdown 只有概况。Nuxt 对读取快照失败返回空帖子与收藏。三者都有直接生成就绪结果的路径。此结论限于 B3.1 异步接口，原有个人资源导出另有实现。

证据见 `go/internal/server/b31_async_exports.go:30–44`、`go/internal/server/b31_oracle.go:983–988`、`rust/src/b31/async_exports.rs:62–95`、`rust/src/b31/oracle_store.rs:839–859`、`nuxt/server/handlers/b31/account-exports.post.ts:11–15` 和 `nuxt/server/services/b31/oracle-store.ts:853–861`。

建议复用各端已有的本人资源查询规则。先定义快照时间、帖子范围、字段和格式，再让任务在产物完整写入后进入 ready。区分真实空账户与读取失败。若保留异步语义，持久化任务、领取和失败恢复，对同账号活跃任务做互斥。短期无法保证时，保留已验证的同步入口，关闭有问题的新入口。

验收用两名账号及一名空账号。检查 JSON、Markdown 和解压后的 ZIP 正文与归属，模拟读取失败、重复提交、跨账号下载和 24 小时边界。按 `nuxt/specifications/drafts/b31/contract.md:69–81` 核对 40901、40401、41001 与产物清理。

### A02 · P0　Flutter 下载未完成文件交付

`flutter/lib/features/b31/presentation/b31_account_exports_sheet.dart:86–100,214–220` 仅把响应留在内存并显示类型与大小。对照 `flutter/lib/features/users/presentation/account_resources_screen.dart:53–72` 的 saveAttachment 和 `nuxt/app/components/b31/B31AccountExportsPanel.vue:73–87`。

建议复用现有保存能力，区分取消、写入失败和已保存。关掉页面后仍能从系统打开文件，切换账号不会残留旧数据。先验收 Android 和 Windows，其他目标平台按实际发布清单补证。

### A03 · P0　公开分享预览优先返回测试样例

三后端在真实查询之前查静态记录。若真实帖子编号为 101 或标签为 rust，可能出现示例标题、示例域名与真实对象不符。证据见 `nuxt/server/handlers/b32/og-meta.get.ts:17–37`、`nuxt/server/services/b32/og-etag.ts:84–108`、`go/internal/server/b32_og_etag.go:44–81,318–332`、`rust/src/b32/og_etag.rs:75–116,345–363`。

让样例只在测试中注入，正式请求走真实数据与公开可见性判断。覆盖同号、删除、隐藏、停用账号、普通更新、匿名重复请求和带登录态请求。三端对同一公开内容生成相同响应与 ETag，内容变化后旧标签失效，不可见时不返回旧预览。

另需检查真实分享页面。`nuxt/app/app.vue:18–28` 有站点级元数据，未确认按对象接入动态预览。用不执行 JavaScript 的请求比对两个公开页面的初始 HTML，检查标题、图片和规范链接。再将其中一条转为不可见，确认预览与缓存随之更新。

### A04 · P0　持久性与开关边界

B3.1 部分路径有进程内存储备选。是否会由实际部署配置触发尚未确认。见 `nuxt/server/services/b31/oracle-store.ts:116–129,899`、`go/internal/server/b31_oracle.go:26–68`、`go/internal/server/server.go:144`、`rust/src/b31/oracle_store.rs:216–221`、`rust/src/b31/async_exports.rs:216–232`。

在测试配置中显式允许模拟存储，正式环境缺持久化能力时返回明确错误并暴露就绪状态。验证实例 A 写入、实例 B 读取、重启后读取以及依赖掉线，确保不会误报成功。

B3.1、B3.2 的草案第 4 行均写默认关闭，代码默认开启。见 `nuxt/server/utils/b31-draft.ts:7`、`nuxt/server/services/b32/og-etag.ts:39`、`go/internal/server/b31_push_prefs.go:76`、`go/internal/server/b32_og_etag.go:89`、`rust/src/b31/mod.rs:12`、`rust/src/b32/og_etag.rs:52`。先确认正式发布意图，再同步文档、客户端、网关与服务端。未配置、显式开启及关闭三种状态都要检验。

## 02　打通核心产品功能

### A05 · P0 论文主线　Flutter 群文档管理与问答引用能力不同步

群主管理入口见 `flutter/lib/features/groups/presentation/group_manage_screen.dart:627–638`。`flutter/lib/features/ai/data/ai_writing_api.dart:240–265` 的引用解析依赖 id，未见群文档分支和能力声明。Web 在 `nuxt/app/api/v2/ai-knowledge.ts:11,47–49` 声明能力，`nuxt/app/components/AiConversation.vue:74` 识别 doc_id。

服务端 `nuxt/server/services/ai/knowledge-citations.ts:30` 对群文档返回 kind、group_id、doc_id、revision 和 version。`nuxt/specifications/drafts/b23/contract.md:53` 有旧端兼容约定，不能直接推断当前 Flutter 会崩溃。

先补 Flutter 展示、历史及严格解析，再对兼容组合启用 group-knowledge-doc-v1。确认跨源请求允许该头，旧版仍走受支持的资料范围。引用只显示被允许的元数据，不为普通成员添加群主全文管理入口。演示前必须跑通成员提问、版本变更、退群、旧会话恢复。

### A06 · P1　普通帖与串帖可能使用不相关的编号

`nuxt/server/services/b31/oracle-store.ts:518–546,563–570` 使用独立串帖记录。`nuxt/app/pages/tweet/[id].vue:933–951`、`flutter/lib/features/posts/presentation/post_detail_screen.dart:775–807` 从普通帖编号打开串帖。`nuxt/app/pages/account/settings.vue:51–54` 未消费创建后的标识，Flutter `b31_post_thread_sheet.dart:71–83` 成功后关闭。可能打不开或打开同号的其他可见串帖，需要实际复现。

建议先明确来源类型和 thread_id，在创建返回、列表和详情间传递同一锚点。普通帖无关联则隐藏入口。保留原始编号，避免批量重编号。用同号不同作者、删除、中途退群、重新登录以及创建后直达验证。

### A07 · P1　列表只展示前 50 条，添加成员仍依赖手填编号

`nuxt/server/services/b31/oracle-store.ts:73–94`、`go/internal/server/b31_oracle.go:423–444`、`rust/src/b31/oracle_store.rs:809` 固定截取 50 条。查询含可见性和拉黑过滤，未见该段联查成员账号有效状态。`nuxt/specifications/drafts/b31/contract.md:67` 要求活跃未删除成员和倒序分页。双端调用见 `nuxt/app/api/v2/b31-client.ts:239–249`、`flutter/lib/features/b31/data/b31_client_api.dart:653–663`。

先确定混合普通帖与串帖的唯一排序键，建议按时间、来源类别和编号生成游标，逐页重查访问范围。复用现有用户搜索添加成员并提供个人页入口，替代 `B31UserListsPanel.vue:372` 和 `b31_lists_sheet.dart:139–147` 的手填流程。用 51 条以上、同刻同号、停用、移除、拉黑及列表私有化验收。

### A08 · P1　订阅、免打扰与消息送达仍需串联

Web 有 `nuxt/app/components/b31/B31PushAndPrefsPanel.vue:77–115` 和 `nuxt/public/sw-push.js:1–25`，Flutter `b31_push_prefs_sheet.dart:117–126` 仍展示端点与密钥输入。三后端业务源码中未定位完整 Web Push 发送器，外部投递服务需另查。

偏好写入 n_user_notif_prefs，既有通知逻辑又读取其他设置。对照 `nuxt/server/services/b31/oracle-store.ts:662–672` 和 `nuxt/server/services/v2/notifications.ts:71–75`、`go/internal/server/b31_oracle.go:754` 和 `notification_store.go:9`、`rust/src/b31/oracle_store.rs:416` 和 `auth/session_repository.rs:919`。需要明确站内、实时与离线三个渠道各听哪份设置。

先逐渠道记录触发、读取偏好、入队、发送与回执位置，再决定复用外部服务或补发送器。Flutter 不向普通用户暴露手填密钥。用跨午夜免打扰、时区变化、取消订阅、重复事件、多设备和离线恢复验证。尚无真实回执时只承诺已确认的站内能力。

## 03　避免误判与重复开发

### A09 · P1　文档、登记表和配置滞后

`nuxt/specifications/README.md` 仍列 147 项、225 个操作。当前 `parity.json` 静态统计为 158 项、250 个去重操作，其中 149 项要求客户端跟踪，9 项无需客户端。13 项 review 为 unreviewed。路径登记、代码存在、集成通过各自独立，不用任一数字计算功能完成率。

| 登记对象 | implemented | in-progress | not-started | 无客户端记录 |
| --- | --- | --- | --- | --- |
| Nuxt 后端 | 41 | 111 | 6 | — |
| Go | 41 | 110 | 7 | — |
| Rust | 41 | 110 | 7 | — |
| Nuxt Web | 50 | 92 | 7 | 9 |
| Flutter | 72 | 70 | 7 | 9 |

两客户端登记未开始的七项为登录限流与告警、全局搜索、未读汇总、分片上传、收藏分组、帖子版本和聊天发现。后六项在两端已有对应文件。登录告警还可见 Go 的 login_alert_repository.go。逐项补入口、接口、读写效果和测试记录，保留缺失部分，禁止按文件名直接改成已验收。

13 项待审查涉及验证码核验、会话列表、发帖、删帖、编辑、转发、上传、媒体删除、本地存储、界面偏好、群帖收藏、用户反馈和 B3.1 持久化。先核写入和删除，再核展示与偏好。B3.3 在本次所查草案下未定位独立定义，不凭编号新增开发项。

### A10 · P2　有意限制和历史愿望

短信三端发送前返回 501。见 `nuxt/specifications/requirements/auth-otp-creation.md:7`、`nuxt/server/services/v2/auth.ts:513`、`go/internal/server/otp_creation.go:80`、`rust/src/auth/otp.rs:232–237`。先把邮箱流程演示完整。Pro 仅展示，参见 `nuxt/app/pages/account/pro.vue:91` 与 Flutter `pro_screen.dart:84`。短信供应商、支付和退款作为选修项，不能写成已上线能力。

历史稿 `docs/plans/2026-11-27-vnext2-feature-ux-spec.md:122–150` 中的个人封面、到期状态和普通帖表情回应未定位完整链路。已有编辑历史、群封面或私信表情均不能替代。建议答辩后按需求安排，先定义可见性、撤销和到期行为。

旧情感分析接口已退役，独立 SentimentFlow 可选信号仍存在。`nuxt/docs/deployment.md:437` 的地址与 `nuxt/docker-compose.yml:120–131`、`SentimentFlow/backend/app/main.py:56`、`SentimentFlow/backend/app/api/predict.py:9` 的端口及 /api/predict/ 前缀不一致。核对部署代理再修示例，验证停用、超时和可用三态。禁止把独立项目既有研究结果直接当作本系统实验。
