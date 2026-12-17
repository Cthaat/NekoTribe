// 双因素认证（`two-factor`）只读 Schema 契约目录生成与一致性校验脚本。
// 从 `server/database/schema-definition.mjs` 与 `schema.mjs` 提取 `two-factor` 特性步骤、全量迁移校验和及源文件摘要，
// 生成或比对 `specifications/requirements/two-factor-schema-catalog.json`（支持 `--write` / `--check`），供三端共享只读校验规则。
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { schemaFeatures } from '../server/database/schema-definition.mjs';
import { describeStep, planSchema } from '../server/database/schema.mjs';

const output = new URL('../specifications/requirements/two-factor-schema-catalog.json', import.meta.url);
const feature = schemaFeatures.find(value => value.id === 'two-factor');
if (!feature) throw new Error('Missing two-factor feature');
// 记录迁移账本表规范定义及两个权威源码文件在统一 LF 换行下的 SHA-256 指纹，便于下游发现源码漂移。
const ledger = describeStep({id:'ledger',kind:'table',name:'N_SCHEMA_MIGRATIONS',sql:'CREATE TABLE N_SCHEMA_MIGRATIONS (step_id VARCHAR2(128) PRIMARY KEY, checksum VARCHAR2(64) NOT NULL, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)'});
const sources = ['server/database/schema-definition.mjs','server/database/schema.mjs'].map(path => ({path,sha256:createHash('sha256').update(readFileSync(new URL(`../${path}`, import.meta.url),'utf8').replaceAll('\r\n','\n')).digest('hex')}));
// 对索引步骤额外解析目标表名与有序索引列（全部转大写与 Oracle 数据字典对齐），供 Go/Rust 只读元数据校验。
const steps = feature.steps.map(item => {
  const step = describeStep(item);
  if (step.kind !== 'index') return step;
  const match = step.sql.match(/ON\s+(\w+)\s*\(([^)]+)\)/);
  if (!match) throw new Error('Unsupported index definition');
  return {...step,table:match[1].toUpperCase(),columns:match[2].split(',').map(value=>value.trim().toUpperCase())};
});
const catalog = {id:'AUTH-2FA-SCHEMA-CATALOG',revision:1,scope:'Read-only Nuxt two-factor schema expectations; absence of ledger is allowed',sources,ledger,
  migrationChecksums:Object.fromEntries(planSchema().flatMap(group=>group.steps.map(step=>[step.id,step.checksum]))),feature:{id:'two-factor',steps}};
const result = JSON.stringify(catalog,null,2)+'\n';
// `--write` 重新生成目录文件；`--check` 以 LF 归一化严格比对，过期时报错阻断跨端同步。
if (process.argv[2] === '--write') {
  writeFileSync(output,result);
} else if (process.argv[2] === '--check') {
  if (readFileSync(output,'utf8').replaceAll('\r\n','\n') !== result) throw new Error('Two-factor schema catalog is stale; review and regenerate it before synchronizing all backends.');
  console.log('Two-factor schema catalog matches Nuxt sources.');
} else {
  throw new Error('Use --check or --write.');
}
