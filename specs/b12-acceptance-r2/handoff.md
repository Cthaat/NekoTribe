# B1.2 第二轮整批交接

R1 共 221 行，PASS 21、FAIL 4、BLOCKED 196。192 个现场组合全部阻塞。目前能确认的改进是 Nuxt 的 Node 内建模块加载修订、Flutter 测试通道显式取消订阅夹具、双文件启用定向和逐项取证。现场设施是否新增需由隔离服务器负责人按本轮运行号确认。工具在 PATH 仅证明可发现，设施回执仅证明具备入场条件。

| 输入 | R2 版本及变化 |
|---|---|
| Nuxt | #161 9e9bc3cdf389a8e197d0fa049cea0320c867ff99 → #166 d56c73d9839c2301492c3d00fb66c0be8749e5a7 → #168 32efb4adc93d1e0fdc2399419ee4bd955a1e3ad3。相对 R1 顶层树只改 tests/auth-token-vectors.test.mjs。重跑 focused 和 full 并保留 typecheck。 |
| Flutter | #162 fde394feb027ae7c4894db54dcc601ad5903c8cc 直接继承 07ba1c855b152c13c26c2478fad34454d79e2803，只改 test/features/realtime_session_ownership_test.dart。默认全量包含实时连接、显式取消屏障。启用定向同时执行 unread_summary_test.dart 和 group_manage_screen_test.dart，保留 machine 日志和八项结果。 |
| 其余 | #158、#167、#164、#163、正式四树、两个向量 blob 及五组驱动与 R1 相同。精确 SHA、tree 和祖先见同目录 candidates.json。原驱动及文档位于 ../b12-acceptance/drivers/。 |

## 现场可用性

| 类别 | 谁能补齐、如何核验 | 缺项影响 |
|---|---|---|
| 可安装工具 | 服务器负责人按锁文件及平台装 Git、Python 3、Node 22.23.5、Yarn 1.22.22、Go（按 go.mod）、Rust/Cargo（按仓库 CI）、Flutter 3.41.9。记录实际版本、锁文件、Rust Oracle 客户端及动态装载情况。 | 缺编译器阻塞对应代码组。可核对身份的既有隔离制品可独立提供 HTTP。安装 Oracle 客户端不能替代数据库。 |
| 可复用的隔离设施 | 现场负责人确认专属 Oracle schema 和主机/会话时区、Redis 命名空间、普通及审核测试账号、每栈两个直连实例、默认与启用制品的 SHA/tree、真实 Web 和 Flutter 设备、只读频道及 W3C 中继。复用设施要重新绑定运行号和制品。 | 按栈及设备阻塞。policy 还要双实例原子轮换、跨栈权威对照；broker 需两台设备已订阅和真实业务写入；interop 需同一 trial 串起客户端与服务端。 |
| 私有配置及只读见证 | 按 R1 各驱动 INTEGRATION.md 在场内配置；仅返回公开能力名、ev-数字见证编号和版本。见证关联请求 UUID、SCN、实例、名单版本与实际设备回调。控制器回执不能替代效果观察。 | HTTP 的 14 个见证类场景按需使用时钟、部分提交/回滚、限流、缓存回填或策略放行。时区、租约、撤权和跨实例一致性以本次观察为准。 |
| 未实现或只覆盖部分的观察 | client 的 inflight-hints、revoked-retry、moderator-revoked、invite-expiry、delivery-isolation 共 30 格缺专用屏障；late-backend-response 的 6 格只覆盖部分时序。broker 每栈 20 个 ID 缺完整观测，direct-matches 部分，chat-matches 需实际空房间字段。HTTP dm-history 和 delivery-isolation 每栈仅部分。 | 安装工具或填入配置不能将这些格改成 PASS。记录原因、已观察步骤及缺失条件；不得拼不同请求、轮次或设备的结果。 |

## 独立服务器执行词

从 Home 回执复制固定提交为 PIN。在隔离 Linux 服务器准备专用镜像、全新输出目录和本轮唯一 RUN。仅在负责人核对原始 R1 回执属于 02fcdf9743bcb0ce8da41287e50ca1131f834d5f 且工具、锁文件及环境一致时设置 R1_DIR；不满足时留空。仅复用相同命令、树、成功退出码与非空日志，保留 R1 出处及两项 SHA-256。Nuxt、Flutter、所有失败项及现场场景需本轮证据。正式四树按冻结输入对照 225 个操作。

~~~bash
set -eu
umask 077
: "${PIN:?填 Home 给出的完整交接提交}"
: "${RUN:?填本轮与私有配置一致的唯一运行号}"
case "$RUN" in *[!a-zA-Z0-9_-]*|'') exit 2 ;; esac
ROOT=$(mktemp -d)
git clone --mirror https://github.com/Cthaat/NekoTribe.git "$ROOT/repo.git"
git --git-dir="$ROOT/repo.git" worktree add --detach "$ROOT/handoff" "$PIN"
test "$(git -C "$ROOT/handoff" rev-parse HEAD)" = "$PIN"
D="$ROOT/handoff/specs/b12-acceptance-r2"
SITE="$ROOT/site.public.json"
python3 "$D/preflight.py" --run "$RUN" --template > "$SITE"
~~~

现场负责人仅在 SITE 修改可验证的能力。status 为 unknown、missing 或 attested。仅 attested 填本次 ev-数字索引；缺项保留默认即可。禁止在 SITE 填地址、凭据、原始配置或日志。双实例、设备及私有配置仍缺时无需等待，继续独立组。保留同一 shell 的 ROOT、D 和 SITE。

~~~bash
python3 "$D/preflight.py" --run "$RUN" --site "$SITE" > "$ROOT/preflight.json" && pre=0 || pre=$?
case "$pre" in 0|2) ;; *) exit "$pre" ;; esac
set -- --mirror "$ROOT/repo.git" --out "$ROOT/$RUN" --site "$SITE"
if [ -n "${R1_DIR:-}" ]; then set -- "$@" --reuse-r1 "$R1_DIR"; fi
python3 "$D/run-b12.py" "$@" && rc=0 || rc=$?
printf 'handoff=%s run=%s preflight=%s rc=%s receipts=%s\n' "$PIN" "$RUN" "$pre" "$rc" "$ROOT/$RUN/receipts.jsonl"
exit "$rc"
~~~

按组回传 SHA/tree、预检、工具版本、原始 R1 引用和 R2 新观察分计、PASS/FAIL/BLOCKED 数、首个脱敏差异及证据编号。正常取全向量时共 221 行，现场组为 mode 10、http 51、broker 72、policy 3、client 48、interop 8。另附 flutter-eight.json 八个名称及状态、第二文件结果、默认全量取消屏障的结果、Nuxt focused/full 和各命令实际通过/失败/跳过数。若确认某工具缺失，以对应组 BLOCKED 回报；能运行后观察到断言不符记 FAIL。总退出 1 表示至少一组失败，2 表示有阻塞且无失败，0 表示全部通过。私有日志留场内。
