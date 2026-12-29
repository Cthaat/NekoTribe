import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { getHeader } from 'h3';
import ts from 'typescript';
import * as receipts from '../server/utils/message-idempotency.ts';

const read = file => readFileSync(new URL('../server/' + file, import.meta.url), 'utf8');
const hash = value => createHash('sha256').update(value).digest('hex');
const raw = '{"content":"hello"}';
const chat = read('services/v2/chat.ts');
const compile = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText;
const service = compile(
  chat.slice(chat.indexOf('async function v2ChatChannelBody('), chat.indexOf('function v2ChatChannelName(')) +
  chat.slice(chat.indexOf('export async function v2CreateChatMessage('), chat.indexOf('type ChatMessageChange ='))
);
const route = compile(read('api/v2/chat/channels/[channel_id]/messages.post.ts'));

function fakeRedis() {
  const entries = new Map();
  return {
    entries,
    async eval(script, count, key, claim, value, ttl) {
      assert.equal(count, 1);
      if (ttl === undefined) {
        assert.match(script, /return ARGV\[1\]/);
        assert.equal(value, 900000);
        if (!entries.has(key)) entries.set(key, claim);
        return entries.get(key);
      }
      assert.match(script, /~= ARGV\[1\]/);
      assert.equal(ttl, 900000);
      if (entries.get(key) !== claim) return 0;
      if (value === '') entries.delete(key);
      else entries.set(key, value);
      return 1;
    }
  };
}

// Run the actual H3 route and transaction body with only I/O and adjacent
// policy/hydration helpers stubbed. Each concurrent caller owns a connection.
function fixture(redis = fakeRedis()) {
  const state = { writes: 0, commits: 0, rollbacks: 0, hints: 0, broadcasts: 0, allowed: true };
  const fail = statusCode => () => { throw Object.assign(new Error('request failed'), {
    statusCode, data: { code: statusCode * 100 + 1 }
  }); };
  const access = async (_, userId, channelId) => {
    if (!state.allowed) fail(403)();
    return { userId, channelId, groupId: 9 };
  };
  const v2 = {
    defineV2Handler: fn => fn, v2RouterParam: event => String(event.channel),
    v2Auth: event => ({ userId: event.user }), v2BadRequest: fail(400), v2Forbidden: fail(403),
    v2Conflict: fail(409), v2ServiceUnavailable: fail(503), v2ServerError: fail(500),
    v2Ok: (data, message) => ({ code: 200, data, message, meta: null }),
    v2NextId: async () => state.writes + 1,
    v2Execute: async (db, sql, binds, autoCommit) => {
      assert.equal(autoCommit, false);
      if (sql.includes('INSERT INTO n_chat_messages')) {
        state.writes++;
        db.binds = binds;
        if (state.insertFails) throw Error('insert rejected');
      }
      return 1;
    }
  };
  const api = {};
  vm.runInNewContext(service, {
    exports: api, Buffer, ...v2, ...receipts,
    readRawBody: event => event.body, parseChannelMessageBody: JSON.parse,
    threadRootFromBody: () => null, channelReadVisibility: async () => null,
    v2LockChatChannelStatus: access, v2RequireChatChannelAccess: access,
    v2AssertCanSend() {}, requirePublishAccess: async () => {},
    v2GetChatMessage: async (db, userId, id) => ({
      message_id: id, channel_id: db.binds.channel_id, group_id: db.binds.group_id,
      author: { user_id: userId }, content: db.binds.content
    }),
    hintAudience: () => state.hints++,
    v2PublishMessageMutation: async () => { state.broadcasts++; }
  });
  const routes = {};
  vm.runInNewContext(route, { exports: routes, require: name => ({
    h3: { getHeader, setResponseHeader() {} },
    '~/server/services/v2/chat': api, '~/server/utils/v2': v2
  })[name] });
  const send = (key, body = raw, user = 42, channel = 7) => routes.default({
    user, channel, body, context: { redis },
    node: { req: { headers: key === undefined ? {} : { 'idempotency-key': key } } }
  }, {
    async commit() {
      if (state.pause) await state.pause;
      state.commits++;
      if (state.unknown) throw Error('lost commit acknowledgement');
    },
    async rollback() { state.rollbacks++; }
  });
  return { state, send, redis };
}

test('concurrent requests and a lost response reuse one committed message and one broadcast', async () => {
  const f = fixture();
  const key = 'client:42.hello-1_a';
  let release;
  f.state.pause = new Promise(resolve => { release = resolve; });
  const first = f.send(key);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.state.writes, 1);
  const retries = Array.from({ length: 8 }, () => f.send(key));
  await assert.rejects(f.send(key, '{"content":"edited"}'), { data: { code: 40901 } });
  assert.equal(f.state.commits, 0);
  assert.equal(f.state.broadcasts, 0);
  release();
  const response = await first;
  for (const retry of await Promise.all(retries)) assert.deepEqual(retry, response);
  const redisKey = 'neko:chat:send:v1:42:7:' + hash(key);
  assert.equal(f.redis.entries.get(redisKey), hash(raw) + ':done:' + JSON.stringify(response.data));
  response.data.content = 'mutated by caller';
  assert.equal((await f.send(key)).data.content, 'hello');
  assert.deepEqual([f.state.writes, f.state.commits, f.state.hints, f.state.broadcasts], [1, 1, 1, 1]);
  f.state.allowed = false;
  await assert.rejects(f.send(key), { statusCode: 403 });
});

test('raw JSON digest detects changed bytes, scope isolates users and channels', async () => {
  const f = fixture();
  const key = 'A'.repeat(128);
  await f.send(key);
  await assert.rejects(f.send(key, raw + ' '), { data: { code: 40901 } });
  await assert.rejects(f.send(key, '{"content":"hello","media_ids":[1]}'), { statusCode: 409 });
  await f.send(key, raw, 43);
  await f.send(key, raw, 42, 8);
  assert.equal(f.state.writes, 3);
  assert.equal(f.redis.entries.size, 3);
});

test('absent key bypasses the store, malformed and duplicate headers cannot write', async () => {
  const f = fixture({ eval: async () => { throw Error('unavailable'); } });
  for (const invalid of ['', 'a'.repeat(129), 'two words', 'foo/bar', '键', ['x', 'x'], 'a,b']) {
    await assert.rejects(f.send(invalid), { data: { code: 40001 } });
  }
  await assert.rejects(f.send('k', '{"content":"x","client_message_id":"other"}'), { statusCode: 400 });
  await assert.rejects(f.send('k'), { statusCode: 503 });
  assert.equal(f.state.writes, 0);
  await f.send(undefined);
  await f.send(undefined);
  assert.equal(f.state.writes, 2);
});

test('rolled back writes release their claim, unknown commit outcomes stay fenced', async () => {
  const f = fixture();
  f.state.insertFails = true;
  await assert.rejects(f.send('retry'), /insert rejected/);
  assert.equal(f.redis.entries.size, 0);
  assert.equal(f.state.rollbacks, 1);
  f.state.insertFails = false;
  await f.send('retry');
  f.state.unknown = true;
  await assert.rejects(f.send('ambiguous'), { statusCode: 503 });
  assert.match(f.redis.entries.get('neko:chat:send:v1:42:7:' + hash('ambiguous')), /:pending:/);
  assert.equal(f.state.broadcasts, 1);
});

test('memory TTL never permits a stale owner to replace the next receipt', async () => {
  let time = 0;
  const store = receipts.memoryMessageStore(() => time);
  const begin = () => receipts.reserveMessage(42, 7, 'test', raw, store);
  const first = await begin();
  time = 900000;
  const second = await begin();
  await assert.rejects(first.finish(), /unavailable/);
  const message = { message_id: 5, channel_id: 7, author: { user_id: 42 } };
  await second.finish(message);
  assert.deepEqual(await begin(), { kind: 'replay', message });
  time += 900000;
  assert.equal((await begin()).kind, 'owner');
});

test('Go-compatible receipts replay only inside their authenticated scope', async () => {
  const f = fixture();
  const key = 'neko:chat:send:v1:42:7:' + hash('go');
  const message = { message_id: 12, channel_id: 7, group_id: 9, author: { user_id: 42 } };
  f.redis.entries.set(key, hash(raw) + ':done:' + JSON.stringify(message));
  assert.deepEqual((await f.send('go')).data, message);
  for (const value of ['invalid', hash(raw) + ':done:null', hash(raw) + ':done:' + JSON.stringify({ ...message, channel_id: 9 })]) {
    f.redis.entries.set(key, value);
    await assert.rejects(f.send('go'), { statusCode: 503 });
  }
  assert.equal(f.state.writes, 0);
  assert.equal(f.state.broadcasts, 0);
});
