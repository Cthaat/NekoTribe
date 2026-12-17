// Passkey（WebAuthn）认证特性的数据库 Schema 目录同步脚本。
// 调用 `./lib/vnext-schema-catalog.mjs` 校验并生成 `passkey-auth` 的 4 步 Oracle 迁移元数据快照，
// 供 Nuxt / Go / Rust 共享契约目录对齐；实际 DDL 变更仍由 Nuxt 迁移 CLI 执行。
import { syncSchemaCatalog } from './lib/vnext-schema-catalog.mjs';

syncSchemaCatalog({
  featureId: 'passkey-auth',
  revision: 1,
  expectedSteps: 4,
  scope: 'Oracle metadata only. Apply Passkey credential and challenge tables through the Nuxt migration CLI.',
});
