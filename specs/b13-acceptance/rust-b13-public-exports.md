# Rust B1.3 公开向量导出

候选 [#183](https://github.com/Cthaat/NekoTribe/pull/183) 固定为 `c416672fcde82bf925a44c05290173dbb8cc0ce2`。权威 [#169 R3](https://github.com/Cthaat/NekoTribe/pull/169) 固定为 `4968b38d58bf231b8fe93e31eb4c2f7385b97d87`。

| 同目录文件 | SHA-256 |
| --- | --- |
| `rust_b13_public_exports.py` | `896d0a923009572a0ace0b5a1c290261a006e76aa9eb9e425d22a6048bae85b4` |
| `rust-b13-public-exports.patch` | `0468f88c93c037faef12869b671d6834959e107611ff6e8f6c5758e7f675b759` |

## 执行与接入

由整棒管理员在候选工作树已核对且干净时运行以下命令。需要 Python 3.10+、Git、候选适用的 Rust 工具链、可用的离线 Cargo 缓存。请在同一最终批次的依赖准备阶段，对固定 Rust 检出执行 cargo fetch --locked，并保留结果。后续导出保持 --offline。

```sh
python3 rust_b13_public_exports.py --candidate /path/to/trees/rust > rust-b13-public-exports.json
```

启动器验证完整 HEAD，使用 `git archive` 将候选展开到临时目录，只在该目录应用观察补丁。Cargo 调用是 `cargo test --locked --offline --lib b13_export_public_ -- --ignored --nocapture --test-threads=1`。测试进程的 `STORAGE_S3_STORE_ID` 为冻结的合成值 `media-eu.1`。候选工作树可继续供 `batch_checks.py` 校验。输出只使用公开固定输入，不发送 provider 请求。

将输出的 `multipartProtocol.offline.rust` 对象放入整棒私有配置的同名位置，保留其他栈及私有配置。两条记录分别包含 `head`、`authority`、`observationReceipt` 和比较器所需的 `output`。键向量另带 `fixture`。回执字符串包含候选 SHA、观察补丁和实际 Cargo 标准输出的 SHA-256，以及该记录的场景名。可由测试现场保留原始调用记录，补充绑定 run/trial 时按唯一入口生成的身份填写。只有两个实际导出都被解析后，启动器才输出 JSON。

| 比较器行 | 观察点 |
| --- | --- |
| `sigv4` | 复用 `frozen_sigv4_example` 的合成 S3 配置。三次调用原 `S3Storage::part_url` 返回 URL，从同一签名函数抓取实际使用的 canonical request SHA-256。分别使用原值、长度 +1、分片号 +1。 |
| `cross-stack-object-keys` | 用原 `Namespace::new` 和持久行恢复 `reconcile::namespace`，派生由 `preview::variant_keys` 生成，是否接受由 `Namespace::check` 判定。每轴重新生成三种 scope，独立变更月份、文件名、lease epoch 或等价合成端点。端点变化通过原签名方法检查已用于当前请求，键比较仍由整棒的独立比较器负责。 |

静态核对已确认补丁可在固定候选上应用，两个 Rust 文件能经 rustfmt 解析，Python 入口通过 AST 解析。Cargo 类型检查、向量导出及独立比较留整棒执行。