# NekoTribe R10+ 双版本契约专项复测

请在独立 Debian 12 x86_64、Bash、Git 2.39+、Python 3.11+、Node 22 环境执行。只做契约过渡验证，不启动 Docker、数据库或任何业务服务，不调用模型、推送或支付。不得变更仓库源文件、提交、推送、合并、切换已有工作树或清理旧 LAB。所有修改反例都由脚本在新 LAB 的一次性副本中完成。不要打印凭据、环境变量全集或敏感内容。

## 1. 准备

四个阶段分别执行，完成后先持久化并回报。使用新持久化目录，明确导出 `PERSIST`。记录 df -h、df -i、free -h、配额、挂载权限、时钟和工具版本。上轮极小磁盘容易耗尽，12 个浅检出和反例副本也占空间。先评估容量，建议为专项预留 3 GiB 以上，按实测监控。余量不足报 BLOCKED，不删旧目录。前三段不安装依赖。网络只需拉取公开仓库。所有步骤都要保留原始退出码，失败时停止依赖项，不覆盖日志。

```bash
set -euo pipefail
unset BASH_ENV ENV
umask 077
: "${PERSIST:?请先显式 export PERSIST 为获准的大盘绝对目录}"
[[ "$PERSIST" = /* && -d "$PERSIST" && -w "$PERSIST" ]]
df -h "$PERSIST" /tmp
df -i "$PERSIST"
free -h
git --version
python3 --version
node --version
LAB="$(mktemp -d "$PERSIST/neko-r10-dual-XXXXXXXX")"
export LAB GIT_TERMINAL_PROMPT=0
printf 'LAB=%s\n' "$LAB"
git init -q "$LAB/runner"
cd "$LAB/runner"
git fetch --no-tags --depth=1 https://github.com/Cthaat/NekoTribe.git dc7473da11108c2e80b2f21a4fd2abf4c875161e
git switch --detach FETCH_HEAD
test "$(git rev-parse HEAD)" = "dc7473da11108c2e80b2f21a4fd2abf4c875161e"
test "$(git rev-parse 'HEAD^{tree}')" = "e72fe69e07702f39982e4cc40f6f93ba8c3a41c3"
python3 matrix.py prep 2>&1 | tee "$LAB/prep.log"
```

核对 12 条 PIN 的 commit 和 tree 与 `pins.json` 完全一致。复用 shell 时保持 LAB 指向新目录，重连时重新导出 LAB 并开启 pipefail。不得改用最新分支头。测试分支 `test-handoff/r10-dual` 后续会追加说明，以上固定提交包含执行脚本及锁定清单。

## 2. 逐组合正向检查

```bash
cd "$LAB/runner"
python3 matrix.py matrix 2>&1 | tee "$LAB/matrix.log"
```

要求 MATRIX 17/17，contracts 与 parity 各 17 个原始退出 0。位序为 Go、Rust、Flutter。before 系列 8 格是旧 Nuxt 与原端或预置端，425 项。switch 系列 8 格是过渡 Nuxt 与预置端或切换后文件副本，426 项。切换后副本以新候选文件加上预置增量生成，只接受无覆盖冲突的路径。final-canonical 在纯新候选上确认不依赖备用目录。逐格确认 prestaged 名单，含过渡端时 ready 必须为 false。文件组合通过不能当作已实际合并或发布。

## 3. 反例

```bash
cd "$LAB/runner"
python3 matrix.py negative 2>&1 | tee "$LAB/negative.log"
```

要求 NEGATIVE 13 expected rejections，13 项子进程各退出 1 并且 matched=true，外层脚本退出 0。检查旧 #377 与旧三端的原始冲突、过渡时拒绝 release 和 sync-shared、逐端缺预置、旧运行时内容变更、预置内容变更或缺失、多余文件、词法损坏、非授权树和新版运行时损坏。脚本报错、缺文件或其他无关错误不能算预期拒绝。检查 `progress.jsonl` 中 47 条命令以及 `logs/` 明细。每阶段保留 12 份源检出干净证据。失败后只读保留现场，另起新 LAB。

## 4. Nuxt 定向回归

第 3 阶段成功后使用其独立副本。先执行无依赖回归，再检查容量。Yarn 冷装建议额外预留 10 GiB 以上，并检查内存和 inode。缺条件时只将依赖安装和相关测试记为 BLOCKED。

```bash
cd "$LAB/control-guards/nuxt"
node --test tests/parity.test.mjs 2>&1 | tee "$LAB/parity-unit.log"
df -h "$LAB"
df -i "$LAB"
free -h
```

确认资源足够后逐条执行。使用 Yarn 1.22.22，禁止使用生产环境配置或修改锁文件。

```bash
mkdir "$LAB/yarn-cache" "$LAB/tmp"
export YARN_CACHE_FOLDER="$LAB/yarn-cache" TMPDIR="$LAB/tmp"
corepack yarn --version
corepack yarn install --frozen-lockfile 2>&1 | tee "$LAB/install.log"
node --test tests/schema-migrations.test.mjs tests/wave4-feedback-and-b31-oracle.test.mjs 2>&1 | tee "$LAB/wave4.log"
git status --short
```

## 回传

用中文返回实际 LAB、主机工具版本、磁盘变化、四段耗时与退出码、12 份固定 SHA/tree、每格名单、47 条进度摘要、回归通过/失败/跳过、首条有效错误和脱敏日志路径。区分环境故障、原有冲突、过渡回归、脚本问题或未归因。不得用本专项替代独立 Nuxt 全量构建、隔离 Oracle 迁移、真实业务联调、双人评审或真机验收。
