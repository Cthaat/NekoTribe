# NekoTribe R10+ · 独立服务器 Wave 4b 补验

原[契约专项](https://github.com/Cthaat/NekoTribe/blob/69d480a2819af86711200ee24d925b4fdc14d110/SERVER-PROMPT.md)已回传 Stage 1–3、4a。本轮只补两份测试和安装证据，无须重跑 17 格、13 个守卫或 parity 单测。保留所有旧 LAB 和缓存。使用获准的独立 Debian 12 x86_64，Bash、Python 3.11、Git 2.39+、Node 22、Corepack、Yarn 1.22.22。不开 Docker、数据库、模型、业务服务或外发。禁止提交、推送、合并、改源码或锁文件、使用生产配置和输出凭据。仅访问公共源码及受信任的依赖源。

[GitHub 定向环境](https://github.com/Cthaat/NekoTribe/actions/runs/52265492410/job/161629377515)结束时 LAB 为 547M，[全依赖环境](https://github.com/Cthaat/NekoTribe/actions/runs/52265492410/job/161629377078)为 5.3G。均为 Ubuntu 单次 `du -sh` 终值，不能据此推算 Debian 峰值或免除磁盘检查。

## 选择本轮范围

- `focused` 适合仍只有数 GiB 余量的机器。建议准备 2 GiB 余量，安装前脚本检查至少 1 GiB。仅在独立父目录使用固定 Nuxt 的 h3 和 esbuild 声明及原 yarn.lock 副本，禁止依赖安装脚本。两套检出均运行原始测试文件，不改断言。结果单列为“小盘定向”，完整 Nuxt 安装仍为 BLOCKED。若当前持久化盘仅剩 829 MiB，勿用它做工作目录。可用获准的临时独立目录，把脱敏日志和进度另行持久化，注明工作区的实际存储性质。
- `full` 才补原 Stage 4b。在新持久化大盘上用全量 Nuxt package.json 与原锁文件冷装，再测试三个预置端。建议开跑前至少 12 GiB，安装前需保有 10 GiB 余量，另核对配额、可执行挂载和 inode。空间允许时优先此模式。**每轮只选一种模式**。不得在 4 GiB overlay 强跑完整安装。
- 两种模式都测 [#387](https://github.com/Cthaat/NekoTribe/pull/387) + #386、#385、#384。小盘定向另测 #387 + #375、#374、#378。全量业务验收按[独立 A–D 任务书](PHASE1-SERVER.md)另设 LAB，不能将预置端当业务候选。

## 分步执行

仅在下列固定执行器检出中运行。在不含凭据的干净会话中分别设置 `export PERSIST=获准的绝对目录` 和 `export MODE=focused` 或 `export MODE=full`，不要照抄占位符。先回报资源与模式，逐步执行，代码块不要拼接。从外层记录每段耗时、原始退出码和日志（Bash 的 time 写 stderr，不在 tee 文件内），失败即停该路径。检查点输出须先落盘。重试新建 LAB。禁止在旧目录覆盖。

```bash
set -euo pipefail
unset BASH_ENV ENV NODE_PATH NODE_OPTIONS
umask 077
[[ "${PERSIST:?}" = /* && -w "$PERSIST" && -d "$PERSIST" ]]
[[ "${MODE:?}" = focused || "$MODE" = full ]]
df -h "$PERSIST" /tmp
df -i "$PERSIST"
free -h
git --version
python3 --version
node --version
corepack --version
LAB="$(mktemp -d "$PERSIST/neko-wave4-XXXXXXXX")"
export LAB GIT_TERMINAL_PROMPT=0
echo "$LAB"
git init -q "$LAB/runner"
cd "$LAB/runner"
git fetch --no-tags --depth=1 https://github.com/Cthaat/NekoTribe.git fbab7e1f5b95b584b3758fa40ab7e36840534223
git switch --detach FETCH_HEAD
test "$(git rev-parse HEAD)" = fbab7e1f5b95b584b3758fa40ab7e36840534223
test "$(git rev-parse 'HEAD^{tree}')" = 5b95a5f22968a5fabe0d77560bfd6e3347508f18
```

### 1. 核对源码

```bash
time python3 -B wave4.py "$MODE" prep 2>&1 | tee "$LAB/prep.log"
df -h "$LAB"
df -i "$LAB"
free -h
```

核对 [pins.json](pins.json) 的完整 commit/tree。预置为 nuxt-dual + go-dual、rust-dual、flutter-dual。定向第二组为 nuxt-dual + go-next、rust-next、flutter-next。不得使用 nuxt-next 替换 #387。

### 2. 依赖

```bash
time python3 -B wave4.py "$MODE" install 2>&1 | tee "$LAB/install-step.log"
du -sh "$LAB"
df -h "$LAB"
```

### 3. 回归

```bash
time python3 -B wave4.py "$MODE" check 2>&1 | tee "$LAB/check.log"
cat "$LAB/$MODE/logs/progress.jsonl"
du -sh "$LAB"
df -h "$LAB"
git status --short
```

每组先核对 parity 426、预置名单，再执行 `node --test tests/schema-migrations.test.mjs tests/wave4-feedback-and-b31-oracle.test.mjs`。核对两份文件共 31 项，0 失败、0 跳过，包含 Wave 4b 的四端目录校验。预置状态必须 ready=false。两组不可累加为新增测试。按步骤保留 `$LAB/$MODE/logs/` 下的进度与日志。脚本失败先看子进程原始退出码，不能以外层退出码替代子进程结论。若卡在准备或安装，报告首条有效错误及剩余资源，禁止通过换包、改断言或修改脚本绕过。若仅定向模式依赖解析失败，标依赖环境待核，待全依赖对照。

用中文回传模式、LAB 与持久化证据目录、实际 SHA/tree、版本、资源变化、原始退出码、耗时、每组 通过 / 失败 / 跳过、首错、脱敏日志路径及最终四端工作树状态。不得用定向结果签收完整冷装、Nuxt 构建、真实 Oracle、三端黑盒、模型或真机。到此停止。
