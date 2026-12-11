# B2.1 与 B2.2 组合迁移账本

B2.1 输入固定为 #185 `037a5dc68c1a182f7186317b6c7d6aa91ca18c32` 的 `specifications/requirements/post-revisions-schema-catalog.json` 原始文件。B2.2 输入为同一 R2 提交内的 `call-history-schema-catalog.json`。两份目录分别有 72 个迁移 ID，64 条共同历史 checksum 一致。B2.1 特有 T28 五步、历史三步。B2.2 特有线程两步、通话六步。

```sh
git show 037a5dc68c1a182f7186317b6c7d6aa91ca18c32:specifications/requirements/post-revisions-schema-catalog.json > b21-catalog.json
node scripts/b22-combined-ledger.mjs b21-catalog.json > combined-ledger.json
node /path/to/combined-tree/scripts/migrate-db.mjs --plan > combined-plan.json
node scripts/b22-combined-ledger.mjs b21-catalog.json combined-plan.json
```

预期 `common=64`、`onlyB21=8`、`onlyB22=8`、`combined=80`，按 ID 排序、每行 `id<TAB>checksum<LF>` 的 SHA-256 为 `a42ea01611d3ff00c3bc666242b2785999c1b273ff574a4211d5d5541c6705d3`。最后一步同时比对实际组合工作树的全量离线计划。两份独立目录只证明各自切片。若组合另含已合入迁移，先按固定权威计划重新验证其 ID、checksum 和验收范围，再生成对应目录。

组合应用前核对 T13 账本与现存物理元数据，发布同一合成候选生成的全部严格目录，包括既有 Markdown 及其他在用目录。所有接流量的验证器须先认识组合账本，旧目录或不兼容实例先停流。验证只认识清单内已知 ID，任何已记录的旧 checksum 不得更改。需逐个校验本功能物理对象及已完成的迁移，不能仅用账本或目录文件证明 readiness。发现未知记录、错误校验和、错误自 FK、索引或部分表一律失败关闭。正式 225 的 routes 与业务开关沿旧版。

迁移由现有显式管理 CLI 执行。现场比较首次计划、物理元数据/已记账集合和第二次零新增结果。静态组合校验只读公有目录和离线计划。
