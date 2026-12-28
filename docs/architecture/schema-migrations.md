# Explicit schema migrations (T13)

自 T13 起，功能数据库结构的定义、检查与增量升级统一收拢到数据库层（最初覆盖 5 组特性结构，现已随后续版本在 `server/database/schema-definition.mjs` 中扩展至 **30 组共 113 个迁移步骤**，完整清单以 `node scripts/migrate-db.mjs --plan` 实测为准）。默认只打印离线计划；只有显式 `--check` / `--apply` 才连接目标，`--dotenv` 用于选择私有环境文件。业务请求不再执行结构变更，缺少结构时返回通用 503。下面记录核心不变量、权限与恢复边界。

The schema definitions in `server/database/schema-definition.mjs` are the authority for the incremental feature schemas (originally the five formerly request-created schemas in T13, now expanded to 30 feature groups / 113 steps). The database engine and HTTP readiness adapter consume those same definitions. The full SQL baseline remains a new-environment bootstrap, never an upgrade script; a static test keeps its feature objects aligned with this authority.

`node scripts/migrate-db.mjs` prints an offline plan and never loads credentials or a database driver. `--check` explicitly connects for read-only inspection. `--apply` explicitly connects and applies missing feature objects and missing global settings under an Oracle session lock. Credentials are read from environment or `.env`, never command-line arguments or diagnostic output.

Business requests only inspect feature readiness. Missing or incompatible schema returns a sanitized 503; ordinary user-specific business writes remain in services. Requests never create/alter/drop schema objects or insert global migration seeds.

Existing columns, indexes and constraints are inspected semantically rather than trusted by name. Existing sequences are never reset, existing settings are never overwritten, and business tables are never dropped or reset. Incompatible columns or unrelated constraints require operator intervention. A legacy moderation target constraint is replaced only when its definition is a known subset of the required definition: validate a temporary replacement before dropping the old constraint, then rename. Lock and Oracle errors stop execution rather than being ignored.

Oracle DDL implicitly commits. The tool therefore verifies and records each immutable migration step separately, checks recorded checksums before work, stops on failure without marking that step successful, and re-inspects the database on retry. A partially completed constraint replacement is recoverable. It does not promise transactional rollback. One DBMS_LOCK session lock spans DDL commits; executing it requires an explicit administrator grant. Read-only checks and application readiness do not acquire that lock or write a migration ledger.

Run `node scripts/migrate-db.mjs --plan`, then `--check` or `--apply` explicitly. Connected commands use `NUXT_ORACLE_*` configuration in preference to equivalent `ORACLE_*` values; existing process environment overrides `.env`. Connect as the target schema owner: switching only `CURRENT_SCHEMA` is rejected. No password flags are supported. The existing full-baseline initializer remains separate; an existing database must never be upgraded by replaying that baseline.

Select an isolated configuration explicitly with `node scripts/migrate-db.mjs --check --dotenv .env.test` and then `--apply --dotenv .env.test`. Paths resolve relative to the project root, matching the application launcher. An explicitly requested missing file fails before loading the driver; process environment still takes precedence. Without `--dotenv`, `.env` is optional so containers can supply configuration exclusively through their environment. Only one action and one dotenv path are accepted; even `--plan --dotenv .env.test` does not read that file, environment values or the driver. Secrets belong inside the selected configuration, never command-line arguments.

For portable production output, preserve `scripts/migrate-db.mjs` and the `server/database/*.mjs` files alongside `.output/`. The connected command first resolves the normal source dependency and otherwise resolves `oracledb` beside `.output/server/index.mjs`. Plan mode resolves neither driver. Do not copy platform-specific native Oracle dependencies between incompatible operating systems/architectures.

An administrator must authorize a migration account to execute `SYS.DBMS_LOCK`; the tool never grants privileges or falls back to an unlocked/row-locked migration. For the isolated development schema only, an administrator may deliberately execute `GRANT EXECUTE ON SYS.DBMS_LOCK TO NEKO_APP`. Object creation must occur as the intended schema owner, and that identity needs the required table/sequence/index/constraint privileges. There is no automatic privilege escalation. This iteration deliberately requires `USER = CURRENT_SCHEMA` for both readiness and migration: it supports the existing schema-owner connection model, not a separately named application login with cross-owner metadata access. Runtime code executes only dictionary reads and ordinary business DML; that is not a claim that the owner's database privileges have been reduced. A separate least-privilege login needs an explicit owner-aware query/pool design and its own acceptance work.

The baseline and authority currently have identical required column types, nullability and defaults. Constraint names, sequence caching and tablespaces are deliberately not identity checks; key column order, foreign targets/delete rules, enabled/validated constraint predicates, index columns/order and sequence increment/cycle behavior are checked. Existing administrator-edited setting values and labels are accepted; setting value types must remain compatible. Compatibility exceptions must be explicit, reviewed and tested, rather than broad type/default coercion. Readiness has no global cache, so a new schema/connection or later drift cannot inherit an earlier ready flag. Product responses say only that the service is temporarily unavailable; the feature and migration-check action remain server diagnostics.

Concurrent checks of the same feature on one live connection share only their in-flight promise (for example, mapping a page of posts). Success and failure both discard that promise immediately. Subsequent calls, other features and other connections still inspect their own current schema; there is no cached ready result or time-based permission bypass.

The static implementation tests alone do not establish real database acceptance. The 2026-10-26 runtime audit records subsequent Oracle Free 23.26.3 tests, including a real implicit NOT NULL metadata difference and its repair. Those results do not establish Oracle 19c or arbitrary cross-owner least-privilege compatibility. Before changing production privileges or deploying, verify against the actual target version, data and account model.

## A08 浏览器订阅归属

`a08-push-endpoint-unique-v1` 在原有账号内约束之外追加 `UQ_PUSH_ENDPOINT`。单个端点只能归属一个账号。同账号续订保留编号。登记已占用的端点返回 42201，不返回其他账号信息。由原账号退订或由用户在浏览器解除旧订阅后生成新的端点。禁止凭端点地址替其他账号删除、转移或更新密钥。路径与查询中的推送令牌区分大小写。

升级前备份并验证可恢复性，暂停三个后端的订阅写入并排空旧版本。先在隔离库按以下只读查询统计需复核的组数。不得输出原始端点、密钥或用户信息。

```sql
SELECT COUNT(*) AS review_groups FROM (
  SELECT 1 FROM n_push_subscriptions
  GROUP BY endpoint
  HAVING COUNT(*) > 1
    OR NOT REGEXP_LIKE(endpoint, '^https://[a-z0-9.-]+[a-z0-9]/', 'c')
    OR INSTR(endpoint, '#') > 0
    OR REGEXP_LIKE(endpoint, '/([.]|%2[eE]){1,2}(/|[?]|$)')
);
```

如果结果非零，先由授权人员核对历史客户端保存的地址与设备归属，安排相应账号主动退订、重新登记。不要按时间戳挑选保留者。首次记录迁移时也会检查，发现歧义会停止。确认无冲突后在维护窗口按本文执行显式迁移和复查，全端同步升级到相同清单再恢复流量。缺失或不兼容的索引会使 B3.1 持久化检查失败，影响列表、串帖、偏好、订阅与导出。旧版本可能拒绝新的迁移记录。回退需要恢复匹配的数据库快照和全套服务，不能仅切换应用或删掉迁移记录。真实离线投递、浏览器端点持有证明与历史消息隔离需要单独验收。
