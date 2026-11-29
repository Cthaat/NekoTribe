# B1.3 普通媒体适配

本包由契约作者接入唯一的 run-b13.py。适用于 #169 R2 aadb1a0929a30cfd0226e3fdeecb79df5e925cb0。共四个 case、三个栈、十二行。开发阶段没有运行观察。

## 接口

把 normal_media.py、black.png 放在原 cross_read.py 同目录。总入口从已校验 SHA-256 的 specifications/scenarios/media-multipart.json 建立 id → case 对照，原样传整对象。target 取 nuxt、go、rust。保留入口统一的异常、状态与 JSONL 处理，以及原来的 s3-cross-stack 分支。

```python
from normal_media import CASES, observe as observe_normal

# In the existing per-row try, before the whole-case pending branch:
if case in CASES:
    observe_normal(site, manifest["heads"], cases_by_id[case], target, trace)
```

observe 正常返回才可写 PASS。Blocked 表示缺见证，Mismatch 表示观察到与契约相悖的结果。同一行后续缺项时保留已经写入的 trace。其他运行异常沿用总入口的脱敏及阶段处理。包中没有独立执行入口。

## 场内输入

沿用 site.isolated、site.trialOwner、site.publicReadOrigins。另在 site.normalMedia 下按栈配置显式 local 隔离实例；不要拿原 servers 中的 S3 地址当作 local 对照。每栈需要 api（仅 HTTPS origin）、head、deploymentReceipt、provider（local）、ownerToken，可覆盖 publicReadOrigins。现场核对部署回执的制品、配置和完整 SHA。账号由 GET /api/v2/users/me 与 trialOwner 核对。公开读使用独立无凭据上下文，私有读只走本人同源相对路径。

旧行由现场预置三篇已可见的自有测试帖。每栈 historical.legacy、historical.video、historical.animatedGif 各给 postId、baselineReceipt 和 oldFields。oldFields 是该部署同一 URL 命名空间中升级前采集的单条完整媒体投影，字段清单见 OLD_FIELDS；必须保留 null 和类型。历史行应无新 metadata 且有已记录可读的 thumbnail_url，视频与多帧 GIF 使用小型无害样本，GIF 会实读并核对帧数。基线不能从当前被测响应生成。

旧客户端可用时，oldWeb 填独立固定的旧前端 build、deploymentReceipt、target、apiHead、origin，必要时加本人隔离浏览器的 storageState 路径。现场回执须绑定实际渲染的前端旧制品与本行 API。每种历史样本再提供 oldPage.path、selector、attribute（src/href/poster）、field（public_url 或 thumbnail_url）。选择器应唯一定位该帖子、该媒体的可见元素。驱动在真实浏览器中导航并读取该 DOM 属性，比较部署归一化后的 URL。配置和浏览器登录态留场内。三端共用 Playwright Python；黑图和 GIF 的解码需要 Pillow，旧页面需要 Chromium。

## 向量与证据范围

| 向量 | 实际观察路径 | 整行条件 |
| --- | --- | --- |
| black-preview | 将固定 RGB 单帧 PNG 走普通上传，匿名 GET 原件逐字节核对，实际解码两个 JPEG，记录 320×160、1280×640 与近黑像素；核对上传和新建的本人私密帖详情中的 media_id、完整三 URL、精确 BlurHash、原件与缩略别名 | 所有断言成立可完整观察。 |
| legacy-media | 本人读取三篇预置帖，逐条比对升级前 14 项字段和可选预览字段，检查视频 MIME 和实际 GIF 多帧；旧前端再通过每项真实页面和可见元素观察旧 URL | 三项有独立基线和固定旧前端见证时可完整观察。缺旧客户端或任一样本保留部分结果并 BLOCKED。 |
| local-preview-keys | 新公开上传，以实际原始 URL 的路径验证两个派生后缀并 GET；用 medium 创建本人测试群，在新 GET 中核对持久化为原件 URL；新 post 范围私有媒体由本人读回原字节，检查无公开预览字段；读旧行并取回记录的缩略图 | 部分。业务可见的规范化 URL 不足以证明内部绑定的 media_id，私有投影省略字段也不能证明物理派生数为零。缺独立绑定身份/对象清单见证，整行 BLOCKED。 |
| local-scope | public、chat、post 各 init 一次，核对 plan 后对其准确返回路径作普通 multipart 上传；记录各自的 ready ID、实际路由和读回字节摘要。两个私有范围均以本人账号 GET | 部分。独立 Oracle 的零会话与服务端完成路由的零调用须由本 trial 现场审计补齐。查看 trace 里的上传次数不能代替这两项。整行 BLOCKED。 |

black.png 为 1600×800、8-bit RGB、无附加元数据，3801 字节，SHA-256 为 461028f5b2c7ccef4602439c641d1c7d0d5315f48f7f89cb1ffb5dc9ed9644de。与 S3 对账的 large-png 用途不同。只有隔离现场运行才会产生上传、私人帖子、私有群组及访问记录；当班人员以回执的 mediaId、postId、groupId 在该隔离环境统一回收。适配材料未更改产品、总入口或其他向量。
