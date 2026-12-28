# 功能审查清单

基准为 [afea519f](https://github.com/Cthaat/NekoTribe/commit/afea519f96899326b2b921d11980a8da61127ab1) 的 [parity.json](parity.json)。下表保留全部 13 个 `review: unreviewed` 项，并按审查顺序分组。已核对登记的 Nuxt 源码路径、已有定义及场景文件是否存在。这里未修改功能修订号、审查状态、客户端范围或验收回执。

## 写入与删除

入口相对 `server/`。场景为 `specifications/scenarios/` 下的登记文件，省略 `.json`。测试相对 `tests/`，省略 `.test.mjs`。表中测试提供复查入口，不表示该用例覆盖整条业务流程。

| 功能 ID | 修订 | Nuxt 入口 | 场景与测试 | 验收时需补的证据 |
| --- | ---: | --- | --- | --- |
| `API-post_posts` | 5 | `api/v2/posts/index.post.ts` | `post-create-reference`、`post-create-request-vectors`。测试 `post-write-client` | 三后端核对可见引用、失效引用、媒体归属及失败后的库内记录。两端按返回编号重新读取 |
| `API-delete_posts_id` | 2 | `api/v2/posts/[id].delete.ts` | `post-delete`。测试 `post-delete`、`post-write-client` | 分作者和其他账号做重复删除，比较详情、列表、引用和另一实例缓存 |
| `POST-UPDATE` | 7 | `api/v2/posts/[id].patch.ts` | `post-update-request`。测试 `post-update`、`post-edit-client` | 对照 PATCH 和 PUT 的字段保留与权限，验证并发编辑、删除后编辑及撤销公开后的预览 |
| `API-post_posts_id_retweets` | 2 | `api/v2/posts/[id]/retweets.post.ts` | `post-retweet-reference`。测试 `post-write-client` | 核实转发编号与原帖编号，原帖转私密、被删或拉黑后再次访问 |
| `API-post_media` | 15 | `api/v2/media/index.post.ts` | `media-type-selection`、`media-content-signatures`、`media-container-samples`。测试 `media-upload-lifecycle` | 验证签名与声明不符、上传中断、事务回滚和实际产物可读性 |
| `API-delete_media_id` | 6 | `api/v2/media/[id].delete.ts` | 无登记场景。测试 `media-delete-lifecycle`、`media-delete-outbox` | 补独立场景。核对引用保护、提交结果不明、异步清理重试及对象实际状态 |
| `STORAGE-LOCAL-FILES` | 21 | `storage/providers/local.ts` | `storage-local-policy`。测试 `storage-local-files`、`media-private-read` | 共享测试卷上的跨实例授权、重启读取、删除一致性及目录边界 |

上述七项在三后端均登记为 `in-progress`。其中编辑、媒体删除、本地存储的两客户端已登记 `implemented`，上传仅 Flutter 登记为 `implemented`。其余客户端为 `in-progress`。对照 [发帖与引用](requirements/post-create-reference.md)、[删帖](requirements/post-delete.md)、[编辑](requirements/post-update.md)、[媒体](requirements/media-upload.md) 和 [存储](requirements/storage-local-files.md) 审查业务语义。

## 身份、展示与持久化

| 功能 ID | 修订 | Nuxt 入口 | 场景与测试 | 验收时需补的证据 |
| --- | ---: | --- | --- | --- |
| `API-post_auth_otp_verification` | 9 | `api/v2/auth/otp/verification.post.ts` | `auth-otp-verification`。测试 `auth-compatibility` | 用授权测试收件箱对照用途、过期、一次性消费与并发提交，记录脱敏结果 |
| `API-get_auth_sessions` | 4 | `api/v2/auth/sessions/index.get.ts` | `auth-session-pagination`。测试 `auth-session-pagination` | 同刻多条会话的分页、跨时区排序、撤销后一致性和他人会话隔离 |
| `ui-preferences` | 1 | `api/v2/users/me/ui-preferences.get.ts` | 无登记场景。测试 `wave4-ui-prefs-and-group-bookmarks` | 双端分别部分修改、同步与切换账号，核对缺省值、非法枚举及冲突处理 |
| `group-post-bookmarks` | 1 | `api/v2/groups/[id]/posts/[post_id]/bookmarks.post.ts` | 无登记场景。测试 `wave4-ui-prefs-and-group-bookmarks` | 双端重复收藏和取消，退群、屏蔽或删除后重新加载列表和详情 |
| `user-feedback` | 1 | `api/v2/feedback.post.ts` | 无登记场景。测试 `wave4-feedback-and-b31-oracle` | 提交、本人历史、跨账号隔离、长度限制和持久化失败 |
| `b31-persistence` | 1 | `services/b31/oracle-store.ts` | 无登记场景。测试 `wave4-feedback-and-b31-oracle`、`b31-lists-threads-exports` | 结合 [B3.1 草案](drafts/b31/contract.md) 逐路径检查同库读写、重启、跨实例读取及依赖离线。分别记录真实空数据和失败 |

[验证码](requirements/auth-otp-verification.md) 与[会话列表](requirements/auth-session-list.md) 在三后端均为 `in-progress`。会话列表的两客户端登记为 `implemented`，验证码的两客户端为 `in-progress`。

最后四项三后端均登记为 `implemented`，但缺少功能级 `definition` 和登记场景。先补齐需求、场景及 Go、Rust 的实现源码清单，再审查版本和证据。B3.1 持久化登记为 `not-required`，具体列表、串帖、偏好和导出仍须在客户端分别复测。其余三项两客户端登记为 `implemented`。

## 复核方法

在 Nuxt 仓库根目录只读查询。统计按文件路径去重，操作按完整字符串去重。保留历史操作，功能、客户端范围、来源审查使用三个独立字段。

```bash
python3 - <<'PY'
from collections import Counter
import json
from pathlib import Path

ledger = json.loads(Path('specifications/parity.json').read_text(encoding='utf-8'))
features = ledger['features']
print('features', len(features))
print('operations', len({op for f in features for op in f['operations']}))
print('scenarios', len({s['file'] for f in features for s in f['scenarios']}))
print('sharedFiles', len(ledger['sharedFiles']))
print('sourceAudits', len(ledger['sourceAudits']))
print('disposition', Counter(s['disposition'] for s in ledger['sourceAudits']))
print('clientScope', Counter(f['clientScope']['state'] for f in features))
print('review', Counter(f['review'] for f in features))
for f in features:
    if f['review'] == 'unreviewed':
        print(f['id'], f['revision'], f.get('definition'), len(f['scenarios']))
PY
```

后续每项附对应提交、各栈版本、账号权限、环境与可重放步骤，记录预期、实测、脱敏日志和未覆盖项。源码路径或需求变化时按[登记规则](README.md)重新计算影响范围。仅在证据满足条件时更新验收回执。
