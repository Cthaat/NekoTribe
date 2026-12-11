import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { planSchema } from './schema.mjs';

// The read-only mount preserves the layout and bytes of #230 at
// 992eeb84794f0c9667ceb7d5fe6c1c7b33d25725.
const directory = 'specifications/drafts/b23';
const entry = directory + '/knowledge-docs-migrator.mjs';
const pinned = {
  [entry]: '011f86da442e0cebf897857a3a2efeaf97aa5afae4e5c8e069f973a1a09d55b8',
  [directory + '/migration.json']: 'bec2a5b3315df0c2aa5e15dc0d0f6102d84478db7673951f487f1155b6eed893',
  [directory + '/candidate-inputs.json']: 'eb500a86b58da2983248ffa91bea24de24078df2e1f27903ef63b629510d938d',
  'server/database/schema.mjs': '9335ded9fb0293c43e44976d36be79b266851e7082f64939666f95e480c7bd3a',
  'server/database/schema-definition.mjs': '2627ffbd2cc22ee2f798823a675e10454c1b8a59998e3c117875b65d1ecc25a8'
};
const catalogHashes = {
  'b21-b22': '64d499fb4872b7c75878530a765fce9f01f7bd44e546f9c8a4feea150e74d911',
  'b13-b21-b22': '2f588dfcb99cd43456e9fbb23f8b309709a79721fa6ecac7606b95fe3df9870d'
};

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

let selected;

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
    void pending.catch(() => { if (selected?.pending === pending) selected = undefined; });
  }
  return selected.pending;
}

const legacyChecksums = planSchema().flatMap(group => group.steps.map(step => [step.id, step.checksum]));
export const legacyMigrationStepIds = new Set(legacyChecksums.map(([id]) => id));

export async function verifiedB23SchemaAuthority() {
  const authority = await configuredB23Authority();
  if (authority && legacyChecksums.some(([id, checksum]) => authority.migrationChecksums[id] !== checksum)) {
    throw new Error('B2.3 authority does not cover the local migration checksums.');
  }
  return authority;
}
