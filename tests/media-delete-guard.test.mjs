import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {build} from 'esbuild';

const output=await build({entryPoints:['server/storage/ordinary-delete-guard.ts'],bundle:true,
  platform:'node',format:'cjs',packages:'external',write:false});
const mod={exports:{}};
new Function('module','exports','require',output.outputFiles[0].text)(mod,mod.exports,createRequire(import.meta.url));
const {reserveObject,deleteIfOwned,identity}=mod.exports;

test('unversioned sentinel cannot authorize a version-specific delete',()=>{
  assert.equal(identity('s3','s3-version','null'),null);
  assert.equal(identity('local','s3-version','v-1'),null);
  assert.equal(identity('s3','fenced-sha256','etag'),null);
});

test('local IPC binds historical proof, verified absence and audit witness to the request',async()=>{
  const root=await mkdtemp(join(tmpdir(),'b13-guard-'));
  const socket=process.platform==='win32'?'\\\\.\\pipe\\b13-guard-'+randomUUID():join(root,'guard.sock');
  const env={STORAGE_TYPE:'local',STORAGE_LOCAL_STORE_ID:'local.1',STORAGE_PATH:root,NEKO_MEDIA_DELETE_GUARD_SOCKET:socket};
  const saved=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  const tuple={media_id:9,owner_id:42,store_kind:'local',store_id:'local.1',object_role:'original',object_key:'posts/images/42/a.png'};
  const requests=[];
  const guard=createServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req) chunks.push(chunk);
    const r=JSON.parse(Buffer.concat(chunks).toString());
    requests.push(r);
    const result=r.op==='reserve'?{result:'proven',identity_kind:'fenced-sha256',identity_value:'0'.repeat(64)}:
      {result:'already-absent',lease_epoch:r.lease_epoch};
    res.end(JSON.stringify({...result,request_id:r.request_id,witness:'offline-fixture'}));
  });
  try {
    Object.assign(process.env,env);
    await new Promise((resolve,reject)=>{guard.once('error',reject);guard.listen(socket,resolve);});
    const historicalUrl='https://old-cdn.example.test/uploads/'+tuple.object_key;
    const proof=await reserveObject(tuple,historicalUrl);
    assert.equal(await deleteIfOwned(tuple,proof,7),'done');
    for(const r of requests){
      for(const [k,v] of Object.entries(tuple)) assert.equal(r[k],v);
      assert.ok(r.namespace.root);
    }
    assert.deepEqual(requests.map(r=>r.op),['reserve','delete-if-owned']);
    assert.equal(requests[0].historical_url,historicalUrl);
    assert.equal(requests[1].historical_url,undefined);
    process.env.STORAGE_LOCAL_STORE_ID='other-volume';
    await assert.rejects(reserveObject(tuple),{statusCode:503});
    assert.equal(requests.length,2);
  } finally {
    await new Promise(resolve=>guard.close(resolve));
    for(const [k,v] of Object.entries(saved)) {
      if(v===undefined) delete process.env[k]; else process.env[k]=v;
    }
    await rm(root,{recursive:true,force:true});
  }
});
