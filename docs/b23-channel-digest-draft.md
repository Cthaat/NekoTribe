# Go B2.3 频道摘要草稿

普通入口为 `POST /api/v2/ai/chat/channels/{id}/digest`，契约 #222 R3 `4a1ba286e80aa817dc1a04a08df86fa45dd827ee`。频道片的源码增量基于组合提交 `7cce9b66ac3dad401250c8c8e140bf53f60a6b63`，它保存 Go 帖摘要 #226 和已审 B2.2 #221 `e0efa066c93b6f8c8ccf8eaaf164169eaa77186b` 两个直接父片。B2.2 独立合入后可按原依赖顺序接入，当前只在本候选合成。

## 启用

- `NEKO_B23_CHANNEL_DIGEST=1` 单独启用该入口。默认关闭，保留现有正式路由装配。正文参数只接收 `limit`（默认 20、最大 50）和可选 `before_message_id`。
- `NEKO_B23_CHANNEL_DIGEST_APPROVAL_FILE` 指向部署者维护的受保护绝对路径。采用帖摘要同一批准结构，`purpose` 和模型 `bindings` 用 `channel_digest`，`data_categories` 仅允许 `channel-message`，`group_ids` 是显式且无重复的批准组 ID 列表。服务绑定标识和批准代次由部署方提供。换模型、类别、群范围或批准代次后，原请求在发送或交付检查失败。任何频道正文都按受限范围处理。
- 沿用 `NEKOTRIBE_CHAT_THREADS_CATALOG`、可信 `NEKOTRIBE_CHAT_THREAD_JOIN_BASIS=verified-effective-joined-at`、`NEKOTRIBE_CHAT_THREAD_MESSAGE_OFFSET` 与 `NEKOTRIBE_CHAT_THREAD_MEMBERSHIP_OFFSET`。需要真实证明申请通过和重新获权的实际生效时刻以及历史写入时基。缺证返回 50301。摘要启用只加载共享证据配置，无需打开线程读、写或全站消息搜索。
- 完整候选使用 R3 `full` 观测装配后登记 `channel_digest` 指标，未装配的草稿仍写同一脱敏 `ai.run` 事件。原生服务沿用 Redis 两级配额和 Oracle 会话。

## 源码与现场观察

- `ai_channel_digest_repository.go` 两次独立 Oracle READ ONLY 使用 B2.2 当前频道、成员、活跃账号、双向屏蔽、有效根及获权窗口语义。边界在可见集合中先取精确 FF6，以时间和 ID 排他向前。数据库按两键倒序限量，发送正文按两键正序。应用和数据库没有额外的已读游标、计数、会话历史或数据写入。
- 实际发送只含正文前缀，每条最多 1024 UTF-8 字节、完整码点。当前频道正文是 VARCHAR2(4000)，逐行读和哈希完整正文，保留每源 65536、每快照 524288 字节上限。交付只核本次实际使用的消息、当前频道与边界，失权或删除抑制正文，仍可见但版本变化返回 40901。模型网络调用期间无活跃 Oracle 事务。
- 整棒分别见证 FF6 同秒、同毫秒以及同一微秒 ID 破同分，隐藏、跨频道和越窗边界，撤权复授、别的群批准、审批撤回、根软删、正文前缀外编辑、空结果和一次扣额。另需确认 Oracle 执行计划、Redis 响应头、批准的合成模型实际收发和未读快照的零写对照。
