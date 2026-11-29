import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import sharp from 'sharp';

const require=createRequire(import.meta.url);
const source=await build({stdin:{contents:`export * from './server/storage/media-previews';
export * from './server/storage/multipart-zip'; export * from './server/storage/multipart-s3';`,
  resolveDir:process.cwd(),loader:'ts'},bundle:true,platform:'node',format:'cjs',packages:'external',write:false});
const mod={exports:{}};
new Function('module','exports','require',source.outputFiles[0].text)(mod,mod.exports,require);
const { renderPreviews, uploadKeys, verifyZip, InvalidMedia }=mod.exports;

test('R2 fixed final and quarantine identities in every scope',()=>{
  const id='123e4567-e89b-42d3-a456-426614174000';
  for (const scope of ['public','chat','post']) {
    const stem='b13/v1/42/99/'+id,keys=uploadKeys(42,99,id,scope);
    assert.equal(keys.staging,'temp/'+stem+'/source');
    assert.equal(keys.original,(scope==='public'?'posts':'private/'+scope)+'/'+stem+'/original');
  }
});

test('public black PNG produces the exact 4x3 hash and both JPEG sizes',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'b13-black-'));
  try {
    const png=join(dir,'source.png');
    await sharp({create:{width:1600,height:800,channels:3,background:'black'}}).png().toFile(png);
    const data=await renderPreviews(png,dir);
    assert.equal(data.blurhash,'L00000fQfQfQfQfQfQfQfQfQfQfQ');
    for(const [key,w,h] of [['thumb',320,160],['medium',1280,640]]) {
      const meta=await sharp(data[key]).metadata();
      assert.deepEqual([meta.format,meta.width,meta.height],['jpeg',w,h]);
    }
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('frozen ZIP directory samples allow approved subtypes and reject JAR or truncated directory',async()=>{
  const {cases}=JSON.parse(await readFile(new URL('../specifications/scenarios/media-container-samples.json',import.meta.url),'utf8'));
  const dir=await mkdtemp(join(tmpdir(),'b13-zip-'));
  try {
    for (const sample of cases.filter(v=>['zip','docx','odt','jar'].includes(v.expected.ext))) {
      const path=join(dir,sample.id);
      const bytes=Buffer.from(sample.base64,'base64');
      await writeFile(path,bytes);
      if(sample.expected.ext==='jar') await assert.rejects(verifyZip(path,'zip'),InvalidMedia);
      else await verifyZip(path,sample.expected.ext);
      await writeFile(path,bytes.subarray(0,-2));
      await assert.rejects(verifyZip(path,sample.expected.ext),InvalidMedia);
    }
  } finally {await rm(dir,{recursive:true,force:true});}
});
