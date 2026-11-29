# 事项 23 · B1.2 整棒验收交接

本版冻结五路候选、共享契约及正式四树。交接由 Home 统一转发，实际运行回执由独立服务器生成。

## 冻结输入与组合

仓库为 Cthaat/NekoTribe。完整 SHA、分支名和父片在同目录 candidates.json。每个后端使用该栈最上层的整棵树；Web 与 Flutter 分开检出，通过隔离 HTTP/WS 地址接后端，避免拼接编译产物。脚本核对 Git 祖先并登记 commit/tree。旧版协议、候选向量和业务树分别检出。

| 用途 | 冻结输入与组合 |
|---|---|
| 规范 | #158 以 B1.1 #128 为前序。直接从冻结规范读 unread-summary.json 的 22 个 cases 及 notification-websocket.json 的 24 个 brokerCases。每项保留原 ID、整项输入及预期，包括原有聊天与通知兼容用例。 |
| 正式回归 | 独立 formal/nuxt、go、rust、flutter 四树执行原 contracts/parity。预期当前 225 个操作。本轮使用表内已冻结 tip。 |
| Nuxt | #161 → #166 → #168；两段库存补丁已分别接入上游，测试最顶层完整树。 |
| Go | #160 → #165 → #167。 |
| Rust | #159 → #164，当前 #164 已含资格上限与频道游标变更。若交付后续缓存片，应改用最终后继树并补祖先约束。 |
| Web、Flutter | Web #163 独立构建，Flutter #162 独立构建。两端各访问三个后端，并覆盖会话在不同后端间切换。 |

工作项既有 B1.1 R2 脚本使用固定 Git 对象、独立工作树、分组日志及明确退出码。本稿复用这些做法和仓内测试命令；B1.1 历史通过数仅附原记录。来源 https://github.com/Cthaat/NekoTribe/blob/a7da8c1204f7405f46ba251411049731b72a7ad4/specs/b11-r2-combined-verify.sh 。

## 隔离环境和运行参数

- 在独立服务器使用全新输出目录、专用 Git 镜像和临时账号。记录 Node/Yarn、Go、Rust、Flutter、Oracle server/client、SESSIONTIMEZONE 与主机时区、Redis 和浏览器版本。沿用仓内 CI 工具链，Nuxt/Web 的既有基线为 Node 22.23.5、Yarn 1.22.22，Go 按 go.mod，Flutter 为 3.41.9。准备 Rust Oracle 驱动依赖、项目锁定依赖和浏览器/设备。
- 所有服务绑定隔离网络和不同端口，每类两实例共用一套独立 Oracle schema、专用 Redis 与唯一测试命名空间。每个向量独立播种、清理并记录 SCN/事务边界。按正常会话接口签发账号 A、B、显式审核员和普通群管理员的测试会话。日志屏蔽 token、Cookie、邮件、数据库连接串和原始帧中的个人信息。禁改线上配置。
- 默认轮使用全新构建且移除草稿开关。已鉴权请求应与冻结基础版本对同路径的实际路由结果相同；客户端在登录、前台及重连时额外摘要请求为 0。保留旧 API 的状态、外壳和活动操作数。启用轮按端开启下表开关，隔离 Redis/Oracle、跨端账号和会话不变。原有功能开关、版本与失败日志分别留存。
- 多实例资格使用同一原子替换名单；各实例均配置相同平台显式上限 MODERATION_ADMIN_ACCOUNTS。使用一次原子替换并观测各实例，避免逐实例修改使撤权结果不可判。空名单是有效撤权。文件缺失、越界混入普通人、ALLOW_ALL、撤权后同账号同实例和另一端读取均需逐一观测。HTTP 输出须脱敏。

| 路线 | 启用条件/观察 |
|---|---|
| Nuxt | 构建时 NEKO_NUXT_UNREAD_DRAFT=1；NEKO_UNREAD_MODERATOR_ACCOUNTS_FILE 传绝对路径。缓存受控轮单设 NEKO_UNREAD_VERIFIED_CACHE=1，其余轮直读。记录构建与运行环境。 |
| Go | NEKO_GO_UNREAD_SUMMARY=1；NEKO_UNREAD_MODERATION_ACCOUNTS_FILE；缓存受控轮 NEKO_GO_UNREAD_COHERENT_CACHE=1。 |
| Rust | NEKOTRIBE_B12_UNREAD_SUMMARY=1；NEKOTRIBE_B12_MODERATION_ACCOUNTS_FILE。若最终树仅直读，Rust 可作权威对照，Rust 缓存命中证据单列 BLOCKED。 |
| Web | 通过其 public runtime config 设置 NUXT_PUBLIC_UNREAD_SUMMARY_ENABLED=true，并记录实际加载的配置、API/WS 目标、浏览器与前台/重连轨迹。 |
| Flutter | 使用 --dart-define=NEKOTRIBE_UNREAD_SUMMARY=true 构建启用产物；默认产物省略该参数。记录产物身份、实际设备/模拟器及网络请求轨迹。 |

## 分组、命令及预期

run-b12.py 将独立命令的退出码写入私有 receipts.jsonl，并继续其余组。预检不具备的环境报 BLOCKED；预期已具备但断言不符报 FAIL。最终 0 表示全通过，1 表示至少一项失败，2 表示有阻塞且无失败或草稿拒绝启动。不同测试的同一 ID 按 group.target.id 区分。以下命令由入口在相应工作树执行。

| 组 | 命令或观察 |
|---|---|
| 正式四树 | node scripts/contracts.mjs check --workspace-root ..；node scripts/parity.mjs check --workspace-root ..。两项单独记账。 |
| Nuxt/Web | 各自 yarn install --frozen-lockfile、node --experimental-transform-types --test 加对应目标文件、yarn typecheck、yarn test。具体文件固定在入口，每组保留日志及退出码。 |
| Go/Rust | go test -count=1 ./internal/server、go test -count=1 ./...；cargo test --locked --test unread_summary_test、cargo test --locked。 |
| Flutter | flutter pub get --enforce-lockfile；flutter test --dart-define=NEKOTRIBE_UNREAD_SUMMARY=true test/features/unread_summary_test.dart；flutter test。 |
| 真实 HTTP | 三后端记录 status、业务 code、六数、updated_at、meta、缓存头与四个 429 响应头；参数、撤销/失效与依赖故障分别使用规范前提。对照业务表前后状态，正常 session touch 单列。 |
| 真实 broker | 24 项 × 三后端，按原向量 raw、channel、订阅身份和 valid 检查实际投递/拒绝；正例与负例分别记次数。隔离两设备、他人、房间、presence、撤销会话、伪发与回声；过滤器单测另存。 |
| Oracle/Redis | 一笔事务写 DM 与通知只允许同时可见或同时不可见；两项分笔提交、第二项失败时原预热 Go1 在 5 秒内读 2→1，再与 Rust 权威读对照。确认真实缓存命中、过期、延迟回填、Redis 断开时直读、Oracle 不可用时 503。邀请在等于到期仍计、晚 1µs 移出，对照主机与会话时区不同的连接。 |
| 两端/跨端 | 每端各接三个后端；A@Go→A@Rust、换号、A→B→A，卡住目标 GET 观察旧六数已清空。同毫秒新 GET 生效后分别释放旧成功、旧错误、旧提示，按向量验证六数、错误及新增 GET 次数。覆盖无提示重连、漏送、前台 TTL、连续提示合并与撤权后 503。跨端混合组另验 Nuxt 写、Go 热读、Rust 权威读及 Web/Flutter 各自读回。 |

每路 adapter 接收一行 JSON（stdin），含 group、target、完整 case、固定 heads/trees、checkouts、run。使用原 case 的 expect 或 broker 的 valid 作断言。http 单端轮在各目标复验对应角色；原向量指定多端时 interop 组须保留其原始角色与实例。超时、连接旧提示与延迟请求须有可控屏障。实现不能提供对应能力时记缺口。mode、policy 的预期见上表。driver 从私有环境配置访问测试端点，严禁根据 case.id 直接返回成功。

每项写独立脱敏证据，再向 stdout 输出一条 JSON。例如未配置隔离 Oracle 时，报告 {"id":"http.rust.invite-expiry","run":"本轮输出目录名","status":"BLOCKED","observed":"缺少隔离 Oracle 实例","evidence":"对应环境预检记录路径"} 并返回 2。PASS 返回 0，FAIL 返回 1。evidence 指向可复读的请求时序、事务/投递记录或客户端截图；observed 填实际值、预期与差集。报告提交给 Home 前应核对真实证据存在及归属，并保留各测试 runner 的 pass/fail/skip 明细。

## 独立服务器执行词

从 Home 同一条消息复制交接提交 SHA 到下方 PIN。使用隔离 Linux 服务器，按各组 INTEGRATION.md 填入现场已有的私有配置。每组独占可丢弃的播种数据和会话，准备两个实例、跨栈共享的 Oracle/Redis、两端真实设备和按请求关联的只读见证。用实际制品 commit/tree、部署和配置记录对齐 candidates.json。缺工具、名单轮换、设备或见证时，保留可运行组。配置变量包括 B12_BACKEND_CONFIG、B12_BACKEND_AUDIT_DIR、B12_POLICY_CONTROL_DIR、B12_BROKER_READONLY_URL、B12_UI_CONFIG、B12_INTEROP_BACKEND_CONFIG 与 B12_INTEROP_CONFIG。各组配置中的 run 应为下方 OUT 的目录名。保护私有日志，只回传脱敏索引。

~~~bash
set -eu
umask 077
: "${PIN:?请填入 Home 给出的完整交接提交 SHA}"
ROOT=$(mktemp -d)
: "${B12_RUN_ID:?填写本轮私有配置绑定的唯一 run ID}"
case "$B12_RUN_ID" in *[!a-zA-Z0-9_-]*|'') exit 2 ;; esac
OUT="$ROOT/$B12_RUN_ID"
git clone --mirror https://github.com/Cthaat/NekoTribe.git "$ROOT/repo.git"
git --git-dir="$ROOT/repo.git" worktree add --detach "$ROOT/handoff" "$PIN"
test "$(git -C "$ROOT/handoff" rev-parse HEAD)" = "$PIN"
python3 "$ROOT/handoff/specs/b12-acceptance/run-b12.py" --mirror "$ROOT/repo.git" --out "$OUT" && rc=0 || rc=$?
printf 'handoff=%s rc=%s receipts=%s\n' "$PIN" "$rc" "$OUT/receipts.jsonl"
exit "$rc"
~~~

预期正式四树沿用 225 个操作，读到 22 个摘要场景和 24 个 brokerCases。逐组读取 receipts.jsonl，区分输入核验、单元测试与现场观测。PASS 要有本轮适用的完整证据，断言不符记 FAIL，现场或断言路径不足记 BLOCKED；各独立组继续。总退出 1 表示存在 FAIL，2 表示存在 BLOCKED 且无 FAIL，0 表示全部通过。部分 broker 和客户端场景预期保留 BLOCKED。业务操作提交结果不明时保留 claim 与原回执，避免重复写入。

回传交接 SHA、六份候选及四份正式 commit/tree、工具和服务版本、默认/启用模式与部署身份。逐项给出 group、目标、case ID、状态、退出码、实际观察、首个脱敏差异或具体阻塞、证据索引。附各代码测试组的通过/失败/跳过数及本轮汇总。互操作证据需能从 trial 关联同轮 HTTP、WS 与设备观察。原始凭据、私有控制文件和未脱敏日志留在服务器。
