# 群知识会话恢复 · 答辩演示与证据记录

[主计划](README.md) · [答辩时间表](03-thesis-and-resume.md) · [实验采集方法](experiment/capture.md)

**要回答的问题**　成员在 Web 查到实验室周三 18 点开放。手机停留在回答页时，管理员把时间改成 19 点，随后成员退群。手机回到前台，哪一条信息还有依据，谁还有权看到它？

## 一次历史读取经过哪些检查

```mermaid
sequenceDiagram
    actor M as 成员
    participant C as Web 或 Flutter
    participant S as 本次选定的 API 后端
    participant D as 会话、群成员和来源记录
    M->>C: 查看带版本引用的群回答，切到后台
    C->>C: 隐藏回答与引用，停止生成，隔离旧请求
    Note over S,D: 另一端可能已修订资料或撤销成员资格
    M->>C: 回到前台
    opt Web
        C->>S: 重新读取当前用户的群列表
        S-->>C: 仅活跃成员可继续打开所选群
    end
    alt 可以继续读取已有会话
        C->>S: 请求当前会话的历史消息
        S->>D: 核对账号、群范围、成员资格和回答依赖的版本
        alt 已失去权限
            S-->>C: 拒绝访问，客户端清除旧内容
        else 依赖已失效
            S-->>C: 返回失效提示，隐藏受影响的回答和引用
        else 当前仍可见
            S-->>C: 返回可见消息和当前有效的引用
        end
    else 群未列出或请求失败
        C->>C: 保持旧内容不可见，按原因提示选择群或重试
    end
```

一次请求只经过 Nuxt、Go、Rust 中选定的一套实现。恢复路径读取已经保存的历史，不能自行追加提问或再调用模型。旧回答失效后，成员需要主动提问才能得到基于新版本的回答。若资料版本已失效，直接把旧回答上的“18 点”替换成“19 点”会破坏原引用和历史事实。

**沿代码讲解**

- Web 的[可见性监听](https://github.com/Cthaat/NekoTribe/blob/1ff92536ee3acb7d51b673cbaad915adb0149f67/app/services/knowledge-visibility.ts)合并标签页和浏览器导航事件。[群列表检查](https://github.com/Cthaat/NekoTribe/blob/1ff92536ee3acb7d51b673cbaad915adb0149f67/app/pages/ai/knowledge.vue)通过后，[会话控制器](https://github.com/Cthaat/NekoTribe/blob/1ff92536ee3acb7d51b673cbaad915adb0149f67/app/services/ai-writing-controller.ts)只恢复匹配的编辑字段，重新请求消息。切换用户时丢弃暂存草稿。
- Flutter 的[问答页面](https://github.com/Cthaat/NekoTribe/blob/114bc30002ab46b160e9bd33cc7dafc5ef7a1e12/lib/features/ai/presentation/ai_writing_screen.dart)在后台暂停展示，等待旧操作结束并丢弃旧结果。再用[消息接口](https://github.com/Cthaat/NekoTribe/blob/114bc30002ab46b160e9bd33cc7dafc5ef7a1e12/lib/features/ai/data/ai_writing_api.dart)读取历史。旧请求长时间未结束会延迟恢复，需记录离线与超时情形。
- 比较三个历史处理入口的来源和依赖校验。[Nuxt](https://github.com/Cthaat/NekoTribe/blob/1ff92536ee3acb7d51b673cbaad915adb0149f67/server/services/ai/knowledge-history.ts)、[Go](https://github.com/Cthaat/NekoTribe/blob/54c9497f0a618e9a039891bfe8167d0031012265/internal/server/ai_knowledge_history.go)、[Rust](https://github.com/Cthaat/NekoTribe/blob/e0ce4a76523146b26ca36fa96ab8ce2c8bd68d97/src/ai/knowledge_history.rs)分别处理历史记录，六种前后端组合都需用实际请求验证。客户端清屏无法替代服务端授权。

## 答辩第 4 至 5 分钟

准备隔离群、管理员 A、成员 B 和一份合成开放时间文档。预先核准文档能力与模型使用范围。先留存 B 有权访问的会话，确认 Web 和 Flutter 指向同一测试数据。用同一时钟或同一画面录下两端。没有真实回执时，仅讲解设计和自动化证据。

| 时间 | 现场操作 | 画面中要能核对的事实 |
| --- | --- | --- |
| 0–12 秒 | B 展示原回答和引用，输入一条不发送的草稿，切到后台 | 同一会话、文档版本、18 点和初始消息数 |
| 12–30 秒 | A 修订为 19 点，B 返回前台 | 首个应用画面没有闪回旧答案，旧引用已失效，草稿仍在，未自动生成 |
| 30–45 秒 | 在仍有权限时由 B 主动提问，展示新版本。将 B 切到后台，在第二端撤销 B 的成员资格 | 新回答必须有新版本依据。主动提问的计数与自动恢复分开 |
| 45–60 秒 | B 返回并尝试查看历史 | 列表过滤或读取拒绝，未恢复旧答案。列出后端、设备和对应证据 |

若现场网络不可用，播放同版本、同场景的脱敏录屏。若还没有录屏，直接展示下面的回归用例，并明确真机结果待补。浏览器后退缓存命中、操作系统任务快照、应用首帧各自取证。

## 证据与边界

| 版本与证据 | 能支持的结论 | 需要补充 |
| --- | --- | --- |
| [Web 用例](https://github.com/Cthaat/NekoTribe/blob/1ff92536ee3acb7d51b673cbaad915adb0149f67/tests/ai-knowledge-client.test.mjs) · [CI 记录](https://github.com/Cthaat/NekoTribe/actions/runs/52224835310/job/161499090196) | 新增 3 个事件与控制器用例通过。所在专项共 65 项通过 | 真实标签页、缓存命中、浏览器首帧及切换账号 |
| [Flutter 用例](https://github.com/Cthaat/NekoTribe/blob/114bc30002ab46b160e9bd33cc7dafc5ef7a1e12/test/features/ai_writing_screen_test.dart) · [CI 记录](https://github.com/Cthaat/NekoTribe/actions/runs/52224834188/job/161499017567) | 新增 4 个组件用例通过。完整测试报告 1690 项通过 | 真机后台切换、断网、账号变更和系统快照 |
| [实验说明](experiment/README.md) · [复核材料](experiment/review/README.md) | 合成题库和评分流程可用于准备实验 | 模型实测、两名独立复核人及分歧裁决 |

**每次演示保留一行记录**　对照组和候选组分开，记录真实观测。模型服务不可观测时填写“未知”，不得推断为零。证据只用合成数据和脱敏编号，避免录入令牌、真实个人资料与模型原文。

| 客户端及设备 | 后端与双方 SHA | 事件及相对时间 | 来源版本 | 首帧与最终状态 | HTTP 结果 | 追加次数变化 | 生成次数变化 | 录屏时间码和日志编号 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 待填 | 待填 | 待填 | 待填 | 待填 | 待填 | 待填 | 待填 | 待填 | 未运行 |

测量恢复等待时间时，以回到前台的事件为起点，以首次显示有效回答、失效提示或明确拒绝的画面为终点。超时和失败单列，保留分母。用逐帧回放核对复核前有无旧回答，任何一次越权显示都单独记录，禁止用平均延迟掩盖。
