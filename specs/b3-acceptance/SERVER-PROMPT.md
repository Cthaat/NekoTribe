# B3-R1 独立服务器联合验收执行提示词

仓库：`Cthaat/NekoTribe`。检出 `origin/test-handoff/b3-r1` 并在隔离服务器环境执行本轮 B2.3 修复复验 + B3.1 / B3.2 opt-in 跨端对拍 + B3.3 退役门禁与真实依赖全链路签核（严格遵循默认关闭与只读/隔离库原则，禁止修改正式保护分支）。

1. 阅读 `specs/b3-acceptance/candidates.json` 与 `specs/b3-acceptance/handoff.md`，校验所有固定 SHA 与三端二进制依赖锁（`yarn --frozen-lockfile`, `CGO_ENABLED=0 go build`, `cargo test --locked`）。
2. 运行离线契约与向量互验：`python3 specs/b3-acceptance/run-b3.py --plan`。
3. 部署隔离候选 实例后，分别执行：
   - B2.3 R3 真实 Oracle / Redis / AI 复验（验证 Rust `#240`/`83`/`92` 与 Nuxt `#241` 修复通过）；
   - 开启 `*_B31_ENABLE=1` 与 `*_B32_ENABLE=1` 后运行 `python3 specs/b3-acceptance/run-b3.py --execute --nuxt-url "$NUXT_URL" --go-url "$GO_URL" --rust-url "$RUST_URL"`；
   - 关闭开关重启后确认默认关闭（`404`）且 Nuxt `/api/v1/*` 无条件返回 `410`、`app/pages/meow.vue` 正常可访问、`225` 个正式 OpenAPI 操作及 `sentiment-flow` 退役存根保持绿灯；
   - 在真实 Oracle 19c/23 Free + Redis + AI 环境下按 `specifications/parity.json` 生成脱敏回执至 `specifications/evidence/`，签核剩余 `126` 条 `sourceAudits` 并验证 `node scripts/parity.mjs release` 通过。
4. 完成后输出脱敏验收回执汇总并停止。
