# B2.2 整棒独立服务器执行词

在隔离服务器执行 B2.2 第 1 轮。把 Home 同条消息中的完整 SHA 设为 `HANDOFF_SHA`。发布分支为 `test-handoff/b11-candidates`，入口目录为 `specs/b22-acceptance`。使用 Git、Bash、Python 3.10+、Node 22 及 Yarn 1.22.22。所有改动限临时工作树和已获准的隔离制品。Oracle 管理动作由获准的 DBA 和已有管理流程执行。

```bash
set -eu
umask 077
: "${HANDOFF_SHA:?使用 Home 提供的完整交接 SHA}"
ROOT=$(mktemp -d)
git clone --no-checkout --single-branch --branch test-handoff/b11-candidates https://github.com/Cthaat/NekoTribe.git "$ROOT/repo"
git -C "$ROOT/repo" worktree add --detach "$ROOT/handoff" "$HANDOFF_SHA"
test "$(git -C "$ROOT/handoff" rev-parse HEAD)" = "$HANDOFF_SHA"
D="$ROOT/handoff/specs/b22-acceptance"
printf 'handoff=%s artifacts=%s\n' "$HANDOFF_SHA" "$ROOT"
bash "$D/b22-server.sh" "$ROOT"
```

`B22_SITE_FILE` 可选，指只存现场的绝对 JSON 路径。没有现场或没有独立见证时，仍执行能独立完成的离线门禁，每个产品缺证键留 BLOCKED。配置 `B22_COMBINED_PLAN` 可在已获取 DBA 离线迁移计划时额外校验全部 ID 和 checksum，缺该文件仍可校验组合目录。不要用实时环境变量、样例结果或历史通过截图填充独立测量。

权威契约及显式发现为 #199 `ebb70b7448253019a74ece7ca144fc4e98de626f`。观察适配器绑定 #199 R5 `3df83021ef446d8ed6ca786ef0fa5c239cc4d3b2` 的 17 个原向量，这组向量在后继原字节未变。已评 Nuxt #218 `6575cca1a55c3591e937ba34fe96b5769a68faeb` → #220 `a32be6ccd7e5908ac6df1e5f67c5fb12f803e42a`，Go #221 `e0efa066c93b6f8c8ccf8eaaf164169eaa77186b`，Rust #219 `a1bab107bf6f1674fe7a42f23a91222a5d79cd99`。完整正式四树、tree、来源证据、目录和 Lua 摘要见 [固定清单](candidates.json)。

- 离线先分别记录正式 225、Nuxt 来源 parity、显式组合 228、显式未开启应被拒绝、组合账本 80。启用候选四树镜像与实际 Nuxt 注册一起核对，Go、Rust 独立取真实 router 与 HTTP 分发见证。关闭候选的实际注册与原 POST 用制品回执核对。单独记录 CI run 46328529008 的正式四树失败及 Gitleaks 85 项原结果和退出状态。新扫描使用原版本 8.30.1、原配置、实际作业基线与合成 checkout，仅输出 `--redact=100` 结果，逐项比较来源路径、规则、位置和脱敏指纹。缺可比报告时归因仍待证，保留扫描失败。
- 站点示例字段、租约、角色和观察程序见 [搜索](drivers/search/SEARCH.md)、[线程](drivers/thread/THREAD-INTEGRATION.md)、[通话](drivers/call/INTEGRATION.md) 及 [发布](drivers/rollout/ROLLOUT.md)。现场准备三个候选制品、每栈 origin 与 head/tree/部署收据、独立 sourceBindings、隔离 Oracle/Redis、会话和专属种子，并确认真实故障控制和授权轮换试次。记录再获权窗口、三类写入时基和两种 SESSIONTIMEZONE、同语句 count/page 及越界页、零业务写与原已读对照。
- 线程分别观察本地及异机 Redis、真正撤权、旧私密 GET/HEAD/Range、附件锁两次重验与提交边界、旧客户端及无消息 ID 帧。通话核同槽持久队列、旧写端清退、Redis 晚扫和重启、转属占线键、原字节 ACK、Oracle 提交丢答与无复活及 90 天等点。单条擦除需要实际批准、既有授权调用与同一 Oracle 事务三份凭据。账本分别回权威并集、真实管理员 apply 和第二次零新增。
- 回传 `checkout.err` 的脱敏首错、`preflight.json`、`gates/` 每项执行结果或 BLOCKED 原因，以及 `summary.json` 和 `receipts.jsonl`。离线门禁每项附命令、退出码、首错、树和制品标识。产品回执附 run/trial、authority、case、栈或有向对、head、PASS/FAIL/BLOCKED、失败字段、缺证键和不透明见证索引。按搜索 24、线程 21、通话 27、发布 3 汇总，总计 75 行。退出码 0 为产品全通过，1 有产品失败，2 有产品阻塞。离线门禁另报，关闭开关的负例预期拒绝。

原始凭据、站点地址、消息、SDP/ICE、完整 Oracle 日志和私有控制记录留现场。 [装配和历史门禁](gate-preparation.md) · [逐项覆盖](coverage.json)
