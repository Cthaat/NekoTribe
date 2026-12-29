import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { compileScript, parse } from '@vue/compiler-sfc';
import { build } from 'esbuild';
import { effectScope, nextTick, proxyRefs, reactive } from 'vue';

async function roomComponent(name) {
  const file = new URL(`../app/components/chat/${name}.vue`, import.meta.url);
  const { descriptor } = parse(readFileSync(file, 'utf8'), { filename: name });
  const { content } = compileScript(descriptor, { id: name });
  const bundle = await build({
    stdin: { contents: content, loader: 'ts' },
    platform: 'node', format: 'esm', bundle: true, write: false,
    plugins: [{ name: 'offline-room', setup(builder) {
      builder.onResolve({ filter: /^file:/ }, args => ({ path: args.path, external: true }));
      builder.onResolve({ filter: /.*/ }, args => ({ path: args.path, namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => {
        const mocks = {
          vue: `export * from ${JSON.stringify(import.meta.resolve('vue'))};
            export const onMounted = () => {}, onBeforeUnmount = () => {};`,
          'vue-sonner': 'export const toast = { info() {} };',
          '@/composables/useMessageArrivals': 'export const useMessageArrivals = () => new Set();',
          '@/composables/useDirectMessageViewport': 'export const useDirectMessageViewport = () => {};',
          '@/services/chat': 'export const mapV2DirectMessage = item => ({ id: item.message_id });'
        };
        return { contents: mocks[path] ?? 'module.exports = {};' };
      });
    } }]
  });
  return (await import('data:text/javascript;base64,' +
    Buffer.from(bundle.outputFiles[0].text).toString('base64'))).default;
}

const channel = await roomComponent('ChatRoomChannelStream');
const direct = await roomComponent('ChatRoomDirectSheet');

function setup(t, component, input) {
  globalThis.useAppLocale = () => ({ t: key => key });
  const props = reactive({ currentUserId: 1, composerRevision: 0, ...input });
  const events = [];
  const scope = effectScope();
  t.after(() => scope.stop());
  const state = scope.run(() => proxyRefs(component.setup(props, {
    expose() {},
    emit: (...args) => events.push(args)
  })));
  return { props, state, events };
}

test('announcement send requires management and a late send cannot clear the next composer reply', async t => {
  const send = Promise.withResolvers();
  const calls = [];
  const { props, state } = setup(t, channel, {
    channel: { type: 'announcement' },
    members: [],
    messages: [],
    canManage: false,
    sendMessage: (...args) => { calls.push(args); return send.promise; }
  });
  assert.equal(await state.handleSend('first'), false);
  assert.deepEqual(calls, []);
  props.canManage = true;
  state.handleReply({ id: 77 });
  const pending = state.handleSend('second');
  assert.deepEqual(calls, [['second', undefined, 77]]);
  props.composerRevision++;
  await nextTick();
  assert.equal(state.replyTo, null);
  state.handleReply({ id: 77 });
  send.resolve(true);
  assert.equal(await pending, false);
  assert.equal(state.replyTo.id, 77);
});

test('direct sheet rejects self, resets on revision and preserves a reopened draft across a late send', async t => {
  const send = Promise.withResolvers();
  const { props, state, events } = setup(t, direct, {
    directMessages: [{ message_id: 4 }],
    sendDirectMessage: () => send.promise
  });
  state.openDirectMessage({ id: 1 });
  assert.deepEqual(events, []);
  state.openDirectMessage({ id: 2 });
  assert.deepEqual(events, [['direct-visibility', true], ['open-direct-message', { id: 2 }]]);
  state.directReplyId = 4;
  const pending = state.submitDirectMessage('hello');
  props.composerRevision++;
  await nextTick();
  assert.deepEqual(events.at(-1), ['direct-visibility', false]);
  assert.equal(state.directReplyId, null);
  assert.equal(state.directMessageTarget, null);
  state.openDirectMessage({ id: 2 });
  state.directReplyId = 4;
  send.resolve(true);
  await pending;
  assert.equal(state.directReplyId, 4);
});
