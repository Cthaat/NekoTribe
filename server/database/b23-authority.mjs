// B2.3 群组知识文档数据库结构权威源加载与校验模块。
// 当通过 NEKO_NUXT_B23_AUTHORITY_ROOT 与 NEKO_NUXT_B23_LEDGER_SCOPE 挂载固定版本的 B2.3 迁移产物时，
// 本模块先对所有关键脚本与目录 JSON 执行 SHA-256 完整性校验，再动态加载迁移器并核对其校验和与本地迁移计划一致。
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { planSchema } from './schema.mjs';

// The read-only mount preserves the layout and bytes of #230 at
// 992eeb84794f0c9667ceb7d5fe6c1c7b33d25725.
const directory = 'specifications/drafts/b23';
const entry = directory + '/knowledge-docs-migrator.mjs';
// 锁定权威挂载目录中核心迁移脚本与基线 Schema 文件的预期 SHA-256 摘要，防止产物篡改或版本漂移。
const pinned = {
  [entry]: '011f86da442e0cebf897857a3a2efeaf97aa5afae4e5c8e069f973a1a09d55b8',
  [directory + '/migration.json']: 'bec2a5b3315df0c2aa5e15dc0d0f6102d84478db7673951f487f1155b6eed893',
  [directory + '/candidate-inputs.json']: 'eb500a86b58da2983248ffa91bea24de24078df2e1f27903ef63b629510d938d',
  'server/database/schema.mjs': '9335ded9fb0293c43e44976d36be79b266851e7082f64939666f95e480c7bd3a',
  'server/database/schema-definition.mjs': '2627ffbd2cc22ee2f798823a675e10454c1b8a59998e3c117875b65d1ecc25a8'
};
// 受支持的账本范围（scope）及其对应的 Schema 目录文件 SHA-256 摘要白名单。
const catalogHashes = {
  'b21-b22': '64d499fb4872b7c75878530a765fce9f01f7bd44e546f9c8a4feea150e74d911',
  'b13-b21-b22': '2f588dfcb99cd43456e9fbb23f8b309709a79721fa6ecac7606b95fe3df9870d'
};

// 校验权威目录下所有固定产物与指定 scope 目录文件的字节哈希，校验通过后再动态导入迁移器入口。
async function loadAuthority(root, scope) {
  const catalogPath = directory + '/knowledge-docs-schema-catalog.' + scope + '.json';
  for (const [name, digest] of Object.entries({ ...pinned, [catalogPath]: catalogHashes[scope] })) {
    const bytes = await readFile(resolve(root, name));
    if (createHash('sha256').update(bytes).digest('hex') !== digest) {
      throw new Error('Invalid B2.3 authority artifact.');
    }
  }
  const module = await import(pathToFileURL(resolve(root, entry)).href);
  const { catalog, assertSchemaReady } = module.loadKnowledgeDocsMigrator(scope);
  return { migrationChecksums: Object.freeze({ ...catalog.migrationChecksums }), assertSchemaReady };
}

// 缓存当前 (root, scope) 对应的加载中/已完成的权威 Promise，避免每次请求重复读盘与哈希计算。
let selected;

// 按环境变量解析并加载 B2.3 迁移权威源：两者皆未设置时返回 null，仅设置其一或值非法时直接报错。
export async function configuredB23Authority() {
  const root = process.env.NEKO_NUXT_B23_AUTHORITY_ROOT;
  const scope = process.env.NEKO_NUXT_B23_LEDGER_SCOPE;
  if (root === undefined && scope === undefined) return null;
  if (!root || !isAbsolute(root) || !scope || !Object.hasOwn(catalogHashes, scope)) {
    throw new Error('Invalid B2.3 authority configuration.');
  }
  if (!selected || selected.root !== root || selected.scope !== scope) {
    const pending = loadAuthority(root, scope);
    selected = { root, scope, pending };
    // 加载失败时清除同一 pending 槽位，允许后续配置修复后重新尝试加载。
    void pending.catch(() => { if (selected?.pending === pending) selected = undefined; });
  }
  return selected.pending;
}

// 预计算本地 schema-definition.mjs 中所有基础迁移步骤的 (id, checksum) 对及其 ID 集合。
const legacyChecksums = planSchema().flatMap(group => group.steps.map(step => [step.id, step.checksum]));
export const legacyMigrationStepIds = new Set(legacyChecksums.map(([id]) => id));

// 加载 B2.3 权威源并验证其校验和映射完整覆盖本地全部迁移步骤，防止跨版本账本不一致。
export async function verifiedB23SchemaAuthority() {
  const authority = await configuredB23Authority();
  if (authority && legacyChecksums.some(([id, checksum]) => authority.migrationChecksums[id] !== checksum)) {
    throw new Error('B2.3 authority does not cover the local migration checksums.');
  }
  return authority;
}
