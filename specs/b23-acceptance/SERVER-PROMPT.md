# B2.3 首轮独立服务器执行词

仓库为 `Cthaat/NekoTribe`。只执行 B2.3，使用 Home 随本文件给出的整棒交接完整 SHA。保留现有门禁、路由默认关闭和部署审批。测试及现场采集只在隔离服务器完成。本棒回执交 Home 后等待主人安排。

## 1. 固定检出

从 GitHub 取交接分支 `test-handoff/b23-r1`，检出指定 SHA，验证 `git rev-parse HEAD`。阅读同目录 `candidates.json`、`coverage.json`、`handoff.md` 和五组驱动说明。

```bash
git -C "$REPO" fetch origin refs/heads/test-handoff/b23-r1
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
| 共同 Nuxt #241 | `924f101db1f26b5dbbcabe7ecafe8ee54eb199e8` |
| 83 项 Go / Rust | `5b0204758f112aa419b2f50b3f34e956c19b045f` / `a671f9b019891bf73918e3fc5b993d83fb478907` |
| 92 项 Go / Rust | `5c34122e7af515373131082a1c6f5c7f6d6190f0` / `4919a6c1782edbc48f9b1bce8416caa05a5b7ab5` |

固定树、分支和工件摘要以同目录 `candidates.json` 为准。把 #222、#230 分别检出至 `AUTHORITY`、`MIGRATION`。在 `FORMAL` 的 `nuxt/go/rust/flutter` 子目录放四棵干净正式检出。在 `CANDIDATES` 的 `nuxt/go/rust` 放三棵干净候选。先由 DBA 对账目标库已有历史，选择 `SCOPE=b21-b22`（83）或 `SCOPE=b13-b21-b22`（92）的一套候选。将同值放入私有站点 `catalogScope`。各检出确认 `git rev-parse HEAD HEAD^{tree}` 和 `git status --porcelain`，各部署回执关联 Git 树、物理目录摘要、镜像或二进制摘要、开关和实际进程。

```bash
BATCH="$HANDOFF/specs/b23-acceptance"
python3 "$BATCH/run-b23.py" --plan --authority "$AUTHORITY"
python3 "$BATCH/run-b23.py" --preflight --scope "$SCOPE" \
  --authority "$AUTHORITY" --migration "$MIGRATION" --formal "$FORMAL" \
  --trees "$CANDIDATES" --site "$B23_SITE_FILE"
```

计划应有 8 个新增操作、20 个唯一场景、70 行试次和五个驱动。预检回传三端原生探针和资产摘要。无设施的来源据该组字段逐项登记。

## 2. 注册与完整门禁

在锁定依赖准备后，运行三端的真实注册探针。每个模式产出一份独立单行 JSON。Node 使用 22，Rust 预取对应 Cargo.lock 后离线运行，Go 预取实际候选 go.mod/go.sum 依赖后使用固定工具链。

```bash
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

## 3. 隔离站点、DBA 与业务

- 从固定 Nuxt 源码构建真实 `.output/` 后，在同一源码树运行 `node scripts/package-nuxt.mjs --out "$PACKAGE"`，再执行 `node "$PACKAGE/scripts/package-nuxt.mjs" --verify "$PACKAGE"` 与 `node "$BATCH/tools/verify-b23-nuxt-package.mjs" "$PACKAGE" "$MIGRATION"`。回传 V8 的制品摘要、迁移加载闭包、默认 64 条及 83/92 两目录均保留原 64 条的读回。历史 V7 与离线占位自查证据已在清单登记，真实制品另取证。
- 以真实 Oracle 19c 和 23 Free 各准备一个独立 schema，按各自历史选 #230 scope。先证明兼容关闭制品及所有旧工作进程都认同该 scope，排空不兼容旧进程。由 DBA 对每个库单独绑定私有连接与所选 scope，依次运行 `node scripts/b23-migrate-db.mjs "$DB_SCOPE" --apply`、`--check`、`--apply`。保存首次三步、二次零新增和历史原样的逐 ID/checksum 对照。需要历史辅助目录时先按 #230 的 candidate-inputs 取固定 Git 对象。错 owner、列字节和精度、索引方向、序列上界、部分落账和漂移变体使用另一个隔离试验环境。
- 运行三端候选的 B2.3 相关检查。Nuxt 在所选源码用锁定 Yarn 1 安装，保留现有 `yarn test` 与默认门禁；Go 保留 `go vet ./...`、`go test ./...`；Rust 用固定 Cargo.lock 编译和测试，保留调用及退出码。测试与生产源码导出器分别回执；三端翻译导出器位置和参数在 `candidates.json` 的 `tools.translationExporters`，真实调用后填 `collect.publicVectors`，只返回公开合成向量结果。
- 私有站点见 [通用试次接口](adapter-interface.md) 和五组驱动说明。为三个后端启用独立运行观测、真实认证 HTTP/SSE 与 Go OPTIONS 正反对照；同 run/trial/request_id 分别绑定 Oracle、Redis、模型、控制、审计、部署和索引来源。保留合成模型接收内容、批准代次、拒绝或撤销零出网、断线无正文泄漏、两次快照与零读取副作用、模型配额和共享缓存。现场不得使用未获准模型、生产账号或非隔离库。
- 共用索引由固定 Nuxt 组合构建并单独绑定制品，使用受批准且关联群轴的嵌入与发布 marker。用当前真实用户能力走正常问答和历史。按群预排名、可撤销批准、Oracle 水合、陈旧或错误 chunk、跨群、A→B→A、索引失联的同群回退、旧客户端占位分别取证。若设施不可用，逐键记录 BLOCKED。

```bash
python3 "$BATCH/run-b23.py" --execute --scope "$SCOPE" \
  --authority "$AUTHORITY" --migration "$MIGRATION" --formal "$FORMAL" \
  --trees "$CANDIDATES" --site "$B23_SITE_FILE" --out "$NEW_B23_RECEIPT_FILE"
```

回传交接 SHA、scope、实际候选和制品身份、PASS/FAIL/BLOCKED 数、逐试次 JSONL、每个缺证来源和可重现首错。入口退出 0 表示全部通过，1 表示存在失败，2 表示缺证。保持原始业务数据、访问令牌、连接信息、缓存原文和模型原文在现场，仅返回脱敏回执及其摘要。首轮结束后停止。
