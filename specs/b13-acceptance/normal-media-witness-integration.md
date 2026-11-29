# B1.3 普通媒体六行观察接口

适用 #169 R3 的 local-scope、local-preview-keys，每项在 Nuxt、Go、Rust 各一行。集成范围是 normal_media.py、normal_media_witness.py 和原版 black.png。run-b13.py 仍归契约作者。旧媒体和黑图用例继续走原路径。

## 批次接入

将两个 Python 文件和 black.png 放在 cross_read.py 旁。按固定包内摘要检查两个 Python 模块与黑图。选中这两项时，按现有入口原样传五个位置参数，再传 `run=run, trial=trial`。其余两个正常媒体用例继续走五参。六行若仅传五参，仍记录产品路径，然后因关联缺失返回 BLOCKED。总入口照旧使用 cross_read.Blocked / Mismatch 和现有 JSONL。

## 现场配置

在 site.normalMedia.<target>.witness 下配置 `{"executable":"/absolute/path/to/collector","storeId":"b13-local-nuxt"}`。Windows 使用完整绝对文件路径。仅由部署方安装并指定可信、可直接执行的收集器。驱动直接启动该程序，每次通过 stdin 和 stdout 交换一个 UTF-8 JSON 对象。预留 30 秒命令期限。收集器使用部署机自己的只读凭据和采集配置。缺程序、退出异常、关联不齐、覆盖不足或状态未知时整行 BLOCKED。具备覆盖的实测若偏离预期，由 Mismatch 整行 FAIL。

使用现有隔离部署和专用本账号。见证开始后，驱动在同源已认证请求发送 `X-Neko-B13-Trial`，上传文件名使用 `black-<trial>.png`，黑图字节和 SHA 保持固定。部署侧应按 trial 和实际请求或事务证明关联。本行时间窗内须隔离相关服务、账号和卷，观察范围要覆盖该部署的全部处理进程、异步结果和丢样计数。

## 交换格式

每次请求包含 `protocol="b13-normal-media/1"`、`phase`、`run`、`trial`、`case`、`target`、`head`、`deploymentReceipt`、`ownerId`、`fileName`、`storeId`。收集器在每次回复原样回显，head 与部署回执须经实际部署核对。调用 `start` 时安装只读观察窗口、保存基线并回复 `status="ready"` 与带时区的 ISO 8601 `openedAt`。调用 `finish` 时，输入 `inputs.media` 包含每个上传的 `{mediaId,scope}`，第二项另有 `inputs.groupId`。停止前先确定异步日志和提交观察完整。成功回复包含 `status="observed"`、`windowClosed=true`、相同的 `openedAt`、更晚的 `closedAt` 与安全的 `evidenceId`。异常中止时会尝试 `cancel`，收集器应释放窗口，也应能自动回收遗留窗口。三个命令均只管理观察，业务写操作仍来自原产品路径。

所有 `source` 和 `evidenceId` 为运维保护的证据记录 ID，使用 ASCII 字母、数字、点、下划线或连字符。不把凭据、原始日志、私有存储位置或 URL 放进回执。两项都要求以下独立观察：

- `storageBinding: {source, kind, storeId}`，来自真实部署绑定和本机卷的观测。
- `oracle: {source, readOnly: true, coverageComplete: true, assets: [...]} `，每行含 `{mediaId,ownerId,scope,status,fileName,key,thumbnailKey,mediumKey}`。SELECT 以试次文件名、本人和业务 ID 关联，必须能发现漏行或多行。key 是库内真实规范键。thumbnailKey 从已记录的缩略图 URL 解析为规范键，没记录时用 null。mediumKey 读取 MEDIUM_STORAGE_KEY，私有项两者均应为 null。

local-scope 追加：

- `oracle.sessionCoverageComplete=true` 与 `oracle.sessions`。以 ownerId、fileName 过滤 N_MEDIA_UPLOAD_SESSIONS，按 public/chat/post 各返回 `{before,after,inserts}`。before 与 after 来自独立只读快照，inserts 来自范围内完整的数据库变更观察，用于发现插入后又消失的会话。缺完整采集标记则保留 HTTP 观察并 BLOCKED。
- `service: {source, completeCoverageComplete: true, completeCalls}`。必须观察实际服务端 complete 调用，包含部署全部实例中本行窗口内相关入口或内部调用，也覆盖客户端没有发出 complete 的情形。客户端请求数、只读到某一个实例的 ingress 日志或未经核实的零不能作为证据。

local-preview-keys 追加：

- `binding: {source, groupId, mediaId, inputKey, canonicalKey, lockObserved, commitObserved}`。根据实际业务绑定决策与提交记录关联到该 group 和被选中加锁的原件行，确认输入是该原件的 medium。仅靠返回的群头像 URL 无法证明锁定了哪个媒体 ID。
- `privateInventory: {source, coverageComplete, kind, storeId, mediaId, baselineObjects, objects: [{key,sha256}]}`。独立枚举绑定卷上本试次私有资产相关新增物理对象，包含曾写后清理的派生键，并读取实际原件核对摘要。起始归属集合为空。检查覆盖全部相关目录与写入，单个原件探测、数据库空列和公开不可见均无法证明私有派生增量为零。

## 覆盖表

| 场景 | 三端均保留的产品观察 | 可完整观察的条件 |
| --- | --- | --- |
| local-scope | public/chat/post 的 init、回传路径、真实 multipart、ready ID 和本人读回 | 独立 Oracle 三个范围各自零会话增量及零 insert，完整服务端实际 complete 计数为零，且部署存储绑定一致。缺任一条件的见证时本行 BLOCKED。 |
| local-preview-keys | 原件及两个公开预览后缀、medium 绑定再读、私有本人回读、旧缩略图 | Oracle 原件和派生键、实际绑定的锁定原件 ID、对应卷的私有原件和零派生增量均有独立见证。缺任一条件的见证时本行 BLOCKED。 |

此前交接目录只记录了对这两项的观察要求。现场收集器、真实日志覆盖、Oracle 只读权限、卷绑定和清单能力目前都待部署方提供。本包交付的是六行的采集对接与判断代码。本轮只做静态核查。
