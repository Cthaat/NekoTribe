import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

const output=await build({entryPoints:['server/storage/providers/s3-request.ts'],bundle:true,platform:'node',format:'esm',write:false});
const {presignPart}=await import('data:text/javascript;base64,'+Buffer.from(output.outputFiles[0].contents).toString('base64'));

test('presigned part matches the public R2 vector and binds length and number',()=>{
  const cfg={endpoint:new URL('https://objects.example.invalid:9443'),bucket:'fixtures',region:'us-east-1',
    accessKey:'fixture',secretKey:'fixture',sessionToken:'demo+/='};
  const sign=(n,len)=>new URL(presignPart(cfg,'staging/part A','a+/=',n,len,'20260102T030405Z',900));
  const signed=sign(2,1);
  assert.equal(signed.pathname,'/fixtures/staging/part%20A');
  assert.equal(signed.searchParams.get('X-Amz-SignedHeaders'),'content-length;host');
  assert.equal(signed.searchParams.get('X-Amz-Security-Token'),'demo+/=');
  const signature=signed.searchParams.get('X-Amz-Signature');
  assert.equal(signature,'6b57c1fb01708be162691c2c22f3054435e38df0be44af8974a59379d58bc6b0');
  assert.notEqual(sign(1,1).searchParams.get('X-Amz-Signature'),signature);
  assert.notEqual(sign(2,2).searchParams.get('X-Amz-Signature'),signature);
});
