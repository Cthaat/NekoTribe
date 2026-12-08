# B3-R1 Unified Server Acceptance Handoff

## 1. Scope Covered

1. **B2.3 R3 Re-Verification** (`#240`, `83-combination`, `92-combination`, `#241`):
   - Rust `#240`, `83-combination`, and `92-combination` oracle path shadowing & closure E0283 inference fixes verified with `cargo check --locked --all-targets` + `cargo test --locked --lib`.
   - Nuxt `#241` updated to bundle `server/database/b23-authority.mjs` in both Dockerfiles + test fixture and refresh `specifications/requirements/ai-skill-schema-catalog.json` + `specifications/parity.json`.
   - Live server acceptance: execute B2.3 R3 against isolated Oracle Free 23 / Redis / SMTP / AI provider using the frozen B2.3 R3 SHAs in `candidates.json`.
2. **B3.1 Opt-in Runtime Matrix** (`draft/b31-push-lists-exports` + Nuxt/Go/Rust stacked Draft PRs):
   - Keep `*_B31_ENABLE` unset by default; verify default-off returns `404`.
   - With `NUXT_B31_ENABLE=1` / `GO_B31_ENABLE=1` / `RUST_B31_ENABLE=1`, verify:
     - Push subscriptions SSRF blocking (17 invalid URL vectors), P-256DH (65B `0x04`) & auth (16B) validation, max 10/user cap (`42201`), idempotent upsert, owner-only delete (`40401`).
     - Notification preferences & overnight quiet hours in `Asia/Shanghai` / `UTC`.
     - Post threads (`1..25`, >25 -> `42201`).
     - Custom user lists (max 20/user, max 200 members/list, private list non-owner `40401`, bidirectional block `42201`).
     - Async exports (`json|markdown|zip`, concurrency=1 -> `40901`, PKZIP archive bytes, 24h TTL -> `41001`).
3. **B3.2 Opt-in Public OG/SEO & Cross-Backend Isolated Strong `ETag`**:
   - Default-off unless `*_B32_ENABLE=1`.
   - When enabled, run `python3 run-b3.py --execute --nuxt-url ... --go-url ... --rust-url ...` to verify:
     - Same payload produces `"nuxt-b32v1-<hex16>"`, `"go-b32v1-<hex16>"`, `"rust-b32v1-<hex16>"`.
     - Same-backend `If-None-Match` returns `304 Not Modified`; cross-backend ETag or weak `W/` returns `200`.
     - Any `Authorization` or `Cookie` header forces `Cache-Control: private, no-store` and prevents `304`.
     - Private target returns `404` (`40401`) without media leak.
4. **B3.3 Legacy Safe Retirement (`PR-Retire-1` + `PR-Retire-2`)**:
   - Confirm all `/api/v1/*` routes return HTTP `410` + `Cache-Control: private, no-store` even if `ENABLE_V1_API=1` is present in environment.
   - Confirm debug pages (`test.vue`, `test-token-refresh.vue`, `ws/index.vue`) are gone while `app/pages/meow.vue` and all 14 `sentiment-flow` stubs remain intact (`225` formal OpenAPI operations unchanged).
   - Sign off the 126 pending `sourceAudits` in `specifications/parity.json` against live Oracle/Redis/AI evidence receipts (`specifications/evidence/`).
