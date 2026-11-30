import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const [artifact, authority] = process.argv.slice(2).map(name=>resolve(name));
if (!artifact || !authority) throw Error('Usage: node verify-b23-nuxt-package.mjs PACKAGE AUTHORITY_230');
const packed = name => pathToFileURL(resolve(artifact,name)).href;

const files = [
  'scripts/migrate-db.mjs',
  'server/database/schema.mjs',
  'server/database/schema-definition.mjs',
  'server/database/b23-authority.mjs'
];
const {verifyNuxt} = await import(packed('scripts/package-nuxt.mjs'));
const manifest = await verifyNuxt(artifact);
assert.equal(manifest.version,8);
for (const file of files) {
  assert(lstatSync(resolve(artifact,file)).isFile(),file);
  assert.match(manifest.files[file],/^[a-f0-9]{64}$/,file);
}

delete process.env.NEKO_NUXT_B23_AUTHORITY_ROOT;
delete process.env.NEKO_NUXT_B23_LEDGER_SCOPE;
const {verifiedB23SchemaAuthority} = await import(packed('server/database/schema.mjs'));
assert.equal(await verifiedB23SchemaAuthority(),null);
function plan() {
  const text = execFileSync(process.execPath,['scripts/migrate-db.mjs','--plan'],{
    cwd:artifact,env:process.env,encoding:'utf8'
  });
  const document = JSON.parse(text);
  assert.equal(document.mode,'offline-plan');
  return document.plan;
}
const baseline = plan();
const steps = baseline.flatMap(item=>item.steps);
assert.equal(steps.length,64);
assert.equal(new Set(steps.map(item=>item.id)).size,steps.length);

const combinations = [];
process.env.NEKO_NUXT_B23_AUTHORITY_ROOT = authority;
for (const [scope,count] of [['b21-b22',83],['b13-b21-b22',92]]) {
  process.env.NEKO_NUXT_B23_LEDGER_SCOPE = scope;
  const selected = await verifiedB23SchemaAuthority();
  assert.equal(Object.keys(selected.migrationChecksums).length,count);
  assert(steps.every(({id,checksum})=>selected.migrationChecksums[id]===checksum));
  assert.deepEqual(plan(),baseline);
  combinations.push({scope,entries:count,preserved:steps.length});
}

console.log(JSON.stringify({manifestVersion:manifest.version, files, defaultPlan:steps.length, combinations},null,2));
