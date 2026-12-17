/**
 * vNext 特性 Oracle Schema 目录文件的通用生成与校验库。
 * 从 server/database/schema-definition.mjs 与 schema.mjs 派生特性的表/索引元数据、全量迁移步骤校验和
 * 及权威源码 SHA-256，按 CLI 参数 --write 写出或 --check 检测 specifications/requirements/<featureId>-schema-catalog.json 是否过期。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { schemaFeatures } from '../../server/database/schema-definition.mjs';
import { describeIndex, describeStep, planSchema } from '../../server/database/schema.mjs';

/** 生成或核验指定特性的 Schema 目录规范，并在步骤数偏离 expectedSteps 时强制中止以提示人工评审。 */
export function syncSchemaCatalog({featureId,revision,expectedSteps,scope}) {
  const feature = schemaFeatures.find(item => item.id === featureId);
  if (!feature || feature.steps.length !== expectedSteps) throw new Error(`Review ${featureId} migration.`);
  // 记录两份数据库 schema 权威源码的归一化 LF SHA-256，供跨栈对等性检查追踪变更
  const sources = ['server/database/schema-definition.mjs','server/database/schema.mjs'].map(path => ({
    path,
    sha256: createHash('sha256').update(readFileSync(new URL(`../../${path}`,import.meta.url),'utf8').replaceAll('\r\n','\n')).digest('hex'),
  }));
  // 附带迁移账本表结构与全量迁移步骤校验和映射，供只读就绪检查校验账本一致性
  const ledger = describeStep({ id:'ledger',kind:'table',name:'N_SCHEMA_MIGRATIONS',
    sql:'CREATE TABLE N_SCHEMA_MIGRATIONS (step_id VARCHAR2(128) PRIMARY KEY, checksum VARCHAR2(64) NOT NULL, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)' });
  const migrationChecksums = Object.fromEntries(planSchema().flatMap(group => group.steps.map(step => [step.id,step.checksum])));
  const steps = feature.steps.map(step => step.kind === 'index' ? { ...step, ...describeIndex(step) } : describeStep(step));
  const catalog = {id:`${featureId.toUpperCase()}-SCHEMA-CATALOG`,revision,scope,sources,ledger,migrationChecksums,
    feature:{id:feature.id,steps}};
  const output = new URL(`../../specifications/requirements/${featureId}-schema-catalog.json`,import.meta.url);
  const text = JSON.stringify(catalog,null,2) + '\n';
  if (process.argv[2] === '--write') writeFileSync(output,text);
  else if (process.argv[2] === '--check') {
    if (readFileSync(output,'utf8').replaceAll('\r\n','\n') !== text) throw new Error(`${featureId} schema catalog is stale.`);
  } else throw new Error('Use --write or --check');
}
