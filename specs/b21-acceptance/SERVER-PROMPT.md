# B2.1 整棒独立服务器执行词

使用 Home 提供的唯一固定交接提交，在隔离服务器运行本段。固定版本清单为 frozen。不要修改正式分支、生产发布配置或生产数据库。

使用 Git、Python 3.10+、Node 22（至少 22.12）、Yarn 1.22.22、Go 1.26.9 和候选对应的 Rust/Cargo。需要三端启用制品、Oracle DBA 隔离环境以及与轮次绑定的独立观测程序。现场配置和凭据始终保存在测试服务器。缺现场时仍运行能独立完成的仓内组。

```bash
set -eu
umask 077
: "${HANDOFF_SHA:?填入 Home 提供的固定交接提交}"
ROOT=$(mktemp -d)
git clone --no-checkout --single-branch --branch test-handoff/b11-candidates https://github.com/Cthaat/NekoTribe.git "$ROOT/repo"
git -C "$ROOT/repo" worktree add --detach "$ROOT/handoff" "$HANDOFF_SHA"
test "$(git -C "$ROOT/handoff" rev-parse HEAD)" = "$HANDOFF_SHA"
D="$ROOT/handoff/specs/b21-acceptance"
mkdir "$ROOT/trees" "$ROOT/formal" "$ROOT/prep"
python3 - "$D/candidates.json" "$ROOT" <<'PY_B21_CHECKOUT'
import json
from pathlib import Path
import subprocess
import sys

pins = json.loads(Path(sys.argv[1]).read_bytes())
root = Path(sys.argv[2])
if pins["status"] != "frozen":
    raise SystemExit("B2.1 handoff has not been frozen")

def attach(source, expected, target, tree=None):
    command = ["git", "-C", str(root / "repo")]
    subprocess.run([*command, "fetch", "--no-tags", "origin", source], check=True)
    subprocess.run([*command, "worktree", "add", "--detach", str(target), expected], check=True)
    git = ["git", "-C", str(target)]
    if subprocess.check_output([*git, "rev-parse", "HEAD"], text=True).strip() != expected:
        raise ValueError("head differs")
    if tree and subprocess.check_output([*git, "rev-parse", "HEAD^{tree}"], text=True).strip() != tree:
        raise ValueError("tree differs")

authority = pins["authority"]
attach(f"refs/pull/{authority['pr']}/head", authority["head"], root / "authority", authority["tree"])
for group in ("candidates", "formal"):
    for stack, pin in pins[group].items():
        try:
            source = f"refs/pull/{pin['pr']}/head" if group == "candidates" else f"refs/heads/{pin['branch']}"
            folder = "trees" if group == "candidates" else "formal"
            attach(source, pin["head"], root / folder / stack, pin.get("tree"))
        except (OSError, subprocess.SubprocessError, ValueError):
            print(f"checkout BLOCKED: {group}.{stack}")
PY_B21_CHECKOUT
python3 "$D/run-b21.py" --plan > "$ROOT/plan.json"

prepare() {
  stack=$1
  shift
  if (cd "$ROOT/trees/$stack" && "$@") >"$ROOT/prep/$stack.log" 2>&1; then rc=0; else rc=$?; fi
  printf '%s\n' "$rc" > "$ROOT/prep/prepare-$stack.rc"
}
prepare nuxt yarn install --frozen-lockfile
prepare go go mod download
prepare rust cargo fetch --locked

set -- --authority "$ROOT/authority" --trees "$ROOT/trees" --formal "$ROOT/formal" \
  --prep "$ROOT/prep" --out "$ROOT/results"
if test -n "${B21_SITE_FILE:-}"; then set -- "$@" --site "$B21_SITE_FILE"; fi
if test -n "\${B21_SITE_FILE:-}"; then
  python3 "$D/run-b21.py" --preflight --site "$B21_SITE_FILE" > "$ROOT/preflight.json"
else
  python3 "$D/run-b21.py" --preflight > "$ROOT/preflight.json"
fi
python3 "$D/run-b21.py" --execute "$@" && rc=0 || rc=$?
printf 'handoff=%s rc=%s artifacts=%s\n' "$HANDOFF_SHA" "$rc" "$ROOT/results"
exit "$rc"
```

## 运行和回传

- 固定范围为 11 个收藏场景 × 三端、10 个历史场景 × 三端、两个跨栈场景各九对，共 81 个产品观察。仓内 12 组独立记账。逐项预期值、观测源及步骤见 [覆盖表](coverage.json)，部署和观测协议见 [部署与 Oracle 预检](handoff.md)。
- 回传手册、权威、三端 head/tree、正式四树 head、制品及 Oracle 版本。先附 `preflight.json` 的逐行能力，再从仓内 `repository.jsonl` 给组别、退出码、日志摘要与首错。将默认正式 225 的门禁、契约候选 232 的严格路由门禁和真实启用部署分别汇报。候选默认仍只提供正式路由。仓内已有夹具的通过数不能代替真实 Oracle 结果。
- 产品 `receipts.jsonl` 分组汇总 PASS/FAIL/BLOCKED，返回实际 run/trial、来源/目标、失败字段或缺证源和不透明回执引用。本人撤权和仅无关名单轮换分别报池等待、授权 SQL 后到输出前、下一页，记录实际 HTTP 及身份状态。对有争议的同页语义单列栈差异，不用下一页结果替代。真实 Oracle 报请求窗口、SCN/事务关联、零业务 DML（认证触达单独记账）、同事务与回滚、首条 ACL 取样及两个 SESSIONTIMEZONE。长文仅回传字节/码点长度和 SHA-256，擦除回传批准回执 ID、入口退出码和提交状态。
- 管理员单列 T28 五步、历史三步、提交前后账本 ID/checksum、第二次显式运行零新增和请求零 DDL。现场不完整按项 BLOCKED。有现场断言失败继续独立组。批量退出码 1 表示至少一项 FAIL，2 表示仅有至少一项 BLOCKED，0 表示全部通过。原始凭据、站点 URL、正文和完整 Oracle 日志留在现场。
