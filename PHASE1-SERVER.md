# NekoTribe R10+ Phase 1 · #387 与三个业务候选的独立补验

请在 Debian 12 x86_64 执行下列四个阶段。先记录 Stage A 结果并持久化，再依次执行 B、C、D，每一阶段结束先发检查点。不要把多个阶段拼进一个脚本，不要并发构建。中断后从最后一个有证据的检查点继续。不能恢复的目录只读保留，重新创建 LAB。只有独立验证的项目才记 PASS。

只拉取 https://github.com/Cthaat/NekoTribe.git 中本单指定的四个主候选分支和四个分开检出的增量分支。禁止用默认分支、CI 合并提交或其他 PR 拼树。禁改源文件或锁文件，禁提交、推送、合并、部署、连接生产或共享环境、实际推送、发送短信、支付、未经批准调用模型。不要打印环境变量、身份令牌、密码、连接串、端点、真实数据或私密实验内容。禁止 set -x。机器未具备脱敏日志条件时只做无凭据任务。

本轮新建独立 LAB，旧 LAB、旧缓存和旧日志全部保留。本单测试 #387 + #375 + #374 + #378 的正式路径组合（final-canonical）。不使用三端预置分支，不移植备用目录，不代表实际合并树。#387 已含 #377。旧 2e095afb、#377、预置组合与小盘专项日志都不能记作本组合的 Nuxt 实测。不混入 #379。请先报告资源，确认持久化盘、inode、限额和可执行挂载。显式设置 `export PERSIST=实际获准的大盘绝对路径`。上一轮 Nuxt 安装耗尽 4 GiB overlay，单独移走 Yarn 缓存仍可能写满项目盘。Nuxt 冷装前建议至少有 10 GiB 可用，全流程含三份 Rust target 建议至少 20 GiB 并逐段检查。不要在原先的 4 GiB overlay 上冷装。资源不足先报 BLOCKED，不清理旧目录，不用小盘硬跑。按可用资源继续独立步骤。

| 栈 | 测试分支 | commit | tree | R10 对照 commit | R10 对照 tree |
| --- | --- | --- | --- | --- | --- |
| nuxt | codex/joint/nuxt/r10-dual | 0e4d662149b268cab5dfb7a1fe133b2505d4c97c | 15a5088ba392677f643702148802c8ea10c1023e | c979c3e2dc3c35da0a2628ba2f5861302f721a13 | 7f5f861a1b1d461e5f75de53ed1520f3f94ab7d4 |
| flutter | codex/joint/flutter/a05-writing-closure | 47b935e70bed4929fceac5092ea5e6486248ddab | f8cd2ce1908c6053c858cfe457afee50ff25c81e | 2f2b918cbb8ae05bd08bd1649f32c92f72ab7ec8 | ee1a9fef373f755d50bc1f7797e1330f6a91f446 |
| go | codex/joint/go/a05-writing-closure | 38099f622d04f37171dffe443cfc7aa7d930f03c | 1b73789fedd7eb64279bf155731fd29454def0a2 | 619c2064a7f608254f26b37ea6bb1e0088364e5a | e94e7a9acb3ac378ece2f66347a31a4b44216ed6 |
| rust | codex/joint/rust/a05-writing-closure | 15a84a5018f0da72923e8a092f9944643e9af9f1 | a398a1d64c94c64b0dc6228432ccf28fc0da2ac7 | d97d492a23d9450794b1b4f501771b51cd6e7a8c | adec3edd0be9d5031d97849598ad4b39828cb566 |

## 准备与单步记录

先确认持久化盘目录 PERSIST 已存在、可写且不在项目目录中。Bash 中分段执行，工作路径必须为绝对路径。参考 Git ≥2.39、Python 3、Node 22.23.5、Yarn 1.22.22、Go 1.26.9、Rust 1.95.0、Flutter 3.41.9，实际版本单列。不要把安装耗时计入 A。每行 step 单独执行，检查成功才能继续。参数 3 为预期退出码。日志文件采用排他创建。progress.json 记录开始和完成，重试必须更换步骤名，不能覆盖前次日志。step 仅用于确认不含秘密且输出可安全记录的命令。联网和数据库环境先配置服务端日志脱敏。不能保证安全时不得原样保存，改用受限环境仅输出脱敏摘要，标出未取到的证据。

```bash
unset BASH_ENV ENV
test -d "${PERSIST:?}" && test -w "$PERSIST" || exit 1
df -h "$PERSIST" /tmp
df -i "$PERSIST" /tmp
free -h
umask 077
export LAB="$(mktemp -d "${PERSIST:?}/neko-r10plus-XXXXXXXX")"
test -n "$LAB" && test -d "$LAB" || exit 1
mkdir "$LAB/logs" "$LAB/combined" || exit 1
export CARGO_BUILD_JOBS=1 CARGO_INCREMENTAL=0 YARN_CACHE_FOLDER="$LAB/yarn-cache"
export GIT_TERMINAL_PROMPT=0 COREPACK_HOME="$LAB/corepack"
mkdir "$LAB/tmp" "$LAB/patches" || exit 1
export TMPDIR="$LAB/tmp" CARGO_TARGET_DIR="$LAB/rust-target"
export PUB_CACHE="$LAB/pub-cache"
export GOCACHE="$LAB/go-cache" GOMODCACHE="$LAB/go-mod"
export CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0
# 若复现原机 rust-lld 不可用，记录原错误后，以新步骤名在本会话设置
# export RUSTFLAGS="-C linker-features=-lld"
# 并重试。记录所有实际使用的环境调整，不回写历史退出码。
cat > "$LAB/record.py" <<'PY'
import sys, os, pathlib, subprocess, time, json, re
root=pathlib.Path(os.environ['LAB'])
stage,key,want,*argv=sys.argv[1:]
assert re.fullmatch('[ABCD]|prep',stage) and re.fullmatch('[a-zA-Z0-9_-]+',key)
log=root/'logs'/f'{stage}-{key}.log'
path=root/'progress.json'
data=json.loads(path.read_text()) if path.exists() else []
entry=dict(stage=stage,step=key,startUTC=time.strftime('%FT%TZ',time.gmtime()),expected=int(want),log=str(log),status='RUNNING')
def save():
    tmp=path.with_suffix('.new')
    tmp.write_text(json.dumps(data,indent=2))
    os.replace(tmp,path)
with log.open('xb') as f:
    data.append(entry)
    save()
    start=time.monotonic()
    try:
        rc=subprocess.run(argv,stdout=f,stderr=subprocess.STDOUT).returncode
    except OSError as e:
        f.write(type(e).__name__.encode())
        rc=127
    entry.update(seconds=round(time.monotonic()-start,3),exit=rc,status='EXPECTED_EXIT' if rc==int(want) else 'CHECK_FAILURE')
    save()
print(json.dumps(entry))
sys.exit(0 if rc==int(want) else 1)
PY
step() { python3 "$LAB/record.py" "$@"; }
cat > "$LAB/pins" <<'PINS'
nuxt codex/joint/nuxt/r10-dual 0e4d662149b268cab5dfb7a1fe133b2505d4c97c 15a5088ba392677f643702148802c8ea10c1023e
flutter codex/joint/flutter/a05-writing-closure 47b935e70bed4929fceac5092ea5e6486248ddab f8cd2ce1908c6053c858cfe457afee50ff25c81e
go codex/joint/go/a05-writing-closure 38099f622d04f37171dffe443cfc7aa7d930f03c 1b73789fedd7eb64279bf155731fd29454def0a2
rust codex/joint/rust/a05-writing-closure 15a84a5018f0da72923e8a092f9944643e9af9f1 a398a1d64c94c64b0dc6228432ccf28fc0da2ac7
PINS
snapshot() {
  step "$1" "resources-$2" 0 bash -ec '
    date -u
    df -h "$LAB" "$TMPDIR"
    df -i "$LAB" "$TMPDIR"
    free -h
    nproc
    echo "$LAB"
    while read -r lang branch commit tree; do
      cd "$LAB/combined/$lang"
      echo "$lang"
      git log -1 --format="%H %T"
      test "$(git rev-parse HEAD)" = "$commit"
      test "$(git rev-parse HEAD^{tree})" = "$tree"
      git diff --exit-code --quiet HEAD --
      test -z "$(git status --porcelain -uall)"
    done < "$LAB/pins"
  '
}
```

首次联网准备仅下载四个全新检出。切勿从旧目录复制依赖。任一分支移动即停，报告偏差。克隆步骤独立于 A 计时。中断重连后重新设置原 LAB 和导出项、加载两个函数，勿重跑初始化。

```bash
cd "$LAB/combined" || exit 1
while read -r lang branch commit tree; do
  step prep "$lang" 0 git clone --depth 1 --single-branch -b "$branch" https://github.com/Cthaat/NekoTribe.git "$LAB/combined/$lang" || break
done < "$LAB/pins"
```

## Stage A · 离线门禁

目标小于 120 秒。沿用 R10 quick-retest 的三组知识测试及空表规则，改用上表 R10+ 固定树。无需安装依赖、数据库、模型。各命令单独执行。

```bash
snapshot A start || exit 1
cd "$LAB/combined/nuxt" || exit 1
step A node 0 node --version
step A core 0 node --test tests/knowledge-evaluation.test.mjs tests/knowledge-observation.test.mjs tests/knowledge-report.test.mjs
step A added 0 node --test tests/document-lexical.test.mjs tests/cross-backend-parity.test.mjs
step A score 0 node scripts/knowledge-evaluation/score.mjs
step A lexical 0 node scripts/knowledge-evaluation/lexical-offline.mjs
D=docs/plans/ai-community/experiment/review
step A blank-check 1 node scripts/knowledge-evaluation/labels.mjs check "$D/A.md" "$D/B.md"
step A blank-prepare 1 node scripts/knowledge-evaluation/labels.mjs prepare "$D/A.md" "$D/B.md" "$LAB/should-not-exist.json"
step A no-rulings 0 test ! -e "$LAB/should-not-exist.json"
```

两项 1 仅在确实因空白、未确认被拒绝时通过。找不到文件或导入失败仍需处理。核对 dataset 为 704150f06233fc6b2133f66ff7e707e052cbf25afca8d8817d5c7da0948215b4。报出分组 Hit@5、拒绝和泄漏，注明合成离线自测，非论文最终成绩。

## Stage B · 串行回归

先记录版本，再按下面顺序逐个运行。OOM、磁盘不足、工具缺失时立即单独执行 snapshot B incident1 并保存首错，暂停相关下游，未运行列出原因。禁止将环境故障的连锁结果重复计算为代码缺陷。测试环境禁加载生产配置。使用全新 node_modules。执行构建前检查 Node 内存上限与磁盘，输出和日志都需持久化。

```bash
snapshot B start || exit 1
step B git 0 git --version
step B python 0 python3 --version
step B node 0 node --version
step B yarn 0 corepack yarn --version
step B go 0 go version
step B rust 0 rustc --version
step B cargo 0 cargo --version
step B flutter 0 flutter --version
cd "$LAB/combined/nuxt" || exit 1
step B install-disk 0 df -h "$LAB" "$TMPDIR"
step B install-inodes 0 df -i "$LAB" "$TMPDIR"
# 确认余量和限额后再单独执行安装。
step B install 0 corepack yarn install --frozen-lockfile
step B prepare 0 corepack yarn nuxt prepare
step B contract 0 node scripts/contracts.mjs check --workspace-root ..
step B parity 0 node scripts/parity.mjs check --workspace-root ..
# 必须为 426 项，prestaged 缺省或为空。ready 不作为发布许可。
step B wave4-canonical 0 node --test tests/schema-migrations.test.mjs tests/wave4-feedback-and-b31-oracle.test.mjs
step B catalog 0 corepack yarn schema-catalog:check
step B plan 0 node scripts/migrate-db.mjs --plan
step B b31 0 node scripts/b31-persistence-schema-catalog.mjs --check
step B terms 0 corepack yarn ai-terms:check
step B types 0 corepack yarn typecheck --dotenv .env.example
step B business 0 node --test tests/b31-export-persistence.test.mjs tests/b31-lists-threads-exports.test.mjs tests/b32-og-etag.test.mjs tests/ai-knowledge-service.test.mjs tests/ai-knowledge-conversation-service.test.mjs
step B web 0 node --experimental-transform-types --test tests/ai-writing-client.test.mjs tests/ai-knowledge-client.test.mjs tests/public-share.test.mjs tests/browser-push.test.mjs tests/notification-local-delivery.test.mjs tests/b31-client.test.mjs
step B all 0 corepack yarn test
step B prebuild-disk 0 df -h "$LAB" "$TMPDIR"
step B prebuild-memory 0 free -h
# 暂停核对 cgroup、磁盘和堆上限，给系统和构建子进程留余量，必要时合理限制 NODE_OPTIONS 后再构建。
step B build 0 corepack yarn build
step B chunks 0 node scripts/check-client-chunks.mjs
step B ssr 0 node --test tests/acceptance/public-share-ssr.mjs
```

SSR 为回环模拟，单列 Redis 连接情况。每换一端先检查剩余资源。

```bash
cd "$LAB/combined/go" || exit 1
step B vet 0 go vet ./...
step B golang 0 go test -count=1 ./...
```

```bash
cd "$LAB/combined/rust" || exit 1
step B rust-check 0 cargo check --locked
step B rust-tests 0 cargo test --locked --lib --test contract_test --test ai_knowledge_route_test --test ai_conversation_route_test --test notification_store_test --test post_comment_notification_test --test post_create_notification_test --test post_like_repository_test
```

```bash
cd "$LAB/combined/flutter" || exit 1
step B pub 0 flutter pub get
step B analyze 0 flutter analyze --no-fatal-infos
step B flutter-target 0 flutter test --dart-define=NEKOTRIBE_GROUP_KNOWLEDGE_DOC_V1=true test/features/ai_writing_screen_test.dart test/features/group_posts_screen_test.dart test/features/post_detail_scope_test.dart test/features/compose_post_screen_test.dart test/features/api_contract_test.dart
step B flutter-all 0 flutter test
```

### B 增量 · 四个独立补丁

每项单独取证。用同一主候选作对照，不叠加补丁，不能把这四项的成功算作已测合并组合。对已在相同环境、相同 SHA/tree 完成的 Go、Rust、Flutter 主候选步骤可以引用旧 LAB 原始日志并标明复用来源。环境不同或日志不可核对时重新执行。Nuxt 必须补齐安装至 SSR，不用云端 CI 替代。检查点日志须确认定向匹配非空。先按以下命令仅准备补丁，逐项检查 HEAD 和 tree。任何偏移停止对应项，不改分支。

```bash
cat > "$LAB/patch-pins" <<'PINS'
cursor codex/joint/go/p12-cursor e44b109805c82ccc8a950a0ded9a4cda00a9558f 138f0a40eca0cfa760d5162ddab35af856a72ee7
calls codex/joint/go/p12-calls 46c237cdd1561c7cc4ed7983dc3b243e52d5757a 33e2408e49f454b1adf86029e6da282bd8de3acc
sse codex/joint/rust/p12-sse d3846ffb5c072985a52991eb78963819d8f60b5d 224b613bfe690ca27041b457fe9e60696dd76dd0
index codex/joint/rust/p12-index ab7199a76c466aa0a6ac6d487859c4802a644d55 9bb97026a3da3b2a807213a9d07d2bf6d0410b29
PINS
while read -r name branch head tree; do
  step prep "patch-$name" 0 git clone --depth 1 --single-branch -b "$branch" https://github.com/Cthaat/NekoTribe.git "$LAB/patches/$name" || break
  step B "pin-$name" 0 bash -ec '
    cd "$1"
    git log -1 --format="%H %T"
    test "$(git rev-parse HEAD)" = "$2"
    test "$(git rev-parse HEAD^{tree})" = "$3"
    test -z "$(git status --porcelain)"
  ' _ "$LAB/patches/$name" "$head" "$tree" || break
done < "$LAB/patch-pins"
```

Go 先取 `name=cursor`（#381），逐行执行并检查退出码，再手工改为 `name=calls`（#383）执行同一段。定向测试数不得与全量相加。缺 race 工具链时单列该项 BLOCKED。

```bash
name=cursor # 第二次改为 calls
cd "$LAB/patches/$name" || exit 1
step B "$name-vet" 0 go vet ./...
case "$name" in
  cursor) pattern='^TestCursorClosingConn' ;;
  calls) pattern='^TestCallHistory' ;;
  *) exit 1 ;;
esac
step B "$name-unit" 0 go test -v -count=1 ./internal/server -run "$pattern"
step B "$name-race" 0 go test -race -count=1 ./internal/server -run "$pattern"
step B "$name-all" 0 go test -count=1 ./...
step B "$name-final" 0 git status --short
```

Rust 先取 `name=sse`（#380），再手工改为 `name=index`（#382）。分别检查 summary_stream_disables_proxy_buffering、generation_stream_terminates_after_the_handler_result、restricted_knowledge_sse_never_requests_or_returns_provisional_text 与 feedback_and_group_bookmark_indexes_check_both_descending_columns。确认对应测试实际运行，空匹配无效。

```bash
name=sse # 第二次改为 index
export CARGO_TARGET_DIR="$LAB/rust-target-$name"
cd "$LAB/patches/$name" || exit 1
step B "$name-check" 0 cargo check --locked
step B "$name-tests" 0 cargo test --locked --lib --test contract_test --test ai_knowledge_route_test --test ai_conversation_route_test --test notification_store_test --test post_comment_notification_test --test post_create_notification_test --test post_like_repository_test
step B "$name-final" 0 git status --short
```

两份 Rust 补丁结束后单独执行一次 `snapshot B finish`。每端复核最终 HEAD、tree 与工作区，出现改动只报差异，不清理。补丁失败先同环境对照 Go #375 或 Rust #374，再查 R10。先发 B 检查点。

## Stage C · 真实联调

先查隔离服务与授权，缺失只算探针完成。原单主候选验收之外，每次仅替换一个补丁，在新的可恢复副本对照，单列 SHA 和前置。#381 比较固定会话负载的打开游标趋势、命名绑定、只读事务、提前关闭、异常、取消及并发。没有获准观察权限则该指标 BLOCKED。#383 在专用服务进程核对未设、0、1、显式空串、非法值、来源与发布器缺失、授权完整时的启停与实际落库。#380 观察两类 SSE 源站响应头和反向代理首事件时序，代理可能消费该头。#382 记录真实降序索引元数据。不得用模拟结果证明真库表现。

若下文 a08-oracle-race、a08-two-owners、a08-prefs 的子进程退出 2 且明确为缺前置，记 BLOCKED，保留 progress.json 原退出码。空白副本迁移前首次 --check 非零须先核对是否只缺待应用步骤。漂移、异常结构或连接失败时停下，不执行 --apply。

先单独执行 `snapshot C start`。仅在已批准可销毁、可恢复的专用 Oracle 和独立 Redis 上执行。缺一则相关项目 BLOCKED，禁止连共享环境。先关闭其他写入、队列和外发，确认没有真实账号。按文末 R10 联调附录逐项验证，文中的 R10 应用一律取上表 R10+，旧库准备版本保留。SQL、手工操作和设备观察也须逐项给出脱敏日志与进度，人工项退出码填不适用。

1. 迁移前先做端点聚合。核对 23 份 schema catalog、113 个 migrationChecksums、OpenAPI 与词法 JSON 的四端原始字节。新旧库分别验证升级、重跑幂等、故障副本拒绝与 50301。DDL 隐式提交，失败隔离副本，禁止自动逆向修库。
2. 三端导出 json、markdown、zip。以 UTC 创建时间 created_at为锚，验证 24h 前一瞬、恰好到期、之后和并发读取，过期不能下载，清理后核对 artifact_bytes 与 payload_base64 双空及幂等。队列默认关闭，独立批准后才测队列副本。
3. 真实三后端分享元数据、匿名 HTML、强 ETag/304、编辑与撤权。
4. A07 至少 51 条，跨端换游标，检查无重漏、权限撤销和删除。
5. A08 三端两账号同一合成端点唯一性竞态、分类及免打扰交叉读写。禁止外发，浏览器单次真实回执不在本次范围。

## Stage D · 逐格人工验收

单独执行 `snapshot D start`。逐格登记 Web 与 Flutter 各连接 Nuxt、Go、Rust。固定服务来源，记录实际 API 后端、客户端版本、截图或视频编号。登录换号、手工发帖、群组、群问答、消息断线及前后台恢复、导出、权限变化分别给出 PASS / FAIL / BLOCKED / 未运行。禁止用单测或模拟替代真机。退群、删帖、转私密、评论变更及账号切换均需检查无法沿用旧写作素材，验证两种超长精简、取消保留正文附件标签以及最后人工发布。Web 使用 HTTPS 或 localhost。

真实模型和 A05 实验需另有双人冻结、独立 Oracle/Qdrant、合成账号、审批文件、模型与预算凭证。缺少任一项即标 BLOCKED。不得代填真人表格。通过所有条件才按 Nuxt docs/plans/ai-community/experiment 内 report.md、capture.md、lexical.md 分别执行三条件和独立黑盒副本。黑盒必须逐阶段留 comparison.json/md，禁止回传 private.json。Q46–50 任一端未返回 403、引用跨群、过期历史闪回或 accessGate 失败，立即停相应链路。没有模型时继续非模型项目。

## 每阶段回传

| Stage / 子项 | PASS / FAIL / BLOCKED / 未运行 | 通过 / 失败 / 跳过 | 耗时 | 退出码 | 脱敏日志路径 |
| --- | --- | --- | --- | --- | --- |

附 LAB、四套实际 commit/tree、工具版本、资源变化、progress.json、6 格矩阵及缺口。每项 FAIL 截取首条有效错误，在另一套全新目录从 codex/joint/{nuxt,go,rust,flutter}/a05-report 按表中 R10 对照 SHA 和 tree 还原四端，复现一次最小失败命令。若疑似过渡校验引入差异，还需保持另三端不变，在独立目录使用 #377 的 Nuxt 5b04b1688f5058d13660a8e397da6f143995299f / af3278ac2c9647f3cd561c76e54371ced27755c9 复现最小命令。若分支不可得或环境不等价，标未归因。归类为新增回归、历史问题、组合冲突、环境受限或未归因，注明依据。不得重复累计专项与全量的通过数。只回传已脱敏摘要，不上传完整原始日志。

## 附录 · Stage C 操作细则

以下节选自 NekoTribe-A6-A01-A09-R10-integrated-retest.md，已排除真实推送，步骤约束以上文为准。

### A08 先验收迁移，再运行依赖 Oracle 的业务

`db:plan` 离线执行。下述连接和迁移部分仅限已授权、可销毁且能恢复的独立 Oracle 测试库。没有明确授权、隔离账号或可恢复快照时只执行离线命令。不得连接生产或现有共享开发库。确保无旧实例写入、无发送服务、无真实用户资料。参照 Nuxt 的 docs/architecture/schema-migrations.md 和 scripts/migrate-db.mjs。不要把凭据写入命令、文件或日志。

1. 本轮应有 30 组 113 步，新增 a08-push-endpoint-unique-v1。比对原有 112 项的 ID 与校验值完全不变。B3.1 清单应为 revision 2、14 步。检查 Nuxt、Go、Rust、Flutter 的全部 23 份清单相同，包括未登记在 Flutter sharedFiles 的副本。检查 Go 的 TestDefaultEnabledFlagsAndEmbeddedCatalogs 和 Rust 内置目录加载用例，排除旧 SHA 引起的加载失败。Rust 核对真实 OracleTx 更新一行时成功，事务接口另一条写入零行时回滚。
2. 分开准备新库与 R2 旧库快照副本。新库通过项目建库流程加载 data/neko_tribe-oracle-v2.sql，旧库用 R2 的 Nuxt 固定版本 d88f877a422666548b0788603a142c28d6bc3d40 准备，R3、R4、R5、R6、R7、R8、R9 和 R10 同为 113 步。旧库事先通过其匹配版本的 --check。新库和旧库的测试都要在明确核对连接目标后再执行。先核对下文只读聚合及文档中的 review_groups。旧库缺少索引时，R10 的 --check 应失败，三端相关 API 应报告 50301，不能回落内存或返回虚假成功。记录列表、串帖、偏好、订阅与导出可用性。
3. 独立的故障副本使用合成夹具分别准备同一端点跨账号重复、同一地址含大写主机或 :443、同名非唯一索引、错误列的唯一索引。显式迁移应在相关步骤失败，不得自动选择归属，不得改写订阅或记录该步成功。检查重复项、行数与身份字段原样保留。Oracle DDL 会隐式提交，仅恢复本轮测试副本，禁止直接修补迁移账本。
4. 在已明确获准的干净测试副本上设置 A08_DISPOSABLE_ORACLE=1 后操作。迁移时禁止其他实例写入，旧库初次 --check 的缺失按预期记录。不要把失败的副本继续用作新库。缺少 DBMS_LOCK 权限等情况单列环境问题。

每个隔离副本使用不同的前缀。只在核实 A08_DISPOSABLE_ORACLE=1、快照与聚合结果后逐行执行。旧库仅允许“缺少预期迁移”这一项预检失败，先人工核对并记录真实退出码，其他错误即停。故障副本绝不执行下列 apply。确认每次操作安全后再执行下一行。

```bash
cd "$LAB/combined/nuxt" || exit 1
test "${A08_DISPOSABLE_ORACLE:-}" = 1 || exit 1
step C new-before 0 node scripts/migrate-db.mjs --check
# 本行及下方命令须在确认为可迁移的副本后逐条执行。每条都复核目标库。
step C new-upgrade 0 node scripts/migrate-db.mjs --apply
step C new-after 0 node scripts/migrate-db.mjs --check
step C new-repeat 0 node scripts/migrate-db.mjs --apply
step C new-final 0 node scripts/migrate-db.mjs --check
```

5. 验证 UQ_PUSH_ENDPOINT 为 N_PUSH_SUBSCRIPTIONS 的 VALID、UNIQUE、单列 ENDPOINT ASC 索引。保留 UQ_PUSH_SUB_USER_EP。迁移记录只有一条，checksum 与清单一致。重启三个新实例后再做下文竞态验证。使用旧版冻结的 B2.3 范围清单时，单独报告与当前统一迁移历史的差异，不准篡改已固定的清单、跳过检查或强制启用服务。

```sql
SELECT i.index_name, i.table_name, i.status, i.uniqueness, c.column_position, c.column_name, c.descend
FROM user_indexes i JOIN user_ind_columns c ON i.index_name = c.index_name
WHERE i.index_name = 'UQ_PUSH_ENDPOINT' ORDER BY c.column_position;
SELECT step_id, checksum FROM n_schema_migrations WHERE step_id='a08-push-endpoint-unique-v1';
```

### A01 与 A02 导出


#### A01 UTC 24 小时专项
真实联调另需三个本机回环监听的测试实例、同一隔离 Oracle 副本和两个不同的合成账号 A/B。分别核实各端账号身份和 B 的有效登录状态。每个后端各自为 A 创建小于 8 MiB 的 JSON、Markdown 和 ZIP，记录创建回执中的时间、长度与格式。配置不同进程时区并核实数据库会话时区，记录是否确实不同，不要修改服务器系统时间或共享库配置。

以下 Python 3.11 脚本只向三个指定的 127.0.0.1 端口发送 GET，不跟随重定向，不创建任务。状态和下载接口本身会清理已到期的合成产物。只在确认是本次获准的隔离副本后使用。以安全方式在测试进程环境内提供 A01_ISOLATED=yes、A01_JOB（本轮生成的任务 ID）、A01_OWNER（A 的数值 ID）、A01_MODE，以及 A01_NUXT_PORT、A01_GO_PORT、A01_RUST_PORT。A01_NUXT_A、A01_GO_A、A01_RUST_A 分别为三端 A 的短期 Bearer 令牌原值，B 同理以 _B 结尾。禁止把密钥写入脚本、历史、日志、报告或对话，关闭 shell 跟踪。没有凭据时停止此步骤并标 BLOCKED。执行完毕清除这些临时环境变量或退出隔离子进程。

将下段保存到 $LAB/r10-read-export.py。每次只验证一个任务。用 step C export-sample01 0 python3 -I "$LAB/r10-read-export.py" 执行并记录退出码，标签使用不含账号标识的样本编号。A01_ORDER 默认 NUXT,GO,RUST，可调整首读端。先检查 ready，再对不同任务分别检查 expired-status 及 expired-download，令三个后端都承担首次清理。不要用多次读同一已清理任务代替三次首次清理。

```python
import os, re, io, json, zipfile, hashlib, http.client
from datetime import datetime, timedelta, timezone

class Mismatch(Exception):
    pass

def check(ok, label):
    if not ok:
        raise Mismatch(label)

def instant(text):
    t = datetime.fromisoformat(text.replace('Z', '+00:00'))
    check(t.utcoffset() == timedelta(0), 'timestamp is not UTC')
    return t.astimezone(timezone.utc)

def request(port, token, suffix, status, code=None):
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=15)
    try:
        conn.request('GET', '/api/v2/account/exports/' + job + suffix,
                     headers={'Authorization': 'Bearer ' + token, 'Accept-Encoding': 'identity'})
        r = conn.getresponse()
        check(r.status == status, 'HTTP expected %d got %d' % (status, r.status))
        directives = {part.strip().lower() for part in r.getheader('Cache-Control', '').split(',')}
        check({'private','no-store'} <= directives, 'cache directives')
        data = r.read(limit + 1)
        check(len(data) <= limit, 'fixture exceeds 8 MiB')
        if code is not None:
            check(json.loads(data)['code'] == code, 'business code')
            return
        if not suffix:
            return json.loads(data)['data']
        return r.getheader('Content-Type','').split(';')[0].strip().lower(), data
    finally:
        conn.close()

def verify_file(meta, content_type, body):
    check(len(body) == meta['artifactBytes'] and len(body) > 0, 'file length')
    fmt = meta['format']
    check(content_type == {'json':'application/json', 'zip':'application/zip',
                           'markdown':'text/markdown'}[fmt], 'file type')
    if fmt == 'markdown':
        lines = body.decode('utf8').splitlines()
        check(lines[2] == '- User ID: ' + str(owner), 'markdown owner')
        check(lines[3].startswith('- Exported At: '), 'markdown date header')
        stamp = lines[3].removeprefix('- Exported At: ')
    else:
        if fmt == 'zip':
            with zipfile.ZipFile(io.BytesIO(body)) as z:
                check(sum(i.file_size for i in z.infolist()) <= limit, 'inflated ZIP limit')
                check(len(set(z.namelist())) == len(z.infolist()) and z.testzip() is None, 'ZIP integrity')
                check({'manifest.json','profile.json','posts.json','bookmarks.json'} <= set(z.namelist()), 'ZIP entries')
                manifest = json.loads(z.read('manifest.json'))
        else:
            manifest = json.loads(body)['manifest']
        check(manifest['userId'] == owner and manifest['format'] == fmt, 'manifest identity')
        stamp = manifest['exportedAt']
    check(instant(stamp) == instant(meta['createdAt']), 'manifest timestamp')
    return hashlib.sha256(body).digest()

stage = 'inputs'
limit = 8 * 1024 * 1024
try:
    check(os.environ.get('A01_ISOLATED') == 'yes', 'missing isolation confirmation')
    job = os.environ['A01_JOB']
    check(re.fullmatch('(?:q1-)?[0-9a-f]{32}',job), 'invalid synthetic job id')
    owner = int(os.environ['A01_OWNER'])
    mode = os.environ['A01_MODE']
    check(mode in ('ready','expired-status','expired-download'), 'unknown mode')
    order = os.environ.get('A01_ORDER','NUXT,GO,RUST').split(',')
    check(sorted(order) == ['GO','NUXT','RUST'], 'backend order')
    ports = {k:int(os.environ['A01_'+k+'_PORT']) for k in order}
    check(len(set(ports.values())) == 3 and all(0 < p < 65536 for p in ports.values()), 'ports')
    seen = None
    for k in order:
        port = ports[k]
        a,b = [os.environ['A01_'+k+'_'+role] for role in ('A','B')]
        check(a and b and a != b, 'use separate accounts')
        stage = k + ' non-owner'
        for suffix in ('', '/download'):
            request(port,b,suffix,404,40401)
        stage = k + ' owner'
        if mode == 'expired-download':
            request(port,a,'/download',410,41001)
        meta = request(port,a,'',200)
        check(meta['id'] == job and meta['userId'] == owner, 'status identity')
        first, last = instant(meta['createdAt']), instant(meta['expiresAt'])
        check(last - first == timedelta(hours=24), '24h window')
        if mode == 'ready':
            check(meta['status'] == 'ready', 'expected ready')
            stage = k + ' download'
            digest = verify_file(meta, *request(port,a,'/download',200))
        else:
            check(meta['status'] == 'expired' and meta.get('artifactBytes') is None, 'expired metadata')
            request(port,a,'/download',410,41001)
            digest = None
        row = (first, last, meta['format'], digest)
        check(seen is None or row == seen, 'cross-backend mismatch')
        seen = row
        print(k, mode, 'HTTP checks passed')
except Exception as exc:
    reason = str(exc) if isinstance(exc, Mismatch) else type(exc).__name__
    print('STOP',stage,reason)
    raise SystemExit(1)
```

用绑定参数在**隔离副本**执行下列只读查询。记录生成后、首次清理后、重启再读后三次结果。不要输出 payload_base64、任务 ID 或用户 ID。

```sql
SELECT status,
       TO_CHAR(created_at, 'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"') AS created_utc,
       TO_CHAR(expires_at, 'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"') AS expires_utc,
       CASE WHEN expires_at = created_at + INTERVAL '1' DAY THEN 1 ELSE 0 END AS ttl_ok,
       CASE WHEN expires_at <= SYS_EXTRACT_UTC(SYSTIMESTAMP) THEN 1 ELSE 0 END AS due_now,
       CASE WHEN artifact_bytes IS NULL THEN 1 ELSE 0 END AS bytes_cleared,
       CASE WHEN payload_base64 IS NULL THEN 1 ELSE 0 END AS payload_cleared
FROM n_account_export_jobs
WHERE job_id = :test_job_id AND user_id = :test_owner;
```

1. 正常任务用 ready 模式。核对创建回执、状态与查询时间，确认 24 小时窗口，三个读端返回同一产物。三个创建端都要覆盖。脚本比较同一任务的原始字节，跨任务只对照可见数据。下载后的业务字段、文件另存和重新打开按下方原始要求另验。
2. 用专用夹具准备恰好跨过截止点的任务，保持两列相差 24 小时。不要修改原任务或改系统时钟。单独覆盖 status 已为 expired 但仍残留产物、旧 pending 和 running 到期的情况。两个到期模式分别以状态和下载为首次所有者请求，首个状态应 expired，下载应 41001，反复访问与服务重启后仍如此，两个 cleared 值均应为 1。另用独立样本确认非所有者访问只得 40401，不能先清理他人产物。
3. 在独立故障副本或现有故障夹具验证清理更新影响 0 行、更新报错、事务提交失败。不能宣称已清理或继续下载文件。目标为 50301。即使客户端收到失败也要用新连接确认最终状态，注明提交结果能否确定，切勿把模拟回滚当作真实数据库证据。
4. 报告逐项给出创建端、首读端、格式、时区、HTTP 及业务码、时间差、清理前后两个空值标志、重启结果和日志位置。测试脚本在服务器首次运行，先区分脚本或依赖错误与业务回归，出现意外授权立即停止该样本。

#### A01 与 A02 的业务和设备验收

- 有获准的隔离 Oracle 环境才执行真实联调。准备非空 A、无数据 B 两个合成账号。A 有本人可见的中文帖子、已删除帖子、可见与不可见收藏。分别从 Web 和 Flutter 申请 json、markdown、zip。与 specifications/requirements/account-resources.json 的权限范围核对，核实正文、收藏编号、条数、字节及归档可解压。B 能导出空集合但不能读取 A 的任务或产物，越权返回 40401。对照 42201、40901、41001 及 private, no-store。
- 三后端分别确认导出结果来自本账号数据。数据库暂不可用、快照读取失败、写入失败和归档损坏均不得返回假成功。区分真实空账号、403/404、状态未就绪、24 小时过期和故障。导出必须能在服务重启后从另一实例读取。并发请求验证同一账号已有 pending/running 时冲突。默认请求内生成和开启队列两种模式分别给出结论。
- Android、Windows 各自保存三种格式，关闭页面后用系统重新打开，核对下载与保存的字节。测试取消、无写权限、重试、切换账号、数据晚到、既有文件保留和临时文件清理。移动端系统选择器接手后，单独记录切换账号时平台写入的实际行为。Flutter Web 的浏览器下载回退仅能提示已发起下载。未具备设备时明确标注 BLOCKED。

### A03 分享元数据

- 先执行上面组合构建后的 tests/acceptance/public-share-ssr.mjs。该脚本启动临时 Nuxt 进程及回环模拟元数据接口，不需要业务账号。记录图标、匿名 HTML、撤回与 503、受保护路由的结果。#343 的 CI 中连接本机 Redis 时被拒绝，页面专项仍通过。独立服务器请单列 Redis 与数据库可用性，缺少真实后端不可用模拟结果代替。请确保回环地址没有生产 Redis 或业务服务。

- 在获准的隔离环境调用 GET /api/v2/public/og-meta?type=post&id=101 和 type=tag&id=rust。无记录或不可见必须 40401，不能命中示例标题或示例域名。存在真实公开记录时，只返回该条公开信息。标签数量排除已删除、不可见和账号不符合公开条件的帖子。检查 user、group、私密个人资料、停用账号和解散群组。无权限造数时列出实际覆盖条件。
- 记录匿名首次 200、相同强标签 304 空正文、弱标签及其他后端标签 200。使用测试凭据时应为 200 和 private, no-store。编辑后旧标签不能命中，撤回后携旧标签仍返回 40401，不得出现旧正文、图片或公开缓存头。按 B3.2 草案分别检查 nuxt、go、rust 前缀。三个后端都是本轮候选。
- 从两个公开测试帖的分享按钮取得实际链接。用无 Cookie、不执行 JS 的客户端逐个请求，先记录未跟随跳转的 HTTP 状态和脱敏 Location，再检查最终 HTML 的 og:title、og:image、og:url 及 canonical 是否对应各自对象。把其中一条转为不可见，匿名请求相同地址并复核旧元数据已撤销，另一条仍与修改前相同。当前分享链接为本地化的 /tweet/{id}，本轮在未登录时仅展示公开摘要。独立检查上述脚本使用的模拟接口及实际 Nuxt、Go、Rust 数据源，三者分开出结果。分别配置 NUXT_API_SERVER_BASE 与 NUXT_PUBLIC_SITE_URL 验证上游路由和站点规范来源。预览不得转发访客鉴权，不得加载真实私有图片，分享页与撤权页均应 no-store，页面图标应返回 PNG。检查话题、群主页、用户资料和非公开对象。登录含二次验证后返回原分享对象，站外路径、群帖、通知和邀请不得作为任意回跳目标。切换语言、浏览器前进后退及重新打开页面时，检查标题、正文、登录状态、控制台 hydration 和旧内容残留。把页面结果单列，不把接口通过算作页面通过。请勿绕过登录或改变线上权限。


### A07 自定义列表、成员搜索及串帖找回

1. 在三后端分别请求 `GET /api/v2/lists/{id}/timeline`。旧请求保留数组，最多 50 条。首屏加 `?pageMode=cursor`，核对 `data.items` 和 `data.nextCursor`。后续使用 `?pageMode=cursor&cursor=<上页原值>`。使用现有合成数据或授权测试库，覆盖 0、49、50、51、100、101 条可见记录。检查页长分别为 [0]、[49]、[50]、[50,1]、[50,50]、[50,50,1]，末页游标为 null，中间页指向第 50 条。核对完整内容，含中文、空内容媒体帖与长 CLOB。
2. 构造同一创建时间、相同编号但不同作者的普通帖和串内成员，令它们处于第 50、51 条。按时间、来源（thread 先于 post）和编号严格倒序，以 source + id 比较三端完整有序集合。记录游标前缀、43 位排序键、最后交付的记录。对照真实库的 TIMESTAMP 精度，禁止先转毫秒再排序。用 Nuxt 页尾游标在 Go 续读、Go 到 Rust、Rust 到 Nuxt，要求无重复或漏项。翻页间插入更新的动态及删除边界项后再取下一页。
3. 在每页之间用不同合成样本分别撤销关注、移除成员、双向拉黑、停用或删除账号、转为私有列表。确认新一页不返回失去访问权的数据。普通帖核实仅提及成员可见，串帖核实每个节点的私密、关注者、已删除和不可见锚点。错误来源不得触发详情请求。核对原可见记录被撤回后详情拒绝，非所有者读取私有列表返回 40401。重复参数、错误模式、缺模式带游标、空游标、跨列表或错误长度与来源位均返回 42201。不得将 SQL 异常或依赖不可用报告成空集合。
4. 两客户端都做一次“搜索昵称 → 明确选择账号 → 添加 → 移除”，再从该账号个人页进入列表添加。核实重复添加幂等、并发第 200/201 人上限、不能添加停用或拉黑成员、列表外用户不可写。输入新关键字时延迟旧响应，切换列表时延迟上一页，切换账号、关闭页面、离线恢复时不残留旧结果。记录搜索接口限制和重试结果。
5. 重新登录后从包含串帖作者的列表定位一条非首段记录，使用串内成员编号读回全串。普通帖只进入普通帖详情，旧服务无来源数组按单页展示且没有猜测入口。覆盖无参数旧端 → 新服务以及新端 → 上轮旧服务。记录 6 种双端与三后端组合每一格的实际环境及结果。
6. 请报告单独的 A07 自动化与真实数据结果。GitHub 的 SQL 字符串和受控数据测试不能代替 Oracle 实测。缺少可控 Oracle 或设备时对应行写 BLOCKED，不以公共实例代测。


### A08 合成登记与竞争

#### 端点归属与上线前数据检查

仅在获准的独立 Oracle 测试库中，使用只读账户在测试前和清理后各执行一次。返回聚合数即可，不导出原始端点、密钥、设备或账号标识。

```sql
SELECT COUNT(*) AS shared_endpoints,
       COALESCE(SUM(registrations), 0) AS affected_registrations
FROM (
  SELECT endpoint, COUNT(*) AS registrations
  FROM n_push_subscriptions
  GROUP BY endpoint
  HAVING COUNT(DISTINCT user_id) > 1
);

SELECT COUNT(*) AS over_quota_users
FROM (
  SELECT user_id
  FROM n_push_subscriptions
  GROUP BY user_id
  HAVING COUNT(*) > 10
);
```

R2 的 (user_id, endpoint) 约束仅在账号内去重。R10 还要求全局唯一索引和三后端一致的登记策略。聚合数为零只能说明现有样本无冲突。若存在歧义，记录为独立风险，停止该副本的投递和升级，禁止自动迁移、删除或合并。另查空账号的并发写入结果。

#### 三个后端共用 Oracle 的并发复测

在已授权的独立测试库和专用空账号上运行，先确认没有推送发送器、生产数据或其他测试进程共用该账号。三个后端必须使用同一个库。只向回环地址发送请求。将 Nuxt、Go、Rust 分别映射到独立的本机回环端口，由服务器安全注入 A08_NUXT_PORT、A08_GO_PORT、A08_RUST_PORT 和相应的 A08_NUXT_TOKEN、A08_GO_TOKEN、A08_RUST_TOKEN。A08_USER_ID 为同一测试账号 ID。满足条件后仅在测试进程设置 A08_ISOLATED=1。不得回传这些值。缺少条件就标 BLOCKED，继续其他项目。脚本只删除本轮随机前缀生成的合成登记，失败后仍应从授权库核实无残留。

```bash
step C a08-oracle-race 0 node --input-type=module <<'NODE'
import {randomUUID,randomBytes,createECDH} from 'node:crypto'
const env=process.env
const owner=Number(env.A08_USER_ID)
const stacks=['NUXT','GO','RUST']
const prefix='https://push.example.org/a08/'+randomUUID()+'/'
const devices='/api/v2/push/subscriptions'
const ports=stacks.map(s=>Number(env['A08_'+s+'_PORT']))
if (env.A08_ISOLATED!=='1'||!Number.isSafeInteger(owner)||owner<=0||new Set(ports).size!==3||
    ports.some(p=>!Number.isInteger(p)||p<1||p>65535)||stacks.some(s=>!env['A08_'+s+'_TOKEN'])) {
  console.log('BLOCKED: isolated account and three backends required')
  process.exit(2)
}
function check(ok,label){if(!ok) throw new Error(label)}
async function call(i,method,path,body){
  const headers={authorization:'Bearer '+env['A08_'+stacks[i]+'_TOKEN'],'cache-control':'no-cache'}
  if(body) headers['content-type']='application/json'
  const r=await fetch('http://127.0.0.1:'+ports[i]+path,{
    method,headers,body:body?JSON.stringify(body):undefined,redirect:'error',signal:AbortSignal.timeout(15000)
  })
  const {code,data}=await r.json()
  return {status:r.status,code,data}
}
const ok=r=>r.code===200&&r.status===200
async function list(i){
  const r=await call(i,'GET',devices)
  check(ok(r)&&Array.isArray(r.data)&&r.data.every(x=>x.userId===owner&&typeof x.endpoint==='string'&&
    typeof x.id==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(x.id)),'list or ownership')
  return r.data
}
function add(i,n){
  const data={endpoint:prefix+n,keys:{p256dh:createECDH('prime256v1').generateKeys().toString('base64url'),
    auth:randomBytes(16).toString('base64url')}}
  return call(i,'POST',devices,data)
}
const remove=(i,id)=>call(i,'DELETE',devices+'/'+encodeURIComponent(id))
async function pair(label,requests){
  const results=await Promise.allSettled(requests)
  console.log(label,results.map(r=>r.status==='fulfilled'?[r.value.status,r.value.code]:'transport-error'))
  check(results.every(r=>r.status==='fulfilled'),label)
  return results.map(r=>r.value)
}
async function compare(n){
  const sets=[]
  for(let i=0;i<3;i++){
    const rows=await list(i)
    check(rows.length===n&&rows.every(x=>x.endpoint.startsWith(prefix)), 'wrong device count or scope')
    sets.push(JSON.stringify(rows.map(x=>[x.id,x.endpoint]).sort()))
  }
  check(new Set(sets).size===1,'inconsistent device sets')
}
let started=false,stage='preflight'
try {
  for(let i=0;i<3;i++){
    const prefs=await call(i,'GET','/api/v2/notifications/preferences')
    check(ok(prefs)&&prefs.data?.userId===owner&&(await list(i)).length===0,'wrong or nonempty account')
  }
  started=true
  stage='setup'
  for(let n=0;n<9;n++) check(ok(await add(n%3,n)),'seed')
  await compare(9)
  for(let i=0;i<3;i++){
    const j=(i+1)%3,k=(i+2)%3
    stage=stacks[i]+'-'+stacks[j]
    const create=await pair(stage+' create',[add(i,'a'+i),add(j,'b'+i)])
    const winner=create.find(ok)
    check(winner&&create.some(r=>r.status===422&&r.code===42201),'quota')
    await compare(10)
    const id=winner.data.id
    const n=winner.data.endpoint.slice(prefix.length)
    check(winner.data.userId===owner&&winner.data.endpoint.startsWith(prefix)&&
      (await list(k)).some(x=>x.id===id&&x.endpoint===prefix+n),'winner ownership')
    const renew=await pair(stage+' renew',[add(i,n),add(j,n)])
    check(renew.every(r=>ok(r)&&r.data.id===id),'renew')
    await compare(10)
    const del=await pair(stage+' delete',[remove(i,id),remove(j,id)])
    check(del.some(r=>ok(r)&&r.data.deleted===true&&r.data.id===id)&&
      del.some(r=>r.status===404&&r.code===40401),'delete')
    await compare(9)
    const same=await pair(stage+' same endpoint',[add(i,n),add(j,n)])
    check(same.every(ok)&&same[0].data.id===same[1].data.id,'duplicate endpoint')
    await compare(10)
    const saved=(await list(k)).find(x=>x.endpoint===prefix+n)
    check(saved&&saved.id===same[0].data.id&&ok(await remove(k,saved.id)),'remove after replay')
    await compare(9)
  }
} catch {
  console.error('FAILED stage',stage)
  process.exitCode=1
} finally {
  if(started){
    try {
      for(const x of await list(0)) if(x.endpoint.startsWith(prefix)) check(ok(await remove(0,x.id)),'cleanup')
      await compare(0)
      console.log('cleanup verified')
    } catch {
      console.error('cleanup not verified, inspect isolated account')
      process.exitCode=1
    }
  }
}
NODE
echo "A08 oracle concurrency exit=$?"
```

遇到 429 时记录限流层并按其正常等待时间单独重试，不能关闭限流或把 429 当作配额拒绝。若端口分配、授权、账号隔离、共享库或时间窗口未满足，分开记录原因。并发发起不保证数据库语句重叠，应结合两个实例的事务时间和数据库行数判断，不能以一次通过断言没有竞争。

#### 两个账号跨后端争用同一端点

先完成上面的单账号检查和清理。另准备一个获准的空账号乙，注入 A08_OTHER_USER_ID、A08_OTHER_NUXT_TOKEN、A08_OTHER_GO_TOKEN 和 A08_OTHER_RUST_TOKEN。其余变量与单账号一致。确保两个账号都专供本轮、没有发送进程、所有服务都连接同一隔离 Oracle。每组检查争抢、失败方越权删除、重试、原账号续订及解除后重新登记。逐次从三端回读。不得开启 shell 跟踪或输出环境。缺少任一条件单列 BLOCKED。

```bash
step C a08-two-owners 0 node --input-type=module <<'NODE'
import { randomUUID, randomBytes, createECDH } from 'node:crypto'
const env=process.env, stacks=['NUXT','GO','RUST'], users=[0,1]
const ids=[Number(env.A08_USER_ID),Number(env.A08_OTHER_USER_ID)]
const ports=stacks.map(x=>Number(env['A08_'+x+'_PORT']))
const token=(u,i)=>env['A08_'+(u?'OTHER_':'')+stacks[i]+'_TOKEN']
if(env.A08_ISOLATED!=='1'||ids[0]===ids[1]||ids.some(x=>!Number.isSafeInteger(x)||x<1)||
  new Set(ports).size!==3||ports.some(p=>!Number.isInteger(p)||p<1||p>65535)||
  stacks.some((_,i)=>!token(0,i)||!token(1,i)||token(0,i)===token(1,i))){
  console.log('BLOCKED: require isolated database and two distinct accounts on three loopback ports')
  process.exit(2)
}
const root='/api/v2/push/subscriptions', unique=randomUUID()
const endpoints=new Set()
const check=ok=>{if(!ok) throw Error('assertion failed')}
const ok=r=>r.status===200&&r.code===200
const rejected=r=>r.status===422&&r.code===42201&&r.data==null
async function request(u,i,method,path=root,body){
  const res=await fetch('http://127.0.0.1:'+ports[i]+path,{
    method,redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{authorization:'Bearer '+token(u,i),'cache-control':'no-cache','content-type':'application/json'},
    body:body?JSON.stringify(body):undefined
  })
  const {code,data}=await res.json()
  return {code,data,status:res.status}
}
async function list(u,i){
  const r=await request(u,i,'GET')
  check(ok(r)&&Array.isArray(r.data)&&r.data.every(row=>row.userId===ids[u]&&
    typeof row.id==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(row.id)&&
    !('keys' in row||'auth' in row||'p256dh' in row||'authSecret' in row)))
  return r.data
}
async function inspect(owner=-1,id,endpoint){
  for(const u of users) for(const i of stacks.keys()){
    const rows=await list(u,i)
    if(u===owner) check(rows.length===1&&rows[0].id===id&&rows[0].endpoint===endpoint)
    else check(rows.length===0)
  }
}
const post=(u,i,endpoint)=>request(u,i,'POST',root,{endpoint,userAgent:'isolation-'+u,keys:{
  auth:randomBytes(16).toString('base64url'),p256dh:createECDH('prime256v1').generateKeys().toString('base64url')
}})
const del=(u,i,id)=>request(u,i,'DELETE',root+'/'+encodeURIComponent(id))
async function remove(u,i,id){
  const r=await del(u,i,id)
  check(ok(r)&&r.data?.id===id&&r.data?.deleted===true)
}
let stage='preflight', started=false
try {
  for(const u of users) for(const i of stacks.keys()){
    const prefs=await request(u,i,'GET','/api/v2/notifications/preferences')
    check(ok(prefs)&&prefs.data?.userId===ids[u])
  }
  await inspect()
  started=true
  for(const i of stacks.keys()) for(const swap of users){
    const j=(i+1)%3, k=(i+2)%3
    const tag=stacks[i]+'-'+stacks[j]+'-'+swap
    const suffix='/a08/'+unique+'/'+tag+'?token=AbC'
    const endpoint='https://push.example.org'+suffix
    endpoints.add(endpoint)
    const alias='https://PUSH.example.org.:443/discard/%2e%2e'+suffix+'#fragment'
    endpoints.add(alias)
    stage=tag+' race'
    const both=await Promise.allSettled([post(0,i,swap?alias:endpoint),post(1,j,swap?endpoint:alias)])
    check(both.every(x=>x.status==='fulfilled'))
    const replies=both.map(x=>x.value)
    console.log(stage,replies.map(r=>[r.status,r.code]))
    const w=replies.findIndex(ok), loser=1-w
    check(w>=0&&rejected(replies[loser]))
    const row=replies[w].data
    check(row.userId===ids[w]&&row.endpoint===endpoint)
    await inspect(w,row.id,endpoint)
    stage=tag+' conflict'
    check(rejected(await post(loser,k,endpoint)))
    const denied=await del(loser,k,row.id)
    check(denied.status===404&&denied.code===40401)
    await inspect(w,row.id,endpoint)
    stage=tag+' renewal'
    const renewed=await post(w,k,alias)
    check(ok(renewed)&&renewed.data.id===row.id)
    await remove(w,k,row.id)
    await inspect()
    stage=tag+' re-register'
    const next=await post(loser,i,endpoint)
    check(ok(next)&&next.data.id!==row.id)
    await inspect(loser,next.data.id,endpoint)
    await remove(loser,j,next.data.id)
    await inspect()
    console.log(tag,'verified')
  }
} catch {
  console.error('FAILED stage',stage)
  process.exitCode=1
} finally {
  if(started){
    for(const u of users) for(const i of stacks.keys()) try {
      for(const row of await list(u,i)) if(endpoints.has(row.endpoint)) await remove(u,i,row.id)
    } catch {process.exitCode=1}
    try {await inspect(); console.log('empty account check passed')}
    catch {console.error('manual isolated cleanup verification required'); process.exitCode=1}
  }
}
NODE
echo "A08 two owners exit=$?"
```

另外请在受控数据库边界由测试人员验证失败方 POST 前后原登记的密钥、设备标记和更新时间没有变化。只上报相等与否及影响行数。检查三端数据库查询在锁等待、忽略冲突返回零行和异常行数时均不生成成功回执。不使用任何生产服务、公共投递地址或真实消息。

### A08 分类提醒与免打扰专项

先确认 R10+ 候选与对照提交。以下从真实产生事件的业务入口发起，使用独立且可丢弃的账号、数据库、Redis、两个实例和受控浏览器。每组选择不同的新资源，避免重复点赞、历史已读或幂等去重污染结果。每步先记录对应账号的未读基线，明确私信和通知两套计数的口径。缺少对应业务入口、账号权限或监测条件时逐项标记 BLOCKED。禁止通过直接插入通知表冒充业务成功。

| 场景 | 核验标准 |
| --- | --- |
| 默认与正向对照 | 新账号无偏好行、已有全开行各做一次。核对应用写入一条通知，刷新列表能看到，未读按既有口径收敛，每个接收会话的 notification_created 只出现一次。先证明 WS 连接正常 |
| 六类单独关闭 | mentions 对应 mention，likes 对应 like，replies 对应 comment 和 reply，follows 对应 follow，directMessages 对应 direct_message，groupEvents 对应 group_invite、group_post 和 group_comment。核对关闭一类后其他类仍正常，恢复开关后用新事件验证。retweet 只受总开关和免打扰约束 |
| 旧设置冲突 | 原有类型禁用或接收者不活跃按原规则不写通知。原有总推送关闭且新偏好开启时不提醒。新偏好 pushEnabled=false 且旧开关打开时保留社区记录，抑制在线提醒。登录告警仍按安全设置和旧开关处理，禁止测试真实邮箱 |
| 免打扰 | 验证跨午夜 22:00–07:00，起止相同全天，开始分钟生效、结束分钟放行。固定时刻的单测以 America/New_York 08:00–09:00 为例，2026-01-01 12:30Z 放行，2026-07-01 12:00Z 和 12:30Z 静默，13:00Z 放行。实际服务按当前时间在测试账号设置相应窗口，不改宿主时钟 |
| 事务与降级 | 模拟偏好读取失败时保留站内写入并静默。模拟主写入失败或回滚时核对没有误报。私信静默时依旧向双方传 direct_message 正文事件，聊天可同步，未读摘要可重新拉取，第三人收不到。群邀请、群帖、群评论保留原有权限检查 |
| 两端操作 | Web 暂改开始时间，切换另一分类，确认输入保留，状态标记反映已保存的窗口。Flutter 逐项切换六类，抓取脱敏后的 PATCH 字段名，确认只改一项，换号后不残留，Web 重读一致。区分未刷新页面、手动重读、未读汇总和系统弹窗，分别记录 |
| 跨实例 | 轮流由三端保存偏好并从其余端发出新事件。静默的站内记录刷新可见，两实例均无该条 notification_created、页面提示或桌面弹窗。随后恢复开关并重新证明正向投递，排除断线或服务异常导致的假成功 |

单列事件来源、保存端、发送端、接收端、设置值、通知行数、未读差值、WS 事件类型与次数、受控桌面提示次数。隐去正文、用户信息与令牌。本轮没有启用离线发送器或原生手机推送。禁止把订阅登记、在线提醒或模拟事件当作供应商接受或设备送达。

#### 三端偏好写入与交叉读取

沿用前文 A08 单账号回环端口与认证变量。只用已授权的可丢弃账号，独占测试窗口，确保没有发送器或外部服务。先做无偏好行的默认行为试验。确认允许创建或更新偏好行后，在该进程设置 A08_PREFS_DISPOSABLE=1。下面会尝试恢复原先字段值，新增的偏好行和修改时间不会自动复原。不要对共享账号运行。输出 2 表示缺少环境，1 表示用例或恢复失败。

```bash
step C a08-prefs 0 node --input-type=module <<'NODE'
const env=process.env
const owner=Number(env.A08_USER_ID)
const stacks=['NUXT','GO','RUST']
const path='/api/v2/notifications/preferences'
const ports=stacks.map(s=>Number(env['A08_'+s+'_PORT']))
if (env.A08_PREFS_DISPOSABLE!=='1'||env.A08_ISOLATED!=='1'||!Number.isSafeInteger(owner)||owner<=0||new Set(ports).size!==3||
    ports.some(p=>!Number.isInteger(p)||p<1||p>65535)||stacks.some(s=>!env['A08_'+s+'_TOKEN'])) {
  console.log('BLOCKED: isolated account and three backends required')
  process.exit(2)
}
function check(ok,label){if(!ok) throw new Error(label)}
async function call(i,method,path,body){
  const headers={authorization:'Bearer '+env['A08_'+stacks[i]+'_TOKEN'],'cache-control':'no-cache'}
  if(body) headers['content-type']='application/json'
  const r=await fetch('http://127.0.0.1:'+ports[i]+path,{
    method,headers,body:body?JSON.stringify(body):undefined,redirect:'error',signal:AbortSignal.timeout(15000)
  })
  const {code,data}=await r.json()
  return {status:r.status,code,data}
}
const ok=r=>r.code===200&&r.status===200
const channels=['mentions','likes','replies','follows','directMessages','groupEvents']
const flags=[...channels,'pushEnabled','quietHoursEnabled']
const fields=[...flags,'quietStart','quietEnd','timezone']
let stage='initial', original, attempted=false
function snapshot(r){
  check(ok(r)&&r.data?.userId===owner,'owner')
  const p=r.data
  check(flags.every(k=>typeof p[k]==='boolean')&&fields.slice(-3).every(k=>typeof p[k]==='string'&&p[k]),'shape')
  return Object.fromEntries(fields.map(k=>[k,p[k]]))
}
function equal(actual,expected){
  check(fields.every(k=>actual[k]===expected[k]),'different value')
}
async function verify(expected){
  for(const i of stacks.keys()) equal(snapshot(await call(i,'GET',path)),expected)
}
async function change(i,patch,expected){
  attempted=true
  equal(snapshot(await call(i,'PATCH',path,patch)),expected)
  await verify(expected)
}
try {
  original=snapshot(await call(0,'GET',path))
  await verify(original)
  const defaults={...Object.fromEntries(channels.map(k=>[k,true])),pushEnabled:true,
    quietHoursEnabled:false,quietStart:'22:00',quietEnd:'07:00',timezone:'UTC'}
  for(const i of stacks.keys()){
    stage=stacks[i]+' initialize'
    await change(i,defaults,defaults)
    for(const field of [...channels,'pushEnabled']){
      stage=stacks[i]+' '+field
      await change(i,{[field]:false},{...defaults,[field]:false})
      await change(i,{[field]:true},defaults)
    }
    stage=stacks[i]+' quiet window'
    const window={quietHoursEnabled:true,quietStart:'08:00',quietEnd:'09:00',timezone:'America/New_York'}
    await change(i,window,{...defaults,...window})
    for(const invalid of [{timezone:'Invalid/Zone'},{quietStart:'+1:00'}]){
      stage=stacks[i]+' invalid settings'
      const rejected=await call(i,'PATCH',path,invalid)
      check(rejected.status===422&&rejected.code===42201,'expected validation failure')
      await verify({...defaults,...window})
    }
    console.log(stacks[i],'single-field and cross-read checks passed')
  }
} catch {
  console.error('FAILED',stage)
  process.exitCode=1
} finally {
  if(attempted) {
    try {
      await change(0,original,original)
      console.log('preference values restored')
    } catch {
      console.error('FAILED restoration, check isolated account')
      process.exitCode=1
    }
  }
}
NODE
echo "A08 prefs exit=$?"
```

偏好接口通过后还要完成上表中的真实事件、未读和设备检查。
