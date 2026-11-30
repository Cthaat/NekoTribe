# B2.3 第二轮独立服务器执行词

仓库为 `Cthaat/NekoTribe`。使用 Home 提供的 `test-handoff/b23-r2` 固定提交，只在独立服务器执行 B2.3 第二轮。保留现有门禁、默认关闭和部署审批，结束后将回执交 Home。

## 首轮证据边界

首轮交接 `ea468209eeef297bfb35e0996663a0e17f22e78b` 的仓内任务汇总为 19 通过、3 失败、5 阻塞。业务入口因正式 scope 和站点缺失在启动前退出 2，无 run ID 和 JSONL，计划内 70 条均未运行。真实 Nuxt V8 制品清单 SHA-256 为 `91a09a7f72f1f44c8e6d69ed679e14f1d916a1829adaa252ba91f781f45cb0fd`。两个 scope 的 Nuxt/Go 注册 off 0 / on 8、四树 225/225/233 和已记录的公开导出有独立回执。Rust/Cargo 缺失导致对应任务未完成，不能从其他栈推定 Rust 通过。

Nuxt 原报告 2796 项，2768 通过、14 失败、14 跳过。Home 未取得首轮同次 TAP/stderr。下表只记录原作者已报告的线索，14 项原始失败总数照录，未具名子测保留待归因。首轮完整日志如能取得可供追溯。本轮冻结使用独立审查及候选核验结果，按第 2 节重新完整采集第二轮失败。

| 源定义 | R1 首错线索 |
| --- | --- |
| `ai-knowledge-client.test.mjs`、`ai-writing-api.test.mjs` | 旧客户端断言中 options 多出 own property `headers: undefined` |
| `ai-public-terms-catalog.test.mjs`、`package-native.test.mjs` | 同级 Rust 文件 ENOENT，分别核公共条款副本和打包读取的支持文件 |
| `auth-token-vectors.test.mjs`、`schema-readiness.test.mjs`、`b0-1-admission.test.mjs` | 原作者已重现三组模块加载首错，分别为 `translation-draft`、`auth-entry-errors`、`oci-common` |
| `group-content-scope.test.mjs` | 原作者定位群 PATCH 的旧 VM 依赖映射缺实际共享锁 SQL |

Go 两组合收藏夹均返回 40001，原作者定位到 #191 共同的收藏夹分派变化。修订 `3aa8489ebdbd54428997afca2c613fa3d8698d4c` 及两组合已获独立静态回审。分别列原失败、旧基线和修复候选的实际运行回执。

## 1. 固定检出

从 GitHub 取 Home 提供的冻结分支，以指定 SHA 检出，阅读同目录 `candidates.json`、`coverage.json`、`handoff.md` 和五组驱动说明。

```bash
git -C "$REPO" fetch origin refs/heads/test-handoff/b23-r2
test "$(git -C "$REPO" rev-parse FETCH_HEAD)" = "$B23_HANDOFF_SHA"
git -C "$REPO" worktree add --detach "$HANDOFF" "$B23_HANDOFF_SHA"
test "$(git -C "$HANDOFF" rev-parse HEAD)" = "$B23_HANDOFF_SHA"
```

| 输入 | 固定 head |
| --- | --- |
| #222 契约 | `ba6a9d744185644160f4591028cd5d1cf609d497` |
| #230 迁移 | `992eeb84794f0c9667ceb7d5fe6c1c7b33d25725` |
| 正式 Nuxt / Go | `a14069d827c8b11bbc89db141f8d05907667b2ee` / `b76b612ba839f761ca3b4b945ffce1925fb82ed5` |
| 正式 Rust / Flutter | `e7d37fc850615f9edf01f59f667e4f88318d3f6d` / `91648270955e94d9072c9240dfbe8f71693573ca` |
| Nuxt #241 修复线 | 已独立回审的清单后继 `2f1b63c7b822fb3a120197bf69d78cd70416aff9`，源码修复 `48cf0f2a3a254baf925e1f7c5285dc52288d8faa` |
| 83 项 Go / Rust | `68a4c94e88c8cd090fbc44766f22289a10034947` / `a671f9b019891bf73918e3fc5b993d83fb478907` |
| 92 项 Go / Rust | `48470151c13c22c17c28101321122071c0f774eb` / `4919a6c1782edbc48f9b1bce8416caa05a5b7ab5` |

Nuxt 独立回审核对了两段父链、旧客户端请求选项和群能力头、503/50301 错误封套、实际群锁 SQL 夹具与五个清单摘要。仓内和现场运行结果以服务器本轮回执为准。

固定树、分支和工件摘要以冻结的 `candidates.json` 为准。将 #222、#230 分别检出至 `AUTHORITY`、`MIGRATION`。分别为正式基线、83 项候选及 92 项候选建独立目录，每个目录下都有直接同级的 `nuxt/`、`go/`、`rust/`、`flutter/`，候选 Flutter 使用冻结正式头。所有真实测试以该布局运行，`CANDIDATES` 指向本次正式 scope 的目录。将 `EVIDENCE` 指向所有检出之外的私有日志目录，按 scope 分隔，避免同名输出覆盖。另建门禁专用副本用于 assembler 和 sync，避免候选测试读取被覆盖的门禁文件。

```bash
BATCH="$HANDOFF/specs/b23-acceptance"
python3 "$BATCH/run-b23.py" --plan --authority "$AUTHORITY"
```

计划为 8 个新增操作、20 个唯一场景、70 行及五个驱动。正式业务 scope、站点及实际部署按第 4 节确认。

## 2. 实际仓内测试与失败归因

对正式基线及本轮要求的候选 scope 分别令 `YARN_ROOT` 指对应的四棵真实同级树，令 `PROFILE` 为 `formal`、`b21-b22` 或 `b13-b21-b22`。每个 profile 用独立任务 shell，setup 失败仅停止该任务，其他任务照常取证。逐文件校验直接兄弟源文件、公共条款副本及打包读取的 `go/env.example`、`rust/env.example`。按原任务设置 Compose 开关。仅在已启用 Compose 的批次令 `NEKO_TEST_COMPOSE=true`，并给校验器附 `--compose`，核对各原生树的两个 Compose 文件及模板。

```bash
COMPOSE_ARGS=()
if [ "${NEKO_TEST_COMPOSE:-}" = true ]; then COMPOSE_ARGS+=(--compose); fi
INPUT_RC=0
python3 "$BATCH/tools/check-yarn-workspace.py" "$YARN_ROOT" "$PROFILE" "${COMPOSE_ARGS[@]}" \
  > "$EVIDENCE/$PROFILE-yarn-inputs.json" 2> "$EVIDENCE/$PROFILE-yarn-inputs.stderr" || INPUT_RC=$?
printf '%s\n' "$INPUT_RC" > "$EVIDENCE/$PROFILE-yarn-inputs.rc"
if [ "$INPUT_RC" -ne 0 ]; then exit "$INPUT_RC"; fi
SETUP_RC=0
(
  cd "$YARN_ROOT/nuxt" || exit $?
  printf 'cwd=%s\n' "$(pwd -P)"
  node --version && corepack enable && yarn --version && test "$(yarn --version)" = 1.22.22 &&
    sha256sum yarn.lock && yarn install --frozen-lockfile
) > "$EVIDENCE/$PROFILE-yarn-setup.log" 2>&1 || SETUP_RC=$?
printf '%s\n' "$SETUP_RC" > "$EVIDENCE/$PROFILE-yarn-setup.rc"
if [ "$SETUP_RC" -ne 0 ]; then exit "$SETUP_RC"; fi
YARN_RC=0
(cd "$YARN_ROOT/nuxt" && NO_COLOR=1 FORCE_COLOR=0 yarn test) \
  > "$EVIDENCE/$PROFILE-yarn-test.tap" 2> "$EVIDENCE/$PROFILE-yarn-test.stderr" || YARN_RC=$?
printf '%s\n' "$YARN_RC" > "$EVIDENCE/$PROFILE-yarn-test.rc"
awk '/^[[:space:]]*not ok / {print NR "\t" $0}' "$EVIDENCE/$PROFILE-yarn-test.tap" \
  > "$EVIDENCE/$PROFILE-yarn-fail-lines.txt"
exit "$YARN_RC"
```

Nuxt 使用仓内 `>=22.12.0 <23` 的 Node 22，Yarn 固定 1.22.22。记录实际 Node、Yarn、OS、测试命令、各工作树 head/tree、lockfile 摘要、实际 cwd、通过/失败/跳过/总数、Compose 和 Redis 的开关与跳过原因。保留完整 TAP 和 stderr，每个 profile 的每个失败子测写入一条脱敏 JSONL，并关联原 TAP。文件加载失败只有父条目时保留父条目和首个加载错误。父级汇总与实际失败叶子关联，分别保留，避免重复归因。没有具体子测时标明原始日志的缺口。

```text
profile, head, tapLine, kind=subtest|file-load|summary, fullName, parent,
file:line:column, phase=load|assert|facility|cleanup,
firstErrorType, firstCode, firstMessage, firstThreeRepoRelativeFrames,
classification, comparisonReceipt
```

用同批次实际配置和依赖对正式基线及新候选作同名或同语义对照。需要单独定位时，在该布局 `nuxt/` 内调用 `node --experimental-transform-types --test --test-name-pattern "$EXACT_NAME_REGEX" "$TEST_FILE"`，先保留名字正则和原全量失败行。按以下证据分类。

| 类别 | 回执判定 |
| --- | --- |
| 环境 | 附实际缺失文件、CLI、服务或版本证据，指出错误发生的阶段。缺兄弟树和工具链的结果留在本类。 |
| 旧基线失败 | 同输入语义、同运行条件的正式树有同样的首错，附两份子测记录、命令和日志摘要。 |
| 候选回归 | 有效的同条件旧基线通过而候选失败，或有独立验证的候选变更证据。回传最小差异，失败未回归通过前保留。 |
| 待归因 | 原始首错、条件或可比较基线缺失。保持逐条待归因。 |
| 入口前阻塞 | 业务入口未分配 run 或未写 JSONL。回传阶段、退出码和 stderr，标明计划行数及实际未运行数。 |
| 业务试次结果 | 仅来自有效 run 的实际 JSONL。各条取真实测量判 PASS/FAIL/BLOCKED，独立于仓内报告。 |

Go 按实际 `go.mod` 的 1.26.9 锁定工具链，每份选定的 `go/` 里分别运行 `GOTOOLCHAIN=local go vet ./...` 和 `GOTOOLCHAIN=local go test -json ./...`，回传实际 Go 版本、锁定依赖和命令。保留两份首轮 40001 的 package/子测名、文件和封套差异，两组合各执行修复后的实际用例。各任务收集失败后继续收取同批其他任务的证据，完整报告所有失败及退出码。

Rust 候选工作流固定 `1.95.0`。三份 profile 各按实际 `Cargo.lock` 和目标 host 预取并记录摘要，与执行使用同一 `CARGO_HOME`。准备阶段允许访问既有批准的依赖源，预取完成后锁定离线。

```bash
rustup toolchain install 1.95.0 --profile minimal
export RUSTUP_TOOLCHAIN=1.95.0
rustc -vV
cargo --version
(cd "$YARN_ROOT/rust" && sha256sum Cargo.lock && cargo fetch --locked)
(cd "$YARN_ROOT/rust" && cargo check --locked --offline)
(cd "$YARN_ROOT/rust" && cargo test --locked --offline --lib --test contract_test \
  --test ai_knowledge_route_test --test ai_conversation_route_test)
```

工具链和预取分别记录退出码。相同锁文件也须验证缓存可访问，Rust 原生探针与公开导出亦用同一 `RUSTUP_TOOLCHAIN` 和缓存。缺 CLI、目标依赖、编译器或缓存时记录对应的环境阻塞与首错。

## 3. 注册与完整门禁

在锁定依赖准备后，运行三端的真实注册探针。每个模式产出一份独立单行 JSON。Node 使用 22，Rust 预取对应 Cargo.lock 后离线运行，Go 预取实际候选 go.mod/go.sum 依赖后使用固定工具链。

```bash
export RUSTUP_TOOLCHAIN=1.95.0
for MODE in off on; do
  node "$BATCH/drivers/rollout/discover-nuxt.mjs" "$CANDIDATES/nuxt" \
    "$AUTHORITY/specifications/drafts/b23/openapi.json" "$MODE" > "$EVIDENCE/nuxt-$MODE.json"
  node "$BATCH/tools/go-routes/go-routes.mjs" "$CANDIDATES/go" "$AUTHORITY" \
    "$(git -C "$CANDIDATES/go" rev-parse HEAD)" \
    "$(git -C "$CANDIDATES/go" rev-parse 'HEAD^{tree}')" "$MODE" > "$EVIDENCE/go-$MODE.json"
  python3 "$BATCH/tools/b23-rust-route-artifact.py" "$CANDIDATES/rust" \
    "$(git -C "$CANDIDATES/rust" rev-parse HEAD)" \
    "$(git -C "$CANDIDATES/rust" rev-parse 'HEAD^{tree}')" "$MODE" > "$EVIDENCE/rust-$MODE.json"
done
```

三栈各应为 off 零项、on 八项，并逐条核真实 handler blob。始终存在的问答和历史走既有真实路由，不新增操作。对照正式及候选关闭制品，现场仍独立核正常旧业务、原客户端、部署开关和镜像或二进制摘要。

创建两套独立、干净的候选四树副本 `GATE_OFF`、`GATE_ON`。各放当前 scope 的三个候选与正式 Flutter，保持生产检出和正式四树原样。启用合成以真实 Nuxt on 回执为输入，默认候选只同步 2FA 来源副本。门禁工作区执行如下。

```bash
touch "$GATE_OFF/.b23-disposable-gate" "$GATE_ON/.b23-disposable-gate"
node "$BATCH/tools/compose-enabled-gate.mjs" "$GATE_OFF" "$AUTHORITY" - "$SCOPE"
node "$BATCH/tools/compose-enabled-gate.mjs" "$GATE_ON" "$AUTHORITY" "$EVIDENCE/nuxt-on.json" "$SCOPE"
(cd "$GATE_ON/nuxt" && node scripts/contracts.mjs sync --workspace-root "$GATE_ON")

for PAIR in "formal:$FORMAL" "off:$GATE_OFF" "on:$GATE_ON"; do
  NAME=${PAIR%%:*}
  ROOT=${PAIR#*:}
  RC=0
  (cd "$ROOT/nuxt" && node scripts/contracts.mjs check --workspace-root "$ROOT") \
    > "$EVIDENCE/$NAME-contracts.json" 2> "$EVIDENCE/$NAME-contracts.stderr" || RC=$?
  printf '%s\n' "$RC" > "$EVIDENCE/$NAME-contracts.rc"
  RC=0
  (cd "$ROOT/nuxt" && node scripts/parity.mjs check --workspace-root "$ROOT") \
    > "$EVIDENCE/$NAME-parity.json" 2> "$EVIDENCE/$NAME-parity.stderr" || RC=$?
  printf '%s\n' "$RC" > "$EVIDENCE/$NAME-parity.rc"
done
```

三模式期望 225、225、233，`schemaGaps=0`，两个严格检查均退出 0。分别回传四棵原始树、装配的 OpenAPI SHA、原始检查输出摘要、退出码和失败首项。已有离线 233 是已审源码路由重放，本次用最终制品对应的新探针作为输入。[rollout 记录格式](drivers/rollout/ROLLOUT.md)

## 4. 隔离站点、DBA 与业务

- 从固定 Nuxt 源码构建真实 `.output/` 后，在同一源码树运行 `node scripts/package-nuxt.mjs --out "$PACKAGE"`，再执行 `node "$PACKAGE/scripts/package-nuxt.mjs" --verify "$PACKAGE"` 与 `node "$BATCH/tools/verify-b23-nuxt-package.mjs" "$PACKAGE" "$MIGRATION"`。回传 V8 的制品摘要、迁移加载闭包、默认 64 条及 83/92 两目录均保留原 64 条的读回。历史 V7 与离线占位自查证据已在清单登记，真实制品另取证。
- 以真实 Oracle 19c 和 23 Free 各准备一个独立 schema。DBA 先对账每库的现有历史 step ID 及 checksum，B2.1+B2.2 选 `b21-b22`（历史 80、含本轮 83），同时包含 B1.3 选 `b13-b21-b22`（历史 89、含本轮 92）。按 #230 逐项匹配，差异或未知 ID 留为缺项，先求证。选出正式业务目标库的 `SCOPE`，其 scope 同时决定候选三树、三端实际部署和私有站点 `catalogScope`。证明兼容关闭制品及旧工作进程都认同各库选定的目录，排空不兼容旧进程。在固定 `MIGRATION` 树中，由 DBA 对每库绑定私有连接依次运行 `node scripts/b23-migrate-db.mjs "$DB_SCOPE" --apply`、`--check`、`--apply`，保存首次三步、二次零新增和历史逐 ID/checksum。其它破坏性变体各使用隔离试验环境。
- 仓内测试与生产源码公开导出各留自己的命令、输入和退出码。三端导出器见 `candidates.json` 的 `tools.translationExporters`，按实际候选填 `collect.publicVectors`，只回传公开合成向量。
- 私有站点见 [通用试次接口](adapter-interface.md) 和五组驱动说明。为三个后端启用独立运行观测、真实认证 HTTP/SSE 与 Go OPTIONS 正反对照；同 run/trial/request_id 分别绑定 Oracle、Redis、模型、控制、审计、部署和索引来源。保留合成模型接收内容、批准代次、拒绝或撤销零出网、断线无正文泄漏、两次快照与零读取副作用、模型配额和共享缓存。现场不得使用未获准模型、生产账号或非隔离库。
- 共用索引由固定 Nuxt 组合构建并单独绑定制品，使用受批准且关联群轴的嵌入与发布 marker。用当前真实用户能力走正常问答和历史。按群预排名、可撤销批准、Oracle 水合、陈旧或错误 chunk、跨群、A→B→A、索引失联的同群回退、旧客户端占位分别取证。若设施不可用，逐键记录 BLOCKED。

启动业务入口前，以同一 `SCOPE` 和真实 `B23_SITE_FILE` 重跑 `--preflight`。核对正式/候选/迁移 pin、驱动及探针状态，检查站点 `isolated=true`、`binding`、`catalogScope`、`jointBinding`、三端实际 `deployments` 的 head/tree、制品摘要及回执，独立登记 off 部署和目标库身份，再确认实际 origin 可达且路由模式正确。缺正式选择、隔离站点或三端部署绑定时，停在入口前并记录原因。已授权的部分试次可随实际缺失观察来源逐条保留 BLOCKED，预检汇总要列出这些来源。

```bash
test -n "${SCOPE:-}" && test -s "${B23_SITE_FILE:-}" || exit 2
python3 "$BATCH/run-b23.py" --preflight --scope "$SCOPE" \
  --authority "$AUTHORITY" --migration "$MIGRATION" --formal "$FORMAL" \
  --trees "$CANDIDATES" --site "$B23_SITE_FILE" \
  > "$EVIDENCE/b23-business-preflight.json" 2> "$EVIDENCE/b23-business-preflight.stderr"
```

用实际部署/DBA 回执确认预检结果后，由现场继续以下独立命令。预检报表生成成功只证明可读的输入得到检查。

```bash
python3 "$BATCH/run-b23.py" --execute --scope "$SCOPE" \
  --authority "$AUTHORITY" --migration "$MIGRATION" --formal "$FORMAL" \
  --trees "$CANDIDATES" --site "$B23_SITE_FILE" --out "$NEW_B23_RECEIPT_FILE"
```

回传交接 SHA、scope、实际候选和制品身份、逐任务及逐试次结果和首错。业务入口在参数或预检阶段退出 2 且没有 run/JSONL 时，只报告入口阻塞和 70 条未运行。有效 run 退出 0 表示通过，1 表示有试次失败，2 表示有试次缺证。若只有部分 JSONL，报告实际行数和未运行行数。

已有通过项只有在实际输入身份相同并可核验时可以引用。对照工作树、命令、工具链/依赖锁、开关与适用的部署或制品 SHA，附原始回执及摘要。候选头、制品、目标 scope、配置或实际依赖改变时重新取对应证据。首轮失败、阻塞和未运行的结果保留原样，成功引用不补生成业务试次。原始业务数据、访问令牌、连接值、缓存原文、模型原文和绝对私有目录留现场。整个第二轮结束后停止。
