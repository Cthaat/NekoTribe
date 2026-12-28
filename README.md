# NekoTribe R10+ 双版本契约补验

[Wave 4b 小盘与全依赖补测](SERVER-PROMPT.md) · [业务候选 A–D 联测](PHASE1-SERVER.md) · [原 17 格与 13 个反例](https://github.com/Cthaat/NekoTribe/blob/69d480a2819af86711200ee24d925b4fdc14d110/SERVER-PROMPT.md) · [固定版本](pins.json)

本分支仅用于测试交接，禁止合入产品分支。定向依赖结果、预置版完整安装和业务候选 A–D 必须分开记账。

| 快照 | 提交 | Git tree |
| --- | --- | --- |
| nuxt-old | [afea519f96899326b2b921d11980a8da61127ab1](https://github.com/Cthaat/NekoTribe/commit/afea519f96899326b2b921d11980a8da61127ab1) | `7c3ec3e9508c98a821d9c433b40383daded2d059` |
| nuxt-next | [5b04b1688f5058d13660a8e397da6f143995299f](https://github.com/Cthaat/NekoTribe/commit/5b04b1688f5058d13660a8e397da6f143995299f) | `af3278ac2c9647f3cd561c76e54371ced27755c9` |
| nuxt-dual | [0e4d662149b268cab5dfb7a1fe133b2505d4c97c](https://github.com/Cthaat/NekoTribe/commit/0e4d662149b268cab5dfb7a1fe133b2505d4c97c) | `15a5088ba392677f643702148802c8ea10c1023e` |
| go-old | [ec6fb1defcfb9216b80d5c79fe93ddc74b153187](https://github.com/Cthaat/NekoTribe/commit/ec6fb1defcfb9216b80d5c79fe93ddc74b153187) | `8720299f2399160319f506a7f99156b95902ea55` |
| go-next | [38099f622d04f37171dffe443cfc7aa7d930f03c](https://github.com/Cthaat/NekoTribe/commit/38099f622d04f37171dffe443cfc7aa7d930f03c) | `1b73789fedd7eb64279bf155731fd29454def0a2` |
| go-dual | [33551d8454cff8bc7c1004bb7a3382d320609dfc](https://github.com/Cthaat/NekoTribe/commit/33551d8454cff8bc7c1004bb7a3382d320609dfc) | `1b37a5cd5d32119ead85ac8d844d6d7560189e41` |
| rust-old | [dedd0dd409e271c0af20b2a6194be145d68ba6bf](https://github.com/Cthaat/NekoTribe/commit/dedd0dd409e271c0af20b2a6194be145d68ba6bf) | `44a534afe351f9a764c8f3a851622edb9304c72f` |
| rust-next | [15a84a5018f0da72923e8a092f9944643e9af9f1](https://github.com/Cthaat/NekoTribe/commit/15a84a5018f0da72923e8a092f9944643e9af9f1) | `a398a1d64c94c64b0dc6228432ccf28fc0da2ac7` |
| rust-dual | [36d130db77b282e6812f635e78f4f7af97d4cf0a](https://github.com/Cthaat/NekoTribe/commit/36d130db77b282e6812f635e78f4f7af97d4cf0a) | `8c70b321fd01fca306c3025f570dcef050b220a6` |
| flutter-old | [b1f509c1e91bec95a0eea3d7f48ffa6fa5530611](https://github.com/Cthaat/NekoTribe/commit/b1f509c1e91bec95a0eea3d7f48ffa6fa5530611) | `cbaca045aecb373e043c09d0c97de689ac3bcdde` |
| flutter-next | [47b935e70bed4929fceac5092ea5e6486248ddab](https://github.com/Cthaat/NekoTribe/commit/47b935e70bed4929fceac5092ea5e6486248ddab) | `f8cd2ce1908c6053c858cfe457afee50ff25c81e` |
| flutter-dual | [1987bf9d950a3a504769a4a09ef7110f17115908](https://github.com/Cthaat/NekoTribe/commit/1987bf9d950a3a504769a4a09ef7110f17115908) | `ddda68f25dc5f163a10c912222872df8f0f76005` |

## 使用顺序

1. 先分别核验 [Go #386](https://github.com/Cthaat/NekoTribe/pull/386)、[Rust #385](https://github.com/Cthaat/NekoTribe/pull/385)、[Flutter #384](https://github.com/Cthaat/NekoTribe/pull/384) 的旧主线兼容性。三者在 `contracts/r10plus/` 并存 113 步 catalog，原 `contracts/requirements/` 中的 112 步 catalog 仍为运行时版本。词法规格是原先没有的新路径。
2. [Nuxt #387](https://github.com/Cthaat/NekoTribe/pull/387) 包含 #377，不要再合 #377。只有与指定预置 tree 完全匹配的干净检出才能同时核验两套 catalog。任何其他树按常规路径严格校验。预置状态拒绝 sync-shared 与 release。
3. 后续主候选依次为 [Go #375](https://github.com/Cthaat/NekoTribe/pull/375)、[Rust #374](https://github.com/Cthaat/NekoTribe/pull/374)、[Flutter #378](https://github.com/Cthaat/NekoTribe/pull/378)。必须复核每个实际合并树、Ready 与 push 检查，另验新旧服务对同一隔离库的读写兼容。提交涉及精确 Gitleaks 指纹，需保留原提交身份。
4. 全部运行时切换并独立验收后，才另审删除预置目录、关闭过渡识别与回滚窗口。禁止直接修改 112 项已有校验值。

当前未批准合并，所有步骤均以独立测试为限。
