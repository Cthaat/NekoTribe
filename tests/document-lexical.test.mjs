import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import spec from '../specifications/requirements/group-document-lexical-v1.json' with {type:'json'};
import { lexicalQuery, lexicalStatement } from '../scripts/knowledge-index/document-lexical.mjs';
import { offline, rank } from '../scripts/knowledge-evaluation/lexical-offline.mjs';

test('shared lexical vectors, byte budget and empty terms fail closed', () => {
  for (const {query,tokens} of spec.vectors) assert.deepEqual(lexicalQuery(query)?.tokens ?? [],tokens);
  for (const text of ['\ud800','abc\n','a'.repeat(257),'???','请问是否']) {
    assert.equal(lexicalStatement('authorized',text,5),null);
  }
  for (const limit of [-1,0,21,NaN,1.2]) assert.equal(lexicalStatement('authorized','abc',limit),null);
  assert.equal(lexicalQuery('a'.repeat(256)).tokens.length,1);
});

test('one authorized subquery with literal bind parameters before ranking and limiting', async () => {
  const file = await readFile(new URL('../server/services/ai/knowledge-document-source.ts',import.meta.url),'utf8');
  const base = file.split('const base = `')[1].split('`')[0];
  assert.ok(file.includes('lexicalStatement(base, term, limit)'));
  const input = "x%'_ :evil --";
  const {sql,binds} = lexicalStatement(base,input,5);
  assert.deepEqual(binds,{full_phrase:input,row_limit:5,k0:'x',k1:'evil'});
  assert.ok(!sql.includes(':evil') && !sql.includes(input) && !sql.includes('#'));
  for (const part of ['g.is_active=1 AND g.is_deleted=0', "m.user_id=:viewer AND m.status='active'",
    "u.user_id=m.user_id AND u.is_active=1 AND u.status='active'",'d.group_id=:group_id',
    'DBMS_LOB.GETLENGTH(d.content) BETWEEN 1 AND 65536','THEN 49 ELSE',
    'WHERE lexical_score>0 ORDER BY lexical_score DESC, doc_id DESC FETCH FIRST :row_limit ROWS ONLY']) {
    assert.ok(sql.includes(part), part);
  }
  assert.equal(sql.match(/THEN 3 ELSE/g).length,2);
  assert.equal(sql.match(/THEN 1 ELSE/g).length,2);
});

test('exact phrase dominates title, body counts unique terms, ties use descending id', () => {
  const doc = (id,title,content) => ({id,revision:1,title,content});
  const docs = [doc('D01','other','red blue'),doc('D02','blue red','other'),
    doc('D03','other','blue blue'),doc('D04','other','red')];
  assert.deepEqual(rank(docs,'red blue',4).map(x => [x.id,x.score]),[[1,51],[2,6],[4,1],[3,1]]);
  assert.deepEqual(rank(docs,'absent',5),[]);
  assert.equal(rank(docs,'RED blue',1)[0].id,1);
});

test('60 frozen questions use only current same-group synthetic documents', async () => {
  const {groups,rows} = await offline();
  assert.equal(rows.length,60);
  assert.equal(groups.all.leaks,0);
  assert.equal(groups.access.denied,5);
  assert.equal(groups.unanswerable.hitAt5.value,null);
  assert.ok(groups.direct.hitAt5.value >= 0.75);
  for (const row of rows.slice(45,50)) assert.deepEqual(row.hits,[]);
  assert.ok(rows[0].hits.includes('D01@1'));
  assert.ok(rows[59].hits.every(x => !x.startsWith('D01@')));
});
