import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextTick } from 'vue';
import { channelFixture } from './helpers/chat-page.mjs';

const settle = () => new Promise(resolve => setImmediate(resolve));
const conversation = (unread = 5) => ({ conversation_id: 8, unread_count: unread });
const receipt = (id, count) => ({
  conversation_id: 8, last_read_message_id: id, participant_last_read_message_id: id,
  unread_count: count
});

function subscribe(t, page, fixture) {
  const sent = [];
  const socket = fixture.realtime;
  let receive;
  socket.send = frame => { sent.push(frame); return true; };
  socket.subscribe = callback => {
    receive = callback;
    return () => { receive = null; };
  };
  page.chatRealtime.subscribeChat();
  t.after(() => page.chatRealtime.unsubscribeChat());
  return { sent, emit: frame => receive(frame), subscribed: () => receive !== null };
}

test('useChatRealtime joins again after transport loss and accepts only the current room acknowledgement', async t => {
  const { page, state, fixture } = channelFixture(t);
  const { sent, emit, subscribed } = subscribe(t, page, fixture);
  const loads = [];
  fixture.listMessages = async id => { loads.push(id); return { items: [] }; };
  fixture.realtime.serverReady.value = true;
  state.activeChannel = { id: 9 };
  fixture.realtime.serverReady.value = false;
  fixture.realtime.serverReady.value = true;
  const ready = (id, room) => emit({
    type: 'system_notification', data: { code: 'chat_channel_ready', channel_id: id, room }
  });
  ready(7, 'chat:channel:7');
  ready(9, 'chat:channel:7');
  assert.deepEqual(loads, []);
  ready(9, 'chat:channel:9');
  await settle();
  assert.deepEqual(loads, [9]);
  page.chatRealtime.unsubscribeChat();
  assert.equal(subscribed(), false);
  assert.deepEqual(sent.map(({ type, data }) => [type, data.channelId]), [
    ['chat_join_channel', 7], ['chat_leave_channel', 7], ['chat_join_channel', 9],
    ['chat_join_channel', 9], ['chat_leave_channel', 9]
  ]);
});

test('useChatRealtime recovery refreshes list, channel, open DM history and receipt without losing older rows', async t => {
  const { state, fixture } = channelFixture(t);
  state.directConversationId = 8;
  state.directMessages = [{ message_id: 1 }, { message_id: 2 }];
  await settle();
  const requests = [];
  fixture.listConversations = async query => {
    requests.push(['list', query]);
    return { items: [conversation()], meta: { page: 1 } };
  };
  fixture.listMessages = async id => { requests.push(['channel', id]); return { items: [] }; };
  fixture.listDirect = async (id, query) => {
    requests.push(['direct', id, query]);
    return { items: [{ message_id: 2, content: 'updated' }], meta: { page: 1 } };
  };
  fixture.getRead = async id => { requests.push(['read', id]); return receipt(2, 0); };
  fixture.realtime.recoveryRevision.value++;
  await nextTick();
  assert.equal(state.isLoadingDirectMessages, false);
  await settle();
  assert.deepEqual(requests, [
    ['list', { page: 1, page_size: 20 }], ['channel', 7],
    ['direct', 8, { page: 1, page_size: 20, mark_read: false }], ['read', 8]
  ]);
  assert.deepEqual(state.directMessages, [{ message_id: 1 }, { message_id: 2, content: 'updated' }]);
  assert.equal(state.directConversations[0].unread_count, 0);
});

test('useChatUnreadReconcile merges visible channel cursors and ignores a receipt overtaken by a newer message', async t => {
  const { page, state, fixture } = channelFixture(t);
  const { emit } = subscribe(t, page, fixture);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  globalThis.document = { visibilityState: 'visible' };
  t.after(() => { delete globalThis.document; });
  state.isMobileNavigationOpen = false;
  state.channelCategories = [{ channels: [{ id: 7, unreadCount: 3 }] }];
  const writes = [];
  fixture.setRead = (channel, cursor) => new Promise(resolve => writes.push({ channel, cursor, resolve }));
  const message = id => emit({ type: 'chat_message', data: {
    channel_id: 7, message: { channel_id: 7, message_id: id, author: { user_id: 43 }, content: 'hello' }
  } });
  message(10);
  message(11);
  message(11);
  t.mock.timers.tick(250);
  assert.deepEqual(writes.map(w => [w.channel, w.cursor]), [[7, 11]]);
  message(12);
  writes[0].resolve({ channel_id: 7, last_read_message_id: 11, unread_count: 0 });
  await settle();
  assert.equal(state.chatChannels[0].unreadCount, 6);
  t.mock.timers.tick(250);
  assert.equal(writes[1].cursor, 12);
  writes[1].resolve({ channel_id: 7, last_read_message_id: 12, unread_count: 1 });
  await settle();
  assert.equal(state.chatChannels[0].unreadCount, 1);
  assert.equal(state.activeChannel.unreadCount, 1);
});

test('useChatUnreadReconcile rejects superseded DM requests and regressing read positions', async t => {
  const { state, fixture } = channelFixture(t);
  state.directConversations = [conversation()];
  state.directConversationId = 8;
  await settle();
  const pending = Promise.withResolvers();
  fixture.getRead = () => pending.promise;
  const stale = state.refreshDirectReadStatus(8);
  fixture.getRead = async () => receipt(9, 2);
  await state.refreshDirectReadStatus(8);
  pending.resolve(receipt(11, 0));
  await stale;
  assert.equal(state.directConversations[0].unread_count, 2);
  fixture.getRead = async () => receipt(8, 4);
  await state.refreshDirectReadStatus(8);
  assert.equal(state.directConversations[0].unread_count, 2);
});

test('useChatUnreadReconcile clears account state synchronously and discards late history and read responses for reused IDs', async t => {
  const { state, fixture } = channelFixture(t);
  state.groups = [state.activeGroup = { id: 1 }];
  state.channelCategories = [{ channels: [state.activeChannel] }];
  state.members = [{ id: 42 }];
  state.messages = [{ id: 3 }];
  state.directConversationId = 8;
  state.directConversations = [conversation()];
  state.directMessages = [{ message_id: 4 }];
  state.directMessageStandaloneTarget = { id: 43 };
  state.inviteDialogOpen = true;
  await settle();
  const history = Promise.withResolvers();
  const status = Promise.withResolvers();
  fixture.listMessages = () => history.promise;
  fixture.getRead = () => status.promise;
  const stale = [state.loadMessages(7), state.refreshDirectReadStatus(8)];
  fixture.realtime.ownerRevision.value++;
  for (const key of ['groups', 'members', 'messages', 'directMessages', 'directConversations', 'channelCategories']) {
    assert.deepEqual(state[key], [], key);
  }
  for (const key of ['activeGroup', 'activeChannel', 'directConversationId', 'directMessageStandaloneTarget']) {
    assert.equal(state[key], null, key);
  }
  assert.equal(state.inviteDialogOpen, false);
  assert.equal(state.isLoadingMessages, false);
  state.activeChannel = { id: 7 };
  state.directConversations = [conversation(6)];
  history.resolve({ items: [{ message_id: 3 }] });
  status.resolve(receipt(12, 0));
  await Promise.all(stale);
  assert.deepEqual(state.messages, []);
  assert.equal(state.directConversations[0].unread_count, 6);
});

test('useChatUnreadReconcile invalidates owner captures on session change and disposal', t => {
  const { state, fixture } = channelFixture(t);
  let revision = 1;
  fixture.store.authRevision = () => revision;
  fixture.store.isAuthCurrent = captured => captured === revision;
  const first = state.captureChatOwner();
  assert.equal(first(), true);
  revision++;
  assert.equal(first(), false);
  const second = state.captureChatOwner();
  assert.equal(second(), true);
  state.disposeOwner();
  assert.equal(second(), false);
});
