import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHmac } from 'node:crypto';
import { readParams, displayTerm, fold, pageLimit, encodeCursor, searchPosition, historyPosition,
  loadCursorKey, InvalidSearchInput } from '../server/services/v2/global-search/protocol.ts';

test('only a canonical, dedicated 32-byte key activates search cursors', () => {
  const bytes = Buffer.from(Array.from({length:32}, (_, i) => i));
  assert.deepEqual(loadCursorKey(bytes.toString('base64url')), bytes);
  for (const raw of [undefined, bytes.toString('base64'), Buffer.alloc(31).toString('base64url'),
    Buffer.alloc(33).toString('base64url'), '*'.repeat(43)]) assert.throws(() => loadCursorKey(raw));
});

test('strict query decoding keeps wildcards literal and counts Unicode scalars', () => {
  assert.equal(fold(displayTerm('  Cafe\u0301\u0085')), 'café');
  assert.equal(displayTerm('🐈'.repeat(100)).length, 200);
  assert.throws(() => displayTerm('🐈'.repeat(101)), InvalidSearchInput);
  assert.equal(readParams('/?q=%25_%5C',['q']).get('q'), '%_\\');
  for (const raw of ['q=%FF','q=%','q=a&%71=b','q=cat&user_id=9','q='])
    assert.throws(() => readParams('/?'+raw,['q']), InvalidSearchInput);
  for (const limit of ['0','51','1.5','1e1']) assert.throws(() => pageLimit(new Map([['limit',limit]])));
});

test('authenticate exact encoded bytes and bind resource, viewer, query, type and limit', () => {
  const key = Buffer.from(Array.from({length:32}, (_, i) => i));
  const binding = ['search','guest','café<&','all',2];
  const position = ['posts',0,'10'];
  const token = encodeCursor(key,binding,position);
  assert.deepEqual(searchPosition(key,token,binding),position);
  const json = JSON.stringify([1,...binding,position]).replace('<', '\\u003c').replace('&','\\u0026');
  const body = Buffer.from(json).toString('base64url');
  const escaped = body + '.' + createHmac('sha256',key).update(body).digest('base64url');
  assert.notEqual(escaped,token);
  assert.deepEqual(searchPosition(key,escaped,binding),position);
  for (const [index, value] of ['history','42','other','users',1].entries()) {
    const wrong = [...binding]; wrong[index] = value;
    assert.throws(() => searchPosition(key,token,wrong), InvalidSearchInput);
  }
  const history = ['history','42','','all',1];
  const h = ['2026-11-28T12:00:00.123456Z','猫'];
  assert.deepEqual(historyPosition(key,encodeCursor(key,history,h),history),h);
});
