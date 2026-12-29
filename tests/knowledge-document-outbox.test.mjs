import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { documentVersion } from '../scripts/knowledge-index/group-doc-contract.mjs';

// Exercise the real document handlers against a single transaction boundary.
const stubs = new Map([
  ['h3', `export const defineEventHandler=f=>f,getHeader=()=>'application/json',getRequestURL=e=>e.url,
    getRouterParam=(_,k)=>k==='id'?'7':'9',setResponseHeader=()=>{},isError=e=>!!e.statusCode;`],
  ['oracledb', 'export default {OUT_FORMAT_OBJECT:4002,CLOB:2017};'],
  ['~/server/database/readiness', 'export const requireGroupKnowledgeDocsSchema=()=>{};'],
  ['~/server/services/ai/knowledge-search-body', 'export const hasTooManyAiBodyMembers=()=>false;'],
  ['~/server/utils/auth-entry-errors', 'export const v2ServiceUnavailable=()=>{throw Error("unavailable")};'],
  ['~/server/utils/auth-session', 'export const readActiveSession=()=>true;'],
  ['~/server/utils/b23-http', 'export const sendB23Error=(_,path,e)=>{throw e};'],
  ['~/server/utils/bounded-body', 'export const readBoundedBody=req=>Buffer.from(JSON.stringify(req));'],
  ['~/server/utils/translation-draft', 'export const groupDocsDraftEnabled=()=>true,groupDocsDraftPath="",groupDocDraftPath="";'],
  ['~/server/utils/v2', `export const v2Auth=()=>({userId:1,sessionId:'s',jti:'j',type:'access'}),
    v2Connection=async e=>e.db,v2NextId=()=>9,v2Ok=data=>({data}),v2One=(db,sql)=>db.one(sql),
    v2BadRequest=()=>{throw Error('bad input')},v2Forbidden=v2BadRequest,v2Unauthorized=v2BadRequest,
    v2NotFound=v2BadRequest,v2Conflict=()=>{throw Object.assign(Error('conflict'),{statusCode:409})};`]
]);
const result = await build({
  entryPoints: [fileURLToPath(new URL('../server/services/v2/group-knowledge-docs.ts', import.meta.url))],
  platform: 'node', bundle: true, write: false, format: 'esm',
  plugins: [{name: 'document-boundary', setup(builder) {
    builder.onResolve({ filter: /.*/ }, ({path}) => stubs.has(path) ? {path,namespace:'stub'} : undefined);
    builder.onLoad({ filter: /.*/, namespace:'stub' }, ({path}) => ({contents:stubs.get(path)}));
  }}]
});
const { groupKnowledgeDocsHandler } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));

function fixture(operation, fail) {
  const actions = [];
  const doc = { DOC_ID:9, GROUP_ID:7, REVISION:1, TITLE:'旧标题', CONTENT:'第一行\n🐈', CREATED_AT:'utc', UPDATED_AT:'utc' };
  const db = {
    one(sql) {
      if (sql.includes(' AS stamp')) return { STAMP:'utc' };
      if (sql.startsWith('SELECT revision')) return { REVISION:1 };
      return { IS_ACTIVE:1, IS_DELETED:0, OWNER_ID:1, STATUS:'active', ROLE:'owner', PRIVACY:'public' };
    },
    async execute(sql, binds, opts) {
      assert.equal(opts.autoCommit, false);
      if (sql.startsWith('SELECT')) return { rows:[doc] };
      if (sql.includes('n_knowledge_index_outbox')) {
        actions.push(binds);
        return { rowsAffected: fail ? 0 : 1 };
      }
      if (sql.startsWith('INSERT')) Object.assign(doc, { TITLE:binds.title, CONTENT:binds.content.val });
      if (sql.startsWith('UPDATE')) Object.assign(doc, { TITLE:binds.title, REVISION:2 });
      actions.push(sql.split(' ')[0]);
      return { rowsAffected:1 };
    },
    commit() { actions.push('commit'); }, rollback() { actions.push('rollback'); }, close() { actions.push('close'); }
  };
  const req = operation === 'create' ? {title:'新建',content:'正文🐾'} : {title:'修订',revision:1};
  const event = { db, node:{req}, url:new URL('https://example.org/' + (operation === 'remove' ? '?revision=1' : '')) };
  return { actions, event, doc };
}

for (const [operation, action] of [['create','INSERT'],['update','UPDATE'],['remove','DELETE']]) {
  test(`${operation} uses the stored version and commits document and event together`, async () => {
    const { event, actions, doc } = fixture(operation, false);
    await groupKnowledgeDocsHandler(operation)(event);
    assert.deepEqual(actions, [action, actions[1], 'commit', 'close']);
    const { event_id, ...payload } = actions[1];
    assert.match(event_id, /^[a-f0-9]{32}$/);
    assert.deepEqual(payload, { group_id:7, doc_id:9, revision:doc.REVISION,
      operation: operation === 'remove' ? 'delete' : 'upsert',
      version_digest: documentVersion(7,9,doc.REVISION,doc.TITLE,doc.CONTENT) });
  });
  test(`${operation} rolls back if the outbox insert is lost`, async () => {
    const { event, actions } = fixture(operation, true);
    await assert.rejects(groupKnowledgeDocsHandler(operation)(event), /unavailable/);
    assert.deepEqual(actions, [action, actions[1], 'rollback', 'close']);
  });
}

test('a revision conflict emits no event', async () => {
  const { event, actions } = fixture('update', false);
  event.node.req.revision = 2;
  await assert.rejects(groupKnowledgeDocsHandler('update')(event), /conflict/);
  assert.deepEqual(actions, ['rollback', 'close']);
});
