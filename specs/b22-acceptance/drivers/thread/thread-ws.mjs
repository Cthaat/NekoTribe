import { createRequire } from 'node:module';
import { setTimeout as wait } from 'node:timers/promises';

// The B1.2 backend transport settings are retained here. Thread-specific
// readiness comes from the channel join and, for Redis, its subscription ACK.
export async function observeChannelPair(ctx, route, action) {
  const sockets = [];
  try {
    const sender = ctx.endpoint(route.sender);
    const receiver = ctx.endpoint(route.receiver);
    const sameInstance = sender.alias === receiver.alias;
    ctx.need(route.mode === 'local' ? sameInstance : !sameInstance, 'WS topology is not isolated for this mode');
    await ctx.io.owner('writer', sender);
    await ctx.io.owner('reader', receiver);
    ctx.need(ctx.io.actor('writer').userId !== ctx.io.actor('reader').userId, 'two independent channel members required');
    let WebSocket;
    try { WebSocket = createRequire(import.meta.url)('ws'); }
    catch { ctx.need(false, 'ws dependency unavailable'); }
    for (const [actor, endpoint] of [['writer', sender], ['reader', receiver]]) {
      const account = ctx.io.actor(actor);
      const url = new URL('/_ws', endpoint.url);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const request = ctx.requestId();
      const ws = new WebSocket(url, {
        headers: {Authorization: 'Bearer ' + account.token, 'X-Request-ID': request,
          'X-B22-Run': ctx.request.run, 'X-B22-Trial': ctx.request.trial},
        origin: endpoint.url.origin, followRedirects: false,
        handshakeTimeout: 5000, maxPayload: 262144, perMessageDeflate: false
      });
      const state = {ws, request, endpoint: endpoint.alias, welcome: false, joined: false, broker: false, broken: false, frames: []};
      sockets.push(state);
      ws.on('error', () => { state.broken = true; });
      ws.on('close', () => { state.broken = true; });
      ws.on('message', bytes => {
        let event;
        try { event = JSON.parse(bytes.toString()); }
        catch { state.broken = true; return; }
        const data = event?.data;
        if (event?.type === 'system_notification' && data?.session_id && data.user_id === account.userId && !state.welcome) {
          state.welcome = true;
          ws.send(JSON.stringify({type: 'chat_join_channel', data: {channel_id: route.channelId}}),
            error => { if (error) state.broken = true; });
        }
        if (event?.type === 'system_notification' && data?.channel_id === route.channelId) {
          if (data.message === 'chat channel joined') state.joined = true;
          if (data.code === 'chat_channel_ready') state.broker = true;
        }
        if (event?.type === 'chat_message' && data?.channel_id === route.channelId) {
          if (state.frames.length === 128) { state.broken = true; return; }
          state.frames.push({messageId: data.message?.message_id ?? data.message_id ?? null,
            threadRootId: data.message?.thread_root_id ?? data.thread_root_id ?? null});
        }
      });
    }
    const ready = () => sockets.every(s => !s.broken && s.welcome && s.joined && (route.mode === 'local' || s.broker));
    for (let index = 0; index < 50 && !ready() && !sockets.some(s => s.broken); index++) await wait(100);
    ctx.need(ready(), 'two subscribed sockets required for ' + route.mode);
    const result = await action(sender);
    await wait(route.windowMs);
    ctx.need(ready(), 'socket closed or frame capture incomplete');
    return {result, sockets: sockets.map(({request, endpoint, frames}) => ({request, endpoint, frames}))};
  } finally {
    for (const socket of sockets) socket.ws.terminate();
  }
}
