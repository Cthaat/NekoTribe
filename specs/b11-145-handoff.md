# #145 独立服务器定向复扫

请在独立 Linux x86_64 服务器执行以下命令，回传三个脱敏 JSON 回执和末行汇总。需要 Git、Python 3、Node 22、curl、tar、可联网获取冻结对象和可执行的私有临时目录。Gitleaks 8.30.1 由既有脚本从官方发布包获取并核验摘要；扫描使用默认规则与 100% 遮盖。

| 冻结身份 | Git 对象 |
|---|---|
| master / #144 head | `a14069d827c8b11bbc89db141f8d05907667b2ee` / `d08f1b52134c3a3ac952f01196e3cc1c981a5830` |
| #144 实际合成提交 / 树 | `3558207c8aef61019c27f69e08cc8aeb9797db29` / `27da4e2538cee719aed4cc1815abd15e989fd0c9` |
| #145 清单 head / 实际合成提交 | `346a7416989b45016128aa956218ee5ae3b2526e` / `5aa63b6c187aa45c265e462b9e694d4f6ca2bed3` |
| #145 两者的树 | `df45e24d33138c386cad2b6c75fff0d44f9e06f8` |
| 旧 / 新清单 blob | `a0ce85a7ebdd69ccfc0013bd810c5e55b0bb74d7` / `5b4ce81271f86c0fdbe3f08a87f9d0bb6c27ae58` |

| 用例 | 清单取源 | 实际扫描范围 | 预期退出码 / 命中 |
|---|---|---|---|
| old | #144 合成树，旧 blob | master..#144 合成提交 | 1 / 191 |
| new | #145 合成树，新 blob | 同一 master..#144 合成提交 | 0 / 0 |
| self | #145 合成树，新 blob | master..#145 合成提交 | 0 / 0 |

每个用例检查所选 checkout 和扫描终点的完整跟踪路径，以及区间中所有新增、更改、复制和重命名路径。三组都须通过私有环境文件路径检查。逐条复核 old 的 191 个位置，包含 126 个迁移校验和、62 个公开 JWT 样例位置及 3 个固定游标。匹配值与私有报告留在服务器。追加集合逐行 LF 排序的 SHA-256 为 `91bab98e9bc835bbf8a704bab9c52328b43a4efea17bfa0bd1c7b38766e0f5a3`；两组空集合均为 `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`。[逐项复核依据](https://github.com/Cthaat/NekoTribe/blob/b39b1e4845e25287095a0f811b4a5b6e2cb81d85/specs/b11-prestage-144-handoff.md) · [原阳性 CI](https://github.com/Cthaat/NekoTribe/actions/runs/46218777936/job/141208663567) · [清单 PR CI](https://github.com/Cthaat/NekoTribe/actions/runs/46220187561)

```bash
set -euo pipefail
umask 077
work=$(mktemp -d)
cd "$work"
git init -q
git fetch -q --no-tags https://github.com/Cthaat/NekoTribe.git refs/heads/test-handoff/b11-candidates
while read -r blob name; do
  git cat-file blob "$blob" > "$name"
  test "$(git hash-object --no-filters "$name")" = "$blob"
done <<'PINS'
cb5e744f61c0170e3d46ec37cc314e3445cbe28d b11-145-rescan.py
f726fbd6bfcd40d71b29c9a73aa3ea8d250aa5b7 b11-e245-security-rescan.py
09120176bb57427347ce778d4cb0b8856be3cc22 b11-prestage-144-scan.py
PINS
python3 b11-145-rescan.py | tee summary.log
```

已有该脚本同范围的独立阳性回执时，最后一行可改用 `python3 b11-145-rescan.py --reuse-old /绝对路径/原私有回执目录 | tee summary.log`。目录须含 nuxt144-old.receipt.json 和对应的 nuxt144-old.redacted.json。脚本核对二进制摘要、规则、遮盖设置、清单 blob、checkout、起止提交、报告哈希、指纹集合及公开来源，并重新检查私有路径。缺少可核验的旧回执时执行阳性复扫。new、self 各自实扫。历史 191 项 CI 回执可直接用于原作业状态记录。

回传每组 label、start/end、checkout、ignoreBlob、binarySha256、evidence、exitCode、count、paths、fingerprintSha256 和最终 PASS/FAIL；若有差异，仅附未匹配指纹位置和首错。#145 的 CI 只直接覆盖 self，三范围独立回执另记。#144 继续在草稿阶段，合并另审。
