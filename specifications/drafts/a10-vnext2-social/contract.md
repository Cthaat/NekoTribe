# A10 · 个人封面、到期状态与普通帖回应（草案 v1）

本包提供领域服务、仓储接口和独立 Web 组件。HTTP 路由、Oracle 适配器、迁移和页面接入留待契约评审后实施。现有群封面、点赞、私信及频道消息反应均不变。

## 开关和边界

- 仅服务端环境变量 `NEKO_VNEXT2_SOCIAL_ENABLE=1` 启用。其余值一律关闭，在鉴权、校验和仓储访问前返回 404/40401。等待事务锁后复核开关。客户端默认隐藏，只有获得当前部署的启用能力才传入 `enabled=true`。404 或旧后端 501 清空相应快照并隐藏，不自动重试。
- 各操作均要求已验证、未撤销的活跃会话。HTTP 适配器从会话取正安全整数 actorId，禁止请求体指定操作者。路径 ID 仅接受无前导零的正十进制安全整数。只允许下表列明的 JSON 字段，拒绝重复键。沿用 v2 鉴权、内容治理和读写限流。
- 返回 `Cache-Control: private, no-store`，绕过共享响应缓存。成功 HTTP 200，沿用 v2 的 `{code:200,message,data,meta:null}`。错误沿用 v2 外层传输与 `{code,message,data:null,meta:null}`，不回显输入、对象键、仓储异常或关系方向。

| HTTP 与路径 | 输入 | 成功 data |
|---|---|---|
| GET /api/v2/users/{id}/social | 无 | ProfileView |
| PUT /api/v2/users/me/cover | `{"cover_url":"/storage/posts/images/…"}` | ProfileView |
| DELETE /api/v2/users/me/cover | 无 | ProfileView |
| PUT /api/v2/users/me/status | `{"emoji":"🎧","text":"听歌中","expiresAt":"2027-01-01T12:00:00Z"}` | ProfileView |
| DELETE /api/v2/users/me/status | 无 | ProfileView |
| GET /api/v2/posts/{id}/reactions | 无 | PostReactions |
| POST /api/v2/posts/{id}/reactions | `{"emoji":"🎉"}` | PostReactions |
| DELETE /api/v2/posts/{id}/reactions | `{"emoji":"🎉"}` | PostReactions |

| HTTP / 业务码 | 条件 |
|---|---|
| 400 / 40001 | ID、参数、站内 URL 语法、文字、表情或时间不合法 |
| 401 / 40101 | 会话无效、操作者无效或停用 |
| 403 / 40301 | 试图修改他人资料，适配器必须把 me 解析为本人 |
| 404 / 40401 | 关闭、目标不存在或不可见、双向拉黑、媒体归属或状态不合格 |
| 409 / 40901 | 已有三种回应，又新增第四种 |
| 503 / 50301 | 结构未就绪、存储或事务失败，禁止部分提交 |

## 资料读取与更新

`ProfileView = {viewer_id, user_id, cover_url: string|null, status: {emoji,text,expiresAt}|null}`。除本人外，目标须为活跃且 profile_visibility=public 的用户，双方均未拉黑对方。私密资料只给本人，不能通过关注关系绕过。静音不等同拉黑。读取缺失扩展行返回两个 null。写回执按当前权限重读两项。

**封面**使用已有公开上传流程。v1 只收以 `/storage/` 开头的规范相对路径。部署使用 CDN 时，由可信适配器通过既有存储配置映射到站内路径。禁止客户端传入绝对 URL、协议相对地址、编码、查询、片段、跳转、私有下载路由和衍生图。服务不解析 DNS、下载或探测图片。

- 普通原图键为 `posts/images/{owner}/YYYY/MM/{uuid-v4}.{jpg|jpeg|png|webp|avif}`，B1.3 原图键为 `posts/b13/v1/{owner}/{media}/{uuid-v4}/original`。核对 n_media_assets 的所有者、精确键、媒体 ID、ready、public、image 与可信图片 MIME。拒绝 SVG、私聊及私帖资产。私密账号设置封面不改变源对象的公开属性，客户端应在选择时说明这一点。
- 仓储返回不可变对象版本标识，存储服务绑定变化也必须改变标识。首次设置生成 bindingId。相同资产与版本重复设置、重复移除无副作用。每次替换或移除在同一事务内为旧 bindingId 写入一条 `release-profile-cover-if-unreferenced` 指令，含 ownerId、mediaId、storageKey、objectVersion。读取时再次核对资产，失效或换版立即隐藏。
- 补偿消费者以 bindingId 去重，加锁复核所有权、对象版本、重新绑定及全部其他媒体引用；仅无引用且身份匹配时才交给既有受保护删除流程。无法证明安全则保留对象。禁止按 URL 直接删除。通用删除检查也必须纳入个人封面引用。

**状态**只接受 😊 ☕ 🎧 💻 📚 🌙 🎮 💤 之一。text 输入最多 512 个 UTF-16 单元，须为合法 Unicode；NFC 规范化，控制符、格式符和空白压缩为空格，去首尾空白后 1–40 个码点。拒绝尖括号、HTTP(S) 链接及明显的凭据标记，将常见邮箱和连续七位以上数字替换为 `***`。仅按纯文本展示，不记录原文。expiresAt 严格使用 UTC 公历 `YYYY-MM-DDTHH:mm:ss[.SSS]Z`，接受四位年份 1000–9999，按事务 UTC 时间满足 `now < expiresAt <= now + 24h`。回执固定毫秒精度。相同值重放不延长有效期，到期瞬间及之后返回 null，不依赖定时清理。删除为空时成功。

## 回应与并发

`PostReactions = {viewer_id, post_id, reactions: [{emoji,count,reacted_by_me}]}`。依次返回 👍 ❤️ 😂 😮 😢 🎉 六项，包含零计数，不返回回应者列表。仅适用未删除、经 fn_can_view_post 判定可见且类型为 post 的普通帖。作者适用上述资料可见性边界。回应者停用、回应者与查看者或作者任一方向存在拉黑时，排除该行后再计数。解除拉黑后按当前关系重算。

每账号每帖最多同时持有三种不同表情。POST 表示存在，DELETE 表示不存在。先判断目标状态是否已满足，再检查配额。重复添加、撤销不存在的表情均成功，不写入、不递增。只修改本人行，撤销立即释放名额。不同帖子独立计额。

`SocialRepository.transaction` 必须提供一致读和读己之写。写操作先按固定 ID 顺序锁定涉及的用户并复查会话、资料和拉黑，再锁定目标帖或媒体并复查权限；预读作者与锁后不一致则回滚。资料写由用户行串行化，回应写由帖子行串行化，即使初始子表为空也须互斥。额度检查、唯一键增删、回读及补偿入队均在事务内完成，提交后才返回。reactionRows 使用批量关联取得活跃状态和双方关系，禁止按回应者逐条查询。数据库错误回滚并脱敏。

## Web 接入

三个组件均为受控组件，默认 disabled，传入 enabled、viewerId、目标 userId 或 postId、绑定当前身份的 profile 或 summary、可选 busy。封面发出 choose/remove，状态发出 edit/clear，参数为本人 ID。回应发出 change，含 viewerId、postId、emoji、present。宿主负责文件选择、状态编辑、请求与错误提示，写入时置 busy。响应必须核验账号、资源及请求代次；切号、登出、换后端或失权时取消请求并丢弃旧快照。状态按 UTC 定时隐藏，回到前台复核。原生按钮支持 Tab、Enter 和空格，回应使用 aria-pressed 与勾选标记，沿用 pressable 和减弱动效。

## Oracle 增量迁移提案

1. 保持关闭。独立迁移建立 `n_user_social_profiles`，user_id 主键引用用户；cover_media_id 引用媒体，cover_key、cover_version、cover_binding_id 与之同空同有。status_emoji、status_text、status_expires_at 也同空同有，UTC TIMESTAMP(3)，按到期时间建索引。旧用户无需回填。
2. 建立 `n_post_reactions`，以 (post_id,user_id,emoji) 为主键，引用普通帖和用户，另建 (user_id,post_id) 索引，使用支持完整 Unicode 的精确表情值。账号或帖子删除时级联清理回应。账号删除前事务性释放个人封面。
3. 建立 `n_profile_cover_releases`，binding_id 主键，保存指令与尝试次数、租约、下次执行时间和脱敏错误码。提供重试、死信检查与引用保护。数据库校验、各端适配器、补偿消费者和权限回归通过后才灰度开启。
4. 回退先关开关，保留表与引用保护，等待在途事务和补偿任务收敛；禁止回退时直接删表、删对象或修改旧接口行为。
