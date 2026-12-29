import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import {
  ChatForwardSourceState as state, chatForwardForDisplay, evaluateChatForward,
} from '../server/services/chat/forward-policy.ts';

// Mirror internal/server/chat_forward_policy_test.go at 6b06d8dc4fb02a6b1fef67cc8184626039bf2b42.
// Keep the fixtures local so the Nuxt tests also run in a shallow checkout.
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const channel = channelId => ({ channelId });
const direct = conversationId => ({ conversationId });

function fixture() {
  return {
    request: { senderId: 61, sourceMessageId: 512, source: channel(31), target: channel(32) },
    sourceGroupId: 71, targetGroupId: 71, state: state.visible,
    sourceMember: true, canRead: true, readRevoked: false, targetMember: true, canSend: true,
    senderBlocksPeer: false, peerBlocksSender: false, targetAudienceCanReadSource: true,
    depth: 0, payload: Buffer.from('private group name, member identity, attachment token'),
  };
}

const evaluate = snapshot => evaluateChatForward(snapshot.request, () => snapshot);
const messages = {
  40001: '转发参数错误',
  40301: '无权向该会话发送消息',
  40401: '聊天消息不存在',
  50301: '服务暂不可用，请稍后重试。',
};

function denied(result, code, message = messages[code]) {
  assert.equal(result.status, Math.trunc(code / 100));
  assert.equal(result.depth, 0);
  assert.equal(JSON.stringify(result), JSON.stringify({ code, message, data: null }));
}

function allowed(result, reference, depth = 1, sourceMessageId = 512) {
  assert.equal(result.status, 200);
  assert.equal(result.depth, depth);
  const id = result.data.copy_id;
  assert.match(id, uuidV4);
  const data = reference ? { copy_id: id, source_message_id: sourceMessageId } : { copy_id: id };
  assert.deepEqual(result.data, data);
  assert.equal(JSON.stringify(result), JSON.stringify({ code: 200, message: 'ok', data }));
  assert.deepEqual({ ...result }, { code: 200, message: 'ok', data });
}

beforeEach(t => {
  const old = process.env.NEKO_CHAT_FORWARD_ENABLE;
  process.env.NEKO_CHAT_FORWARD_ENABLE = '1';
  t.after(() => {
    if (old === undefined) delete process.env.NEKO_CHAT_FORWARD_ENABLE;
    else process.env.NEKO_CHAT_FORWARD_ENABLE = old;
  });
});

test('TestChatForwardDisabled: only literal 1 enables lookup, even invalid input stays reserved', async () => {
  let calls = 0;
  for (const flag of [undefined, '', '0', 'true', 'yes', ' 1', '1 ']) {
    if (flag === undefined) delete process.env.NEKO_CHAT_FORWARD_ENABLE;
    else process.env.NEKO_CHAT_FORWARD_ENABLE = flag;
    for (const request of [fixture().request, null]) {
      denied(await evaluateChatForward(request, () => { calls++; }), 40001, 'forward_from_message_id 暂不支持');
    }
  }
  assert.equal(calls, 0);
});

test('TestChatForwardAudience: reference only for the same endpoint or an authorized same-group audience', async () => {
  for (const [name, source, target, sourceGroupId, targetGroupId, audience, reference] of [
    ['same channel', channel(31), channel(31), 71, 71, false, true],
    ['same group authorized', channel(31), channel(32), 71, 71, true, true],
    ['same group restricted channel', channel(31), channel(32), 71, 71, false, false],
    ['other group', channel(31), channel(32), 71, 72, true, false],
    ['private group to direct', channel(31), direct(31), 71, 0, true, false],
    ['direct to group', direct(32), channel(32), 0, 71, true, false],
    ['distinct direct conversations', direct(31), direct(32), 0, 0, true, false],
    ['same direct conversation', direct(31), { channelId: 0, ...direct(31) }, 0, 0, false, true],
  ]) {
    const s = fixture();
    Object.assign(s.request, { source, target });
    Object.assign(s, { sourceGroupId, targetGroupId, targetAudienceCanReadSource: audience,
      groupName: 'private', author: { name: 'private' }, attachment: { token: 'private' } });
    const result = await evaluate(s);
    assert.equal(result.code, 200, name);
    allowed(result, reference);
    assert.deepEqual(chatForwardForDisplay({ ...result.data, payload: s.payload, groupName: s.groupName }, state.visible), result.data);
  }
});

test('TestChatForwardAccess: hidden sources and either block direction are indistinguishable from no row', async () => {
  const missing = await evaluateChatForward(fixture().request, () => null);
  denied(missing, 40401);
  for (const changes of [
    { sourceMember: false }, { canRead: false }, { readRevoked: true }, { senderBlocksPeer: true },
    { peerBlocksSender: true }, { state: state.deleted }, { state: state.recalled }, { state: 0 },
    { state: state.deleted, canSend: false, depth: 99 }, { canRead: 'true' }, { peerBlocksSender: undefined },
  ]) {
    const result = await evaluate({ ...fixture(), ...changes });
    denied(result, 40401);
    assert.deepEqual(result, missing);
  }
  for (const changes of [{ targetMember: false }, { canSend: false }, { canSend: false, targetGroupId: 0 }]) {
    denied(await evaluate({ ...fixture(), ...changes }), 40301);
  }
});

test('TestChatForwardDeletedPlaceholder: a visible copy loses all IDs permanently when its source disappears', async () => {
  for (const group of [71, 72]) {
    const { data } = await evaluate({ ...fixture(), targetGroupId: group });
    assert.deepEqual(chatForwardForDisplay(data, state.visible), data);
    for (const visibility of [state.deleted, state.recalled, 0, undefined]) {
      const hidden = chatForwardForDisplay(data, visibility);
      assert.equal(JSON.stringify(hidden), '{"source_deleted":true}');
      assert.deepEqual(chatForwardForDisplay(hidden, state.visible), hidden);
    }
  }
});

test('TestChatForwardBounds: UTF-8 bytes, depth and exact safe integer endpoint IDs', async () => {
  const text = '🐈'.repeat(1000);
  const boundary = Buffer.from(text);
  for (const payload of [boundary, text, new Uint8Array(), '', 'a'.repeat(4000)]) {
    allowed(await evaluate({ ...fixture(), depth: 2, payload }), true, 3);
  }
  for (const depth of [-1, 3, 4, 0.5, NaN, '1']) denied(await evaluate({ ...fixture(), depth }), 40001);
  for (const payload of [text + 'x', Buffer.concat([boundary, Buffer.from('x')]), Buffer.of(255),
    Uint8Array.of(0xe2, 0x82), '\ud800', null]) {
    denied(await evaluate({ ...fixture(), payload }), 40001);
  }
  const s = fixture();
  s.request.sourceMessageId = Number.MAX_SAFE_INTEGER;
  allowed(await evaluate(s), true, 1, Number.MAX_SAFE_INTEGER);
  let calls = 0;
  for (const invalid of [
    { sourceMessageId: Number.MAX_SAFE_INTEGER + 1 }, { target: { channelId: 32, conversationId: 2 } },
    { source: {} }, { senderId: 0 }, { source: channel(-1) }, { target: direct(1.5) },
    { target: direct(Number.MAX_SAFE_INTEGER + 1) }, { senderId: '61' }, { source: null },
  ]) {
    denied(await evaluateChatForward({ ...s.request, ...invalid }, () => { calls++; }), 40001);
  }
  assert.equal(calls, 0);
});

test('TestChatForwardLookupFailsClosed: errors and mismatched identities or groups return generic 503', async () => {
  const { request } = fixture();
  denied(await evaluateChatForward(request, null), 50301);
  denied(await evaluateChatForward(request, async () => { throw new Error('sensitive lookup'); }), 50301);
  for (const changes of [
    { senderId: 62 }, { sourceMessageId: 513 }, { source: channel(32) }, { target: channel(33) },
    { target: direct(32) }, { target: { channelId: 32, conversationId: 1 } },
  ]) {
    const wrong = { ...fixture(), request: { ...request, ...changes }, state: state.deleted };
    denied(await evaluateChatForward(request, () => wrong), 50301);
  }
  for (const changes of [
    { sourceGroupId: 0 }, { targetGroupId: -1 }, { targetGroupId: Number.MAX_SAFE_INTEGER + 1 },
    { request: { ...request, source: direct(31) } },
    { request: { ...request, target: direct(32) } },
    { request: { ...request, target: channel(31) }, targetGroupId: 72 },
  ]) denied(await evaluate({ ...fixture(), ...changes }), 50301);
});

test('cancellation before or during lookup fails closed, including Go no-row precedence', async () => {
  const snapshot = fixture();
  let calls = 0;
  const read = () => { calls++; return snapshot; };
  denied(await evaluateChatForward(snapshot.request, read, AbortSignal.abort()), 50301);
  assert.equal(calls, 0);
  for (const result of [snapshot, null]) {
    const controller = new AbortController();
    const decision = await evaluateChatForward(snapshot.request, async (_, signal) => {
      assert.equal(signal, controller.signal);
      controller.abort();
      return result;
    }, controller.signal);
    denied(decision, result === null ? 40401 : 50301);
  }
});

test('the authenticated request is isolated from mutation, and only server ancestry and audience count', async () => {
  const original = fixture().request;
  const request = { ...original, depth: 0, targetAudienceCanReadSource: true, payload: 'sensitive' };
  const result = await evaluateChatForward(request, async bound => {
    assert.deepEqual(bound, fixture().request);
    assert.ok(Object.isFrozen(bound) && Object.isFrozen(bound.target));
    request.target.channelId = 31;
    request.sourceMessageId = 999;
    await Promise.resolve();
    return { ...fixture(), request: bound, depth: 1, targetAudienceCanReadSource: false };
  });
  allowed(result, false, 2);
});

test('TestChatForwardConcurrentCopies: 32 simultaneous external forwards produce distinct opaque IDs', async () => {
  const snapshot = { ...fixture(), targetGroupId: 72 };
  const results = await Promise.all(Array.from({ length: 32 }, () => evaluate(snapshot)));
  const ids = new Set();
  for (const result of results) {
    allowed(result, false);
    ids.add(result.data.copy_id);
  }
  assert.equal(ids.size, 32);
});
