# Nuxt #144 旁路预置 · 独立服务器验收

请在隔离 Linux 服务器执行下列命令，保留首错及脱敏回执。需要 Git、Node 22、Python 3.12+、Bash 4+、可执行的临时目录；安全复核另需 Gitleaks 8.30.1。R4 对其原矩阵 19/19 的回执继续用于校验器。此轮验真实预置树，正式进度 0/4。

| 输入 | 冻结对象 |
|---|---|
| master / #144 head | `a14069d827c8b11bbc89db141f8d05907667b2ee` / `d08f1b52134c3a3ac952f01196e3cc1c981a5830` |
| GitHub 合成提交 / 实际树 | `3558207c8aef61019c27f69e08cc8aeb9797db29` / `27da4e2538cee719aed4cc1815abd15e989fd0c9` |
| 权威 Nuxt / Go / Rust / Flutter 230 | `9adf2cba12f92847eabfd83844dcda587a0e210a` / `d8935793be6f9612a7ec313287b12957e9b1de33` / `a2012032388367b1cb520482e21022bc414051f3` / `4b3755452ddaa25ede91ceaa80676616cf322e0b` |
| 旧版正式 peer | Go `b76b612ba839f761ca3b4b945ffce1925fb82ed5`、Rust `e7d37fc850615f9edf01f59f667e4f88318d3f6d`、Flutter `91648270955e94d9072c9240dfbe8f71693573ca` |
| R4 / 扫描清单 blob | `9c329e7901d3930990ad5613d9893260e8e01e87` / `a0ce85a7ebdd69ccfc0013bd810c5e55b0bb74d7` |

## 契约与安全复核

从本次交接提交检出本文件及同目录两个脚本。在仓库根目录执行：

```bash
set -euo pipefail
umask 077
bash specs/b11-prestage-144-verify.sh
```

脚本首先核验 stage 父提交和树，随后用 R4 验证默认 225 与显式 230 的四端清单、真实 Nuxt stage 与三份冻结 peer，再对真实活动 OpenAPI 比对操作集。缺文件、多文件、错误模式、错误字节四个负例均须 rc=1、标准输出为空且首错与注入项相符。提供 default.json、candidate.json 及四个 .err。正式 contracts 与 parity 的实仓四树验证可复用 [#144 作业](https://github.com/Cthaat/NekoTribe/actions/runs/46218777936/job/141208663788)。

安全复扫使用上一步输出的 evidence 目录。以下命令从固定树读取 CI 清单，原报告仅保存在受限的证据目录。凭证扫描与私有路径检查各自保留结果。

```bash
audit="$PWD/specs/b11-prestage-144-scan.py"
read -r -p '上一条命令的 evidence 绝对路径: ' evidence
cd "$evidence/repo"
base=a14069d827c8b11bbc89db141f8d05907667b2ee
stage=3558207c8aef61019c27f69e08cc8aeb9797db29
git checkout -q --detach "$stage"
test "$(git rev-parse HEAD:.gitleaksignore)" = a0ce85a7ebdd69ccfc0013bd810c5e55b0bb74d7
git merge-base --is-ancestor 5a958c4c9784f9d2088e8f2d03f7ebe0a38ba126 "$base"
git ls-files -z > ../tracked
git log --diff-filter=AMCR --name-only --format= -z "$base..$stage" >> ../tracked
python3 - <<'PY'
from pathlib import Path
for path in Path("../tracked").read_bytes().split(b"\0"):
    name=path.rsplit(b"/",1)[-1].lower()
    if (name==b".env" or name.startswith(b".env.")) and not name.endswith(b".example"):
        raise SystemExit("private env path detected")
print("private env paths: 0")
PY
test "$(gitleaks version)" = 8.30.1
rc=0
gitleaks git --redact=100 --no-banner --log-opts="$base..$stage" --report-format=json --report-path=../redacted.json . || rc=$?
test "$rc" = 1
python3 "$audit" "$PWD" ../redacted.json
```

GitHub 首错为 Gitleaks 191 项、退出 1。[实际作业](https://github.com/Cthaat/NekoTribe/actions/runs/46218777936/job/141208663567)。作者以同版同范围复核，按完整指纹唯一排序，逐条以 LF 结尾求 SHA-256。下列结果可独立复算。当前清单与本次集合交集为 0；差集等于全体 191。受信源对应行与候选整文件均逐字节一致，新值 0。每项均经位置及用途二次验证。

| 类别 | 项数 | 排序 LF 集合 SHA-256 |
|---|---:|---|
| 总计 / 现行清单外 | 191 | `91bab98e9bc835bbf8a704bab9c52328b43a4efea17bfa0bd1c7b38766e0f5a3` |
| 14 份 catalog 的离线迁移步骤校验和 | 126 | `047fa9addd8b4e30645918aa5f361ad80243d223c41ce4b553e9663a22fe65fa` |
| JWT 公开签发及故意异常样例，含 29 个会话撤销用例位置 | 62 | `b99ad6dcf4b07fdb4d5cf08c8d498e9590eecda9f8c032775e25d8d4136c2f0e` |
| 以公开测试密钥重新签出的固定搜索游标 | 3 | `5ff855288a1781412e161f14603967d4bf7d27f61b7b2db37c36a26955e27de8` |
| 未归类 / 当前清单内 | 0 | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |

独立复核可将报告中 Fingerprint 去重、排序并计算同一摘要。报告中的 Secret 和 Match 或其他原始行均留在受限环境。此材料记录现行门禁结果，任何扩大精确清单的提审另行裁定。

## 合入前的部署证明

已回读 GitHub 的 [Preview 8139407859](https://api.github.com/repos/Cthaat/NekoTribe/deployments/8139407859/statuses) 绑定 #144 head，以及 [Production 8139370365](https://api.github.com/repos/Cthaat/NekoTribe/deployments/8139370365/statuses) 绑定 master 基线，二者均为 success。PR 的 image、双平台 package 和 rolling 仅在 push 条件运行，本轮为 skipped。以下证据由实际制品与部署负责人在合入前补齐。

1. 对 base 和 stage 的隔离检出分别用 Linux x64、Windows x64 runner、Node 22 和 Yarn Classic 运行 `yarn install --frozen-lockfile`、`node scripts/package-nuxt.mjs --out .ci-package/<name>`、`node scripts/package-nuxt.mjs --verify .ci-package/<name>`。按冻结 ci-nuxt.yml 的 Archive 步骤打 ZIP，记录两平台实际 SHA-256、内层归档与 .output 的默认读取入口和暴露面。以真实旧客户端执行同一请求，比对原版和预览的返回类型、最终地址与操作集。
2. 对同一树在隔离环境以 CI Dockerfile 构建，例如 `docker buildx build --platform linux/amd64 --output type=oci,dest=../nuxt-preview.oci .`；记录 OCI manifest digest、实际运行实例与来源树的绑定，重复默认读取检查。核对可恢复的旧镜像 digest 和已存两份旧 ZIP 实际字节，rolling 同名覆盖前记录 asset ID、下载摘要与可重新取得的受保护副本。
3. 部署负责人回读 Preview 的 preset、路由、重定向、缓存与 Production 别名绑定，记录可复现的旧读者请求和最终响应。规范权威入口取 Git 文档索引实际指向的 doc/v2.openapi.json；没有规范入口的渠道比对同一旧客户端的实际行为。旧读者预期 225；显式 230 的五项只存在于受信旁路资料。无法提供等价预览时提交已批准且可阻断推广的证据，由独立评审判断。
4. 运行前后回读 master、三个正式 peer 及 PR head/merge。漂移即重冻；扫描红灯、部署证明或恢复制品缺失时停止合并。提交回执包含 base、head、stage、tree、工具版本、每个用例 rc/首错、两个 JSON、各制品 ID/摘要、旧客户端结果及缺项责任人。0/4 只有在后续获准合并、回读正式 tip 和部署回执后才递增。
