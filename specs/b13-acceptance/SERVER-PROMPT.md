# B1.3 R3 独立服务器整棒执行词

请使用这份固定交接，在隔离环境执行 B1.3 唯一整棒批次。当前记录为静态集成，实际运行数为 0。所有回执留在同一批次；缺工具、部署、控制能力或独立见证按对应行记 BLOCKED，其他独立项继续。

## 检出和准备

Linux shell、Python 3.10+、Git、Node/Yarn、Go、Rust/Cargo，以及现场所需的 Playwright Chromium 与 python-oracledb。Nuxt 与权威树预装锁定依赖，保留各候选 Git 工作树干净。站点凭据与所有私有回执保留在隔离服务器。原始部署至少保留每栈固定 head、制品摘要和 deploymentReceipt，产品行应关联实际部署。关闭启用开关时正式默认契约仍为 225；受控候选按 233，仓内权威检查与部署实测分别记账。

由 Home 在同一条消息提供完整交接提交，填入 HANDOFF_SHA。可选的 B13_SITE_FILE 指向现场私有 JSON 的绝对路径，缺少站点时仍执行独立仓内检查。

```bash
set -eu
umask 077
: "${HANDOFF_SHA:?填写 Home 提供的完整交接提交}"
ROOT=$(mktemp -d)
git clone --no-checkout --single-branch --branch test-handoff/b11-candidates https://github.com/Cthaat/NekoTribe.git "$ROOT/repo"
git -C "$ROOT/repo" worktree add --detach "$ROOT/handoff" "$HANDOFF_SHA"
test "$(git -C "$ROOT/handoff" rev-parse HEAD)" = "$HANDOFF_SHA"
mkdir "$ROOT/trees"
pin() {
  git -C "$ROOT/repo" fetch --no-tags origin "refs/pull/$1/head" || return
  git -C "$ROOT/repo" worktree add --detach "$2" "$3" || return
  test "$(git -C "$2" rev-parse HEAD)" = "$3"
}
pin 169 "$ROOT/authority" 4968b38d58bf231b8fe93e31eb4c2f7385b97d87
pin 182 "$ROOT/trees/nuxt" d818b3873c2a7db9082c043d80525e80f4bc55a5 || printf 'checkout blocked: %s\n' 182
pin 181 "$ROOT/trees/go" 3943a7afd988137b05864e67eaf2a461b7bd133f || printf 'checkout blocked: %s\n' 181
pin 183 "$ROOT/trees/rust" 1f02e43631d4c225e30cd8afd60ced97c8e0aca9 || printf 'checkout blocked: %s\n' 183
D="$ROOT/handoff/specs/b13-acceptance"
# 依各自锁文件准备依赖后，在原 shell 中继续。
python3 "$D/run-b13.py" --plan > "$ROOT/plan.json"
set -- --authority "$ROOT/authority" --trees "$ROOT/trees" --out "$ROOT/b13-result"
# In this same batch, derive public exports from the pinned candidates.
python3 "$D/export_go_multipart.py" --go-tree "$ROOT/trees/go" --authority "$ROOT/authority" --out "$ROOT/go-public.json" \
  > "$ROOT/go-public.log" 2>&1 || printf 'Go public vector exporter failed; inspect private log\n'
python3 "$D/rust_b13_public_exports.py" --candidate "$ROOT/trees/rust" > "$ROOT/rust-public.json" 2> "$ROOT/rust-public.log" \
  || printf 'Rust public vector exporter failed; inspect private log\n'
python3 - "$ROOT" "${B13_SITE_FILE:-}" <<'PY_B13_SITE'
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
site = json.loads(Path(sys.argv[2]).read_bytes()) if sys.argv[2] else {}
offline = site.setdefault("multipartProtocol", {}).setdefault("offline", {})
for stack, name in (("go", "go-public.json"), ("rust", "rust-public.json")):
    try:
        result = json.loads((root / name).read_bytes())
        if stack == "rust":
            result = result["multipartProtocol"]["offline"]["rust"]
        if set(result) != {"sigv4", "cross-stack-object-keys"}:
            raise ValueError("incomplete public output")
        offline[stack] = result
    except (OSError, ValueError, KeyError, TypeError):
        print(f"{stack} public export unavailable; comparison reports the missing evidence")
(root / "site.batch.private.json").write_text(json.dumps(site), encoding="utf-8")
PY_B13_SITE
set -- "$@" --private-site "$ROOT/site.batch.private.json"
python3 "$D/run-b13.py" --execute "$@" && rc=0 || rc=$?
printf 'handoff=%s rc=%s receipts=%s\n' "$HANDOFF_SHA" "$rc" "$ROOT/b13-result"
exit "$rc"
```

若某个工作树或工具缺失，将其缺项及原因记录给 Home。可保留相应树目录为空，入口将该栈的仓内命令记录为 BLOCKED。权威树用于解析全批场景及检查原始字节，必须符合固定输入。

## 现场能力与配置

- 将受控部署与测试工作树分开。Nuxt 一次性部署树从 #182 组装，只有启用树取 #169 R3 的 server/database/schema-definition.mjs、schema.mjs，Git blob 分别为 2d40dd13956f3aa8cc4dbbc98fd08e3417fb5fde、cfb5934abe15dfa8306cb96d3d213bcca4371ece。用 NEKO_NUXT_MEDIA_DRAFT=1 构建。Go 启用 NEKOTRIBE_MEDIA_CONTRACT=233 并用 NEKOTRIBE_MEDIA_CATALOG。Rust 启用 NEKOTRIBE_B13_MEDIA_MULTIPART=1 并用 NEKOTRIBE_B13_SCHEMA_CATALOG。后两者使用 #169 的原始目录，SHA-256 1b90dbb99f7e57b4a9c0baad20841750ad73927ea212ea2a1a54c8840868005a。
- 基础 site 字段为 isolated:true、正整数 trialOwner、servers.<stack>.{head,api,ownerToken,deploymentReceipt}。准备隔离 Oracle readOnlyOracle、同一个隔离 S3/STORAGE_S3_STORE_ID、openSessionCleanupReceipt、HTTPS corsPage、s3Origin 与 publicReadOrigins，浏览器必须可读分片 ETag。独立 local 对照使用 normalMedia.<stack>，真实部署应明确卷和 store ID。普通上传补证使用 normalMedia.<stack>.witness 的可信只读 executable 与 storeId，另备旧媒体样本和旧客户端。[普通媒体](normal-media-integration.md) · [可信只读观察](normal-media-witness-integration.md)
- 部署方提供共同历史归属、全写入者的持久对象预留、卷或桶绑定、S3 版本与旧代际读屏障。Nuxt 对接 NEKO_MEDIA_DELETE_GUARD_SOCKET，Go 对接 LocalStorageConfig.DeleteAdapter，Rust 对接 NEKOTRIBE_B13_DELETE_AUTHORITY。site.outboxMedia 使用现有文档的管理握手及独立审计。Oracle 管理员在可重置的独立 schema 提供读权限、两种提交结果、时钟/故障介入、零请求 DDL、R3 账本和两次显式迁移，其中第二次零新增。[Outbox 配置与十行见证](OUTBOX-INTEGRATION.md)
- 联合恢复与引用使用 recoveryReferenceWitness 已批准试验的受保护可执行文件、摘要、现场绑定与 HTTP/控制/Oracle/存储四方见证。认证、权限、限流和就绪性使用 accessMedia.fixtureCommand、auditDir 和该场景的独立观察。协作任一端缺证只阻塞对应行。[恢复与引用配置](b13-recovery-references-handoff.md) · [权限与就绪配置](access-media-integration.md)
- multipartProtocol 的三个完整场景需要健康或明确不可用的隔离站点。verify-bytes、provider-parts、store-binding 使用 multipartProtocol.faultWitness.<stack> 交付合计九种关联观测，分别验证组装长度、两种分片库存异常、六种绑定。缺完整 producer 或观察时逐行 BLOCKED。sigv4 与 cross-stack-object-keys 使用固定候选实际公开导出。上方命令生成 Go/Rust 导出，Nuxt 须按协议提供同形证据。缺导出时仅阻塞对应栈和场景。[协议配置与边界](multipart-protocol-coverage.md)

## 回传

请回传一个汇总以及同一 run 的两个结构化回执。给四个候选业务 SHA/tree、隔离制品摘要和各项工具、Oracle、S3、浏览器版本。产品行按 receipts.jsonl 原样给 run、trial、case、target、heads、authority、status、reason、observed 及脱敏外部证据 ID。仓内 12 项按 repository.jsonl 给 stack、head、group、command、status、rc、evidence、logSha256，以及实际通过/失败/跳过数。缺证注明具体来源及责任方，已观察断言不符给首错。完整固定矩阵为 30 个场景、84 个产品行，另有 12 条仓内命令。九组互通逐对报媒体 ID、重放 ID、ready 行数、字节摘要/MIME 与浏览器 ETag 是否可读。迁移单列原 71 个 checksum、六步计划、运行时零 DDL和第二次显式应用新增数。汇总分别统计产品和仓内的 PASS / FAIL / BLOCKED。总退出值 1 表示至少一项失败，2 表示有阻塞且无失败，0 表示全部通过。部署结果不明则在原 trial 对账后再清理，保留故障回执。原始凭据和日志留在服务器。
