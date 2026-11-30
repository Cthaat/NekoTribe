// Connection settings adapted from B1.2 drivers/backend/backend-ws.mjs.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { Blocked, need } from './backend-io.mjs';

export async function openCallSocket(ctx, actor, site, log) {
  await ctx.owner(actor, site);
  const account = ctx.actor(actor);
  let WS;
  try {
    need(process.env.B22_CANDIDATE_TREES, 'pinned Nuxt dependency tree unavailable');
    WS = createRequire(resolve(process.env.B22_CANDIDATE_TREES, 'nuxt/package.json'))('ws');
  } catch { throw new Blocked('pinned ws dependency unavailable'); }
  const url = new URL('/_ws', site.url);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const connection = randomUUID();
  const ws = new WS(url, {
    headers: { Authorization: 'Bearer ' + account.token, 'X-Request-ID': connection,
      'X-Neko-B22-Trial': ctx.batch.trial },
    origin: site.url.origin, followRedirects: false, handshakeTimeout: 5000,
    maxPayload: 262144, perMessageDeflate: false
  });
  const client = randomUUID();
  let ready = false, available = false, malformed = false, closed = false;
  const frames = [];
  ws.on('error', () => { closed = true; });
  ws.on('close', () => { closed = true; });
  ws.on('message', raw => {
    let frame;
    try { frame = JSON.parse(raw.toString()); } catch { malformed = true; return; }
    if (frame.type === 'system_notification') {
      if (frame.data?.session_id && frame.data.user_id === account.userId) ready = true;
      if (frame.data?.code === 'realtime_status') available = frame.data.remote_events === 'connected';
    }
    if (frames.length >= 256) { malformed = true; ws.terminate(); return; }
    frames.push(frame);
  });
  const until = Date.now() + 6500;
  const requireBroker = ctx.fixture.requireBroker !== false;
  while ((!ready || requireBroker && !available) && !closed && !malformed && Date.now() < until) await pause(25);
  if (!ready || requireBroker && !available || closed || malformed) {
    ws.terminate();
    throw new Blocked('owner socket or required Redis capability unavailable');
  }
  log.push({ ws: connection, event: 'ready', actor, site: site.alias });
  return {
    close: () => ws.close(1000),
    dispose: () => ws.terminate(),
    mark: () => frames.length,
    send(type, call, fields = {}) {
      need(!closed && !malformed && ws.readyState === WS.OPEN, 'observation socket closed');
      ws.send(JSON.stringify({ type, data: { call_id: call.id, client_id: client,
        conversation_id: call.conversation, ...fields } }));
      log.push({ ws: connection, event: 'sent', type, call: call.id });
    },
    async wait(start, types, call, timeout = 6000) {
      const end = Date.now() + timeout;
      while (Date.now() < end && !closed && !malformed) {
        const found = frames.slice(start).find(frame => types.includes(frame.type) &&
          (frame.data?.call_id === call.id || frame.type === 'error' && !frame.data?.call_id));
        if (found) {
          log.push({ ws: connection, event: 'received', type: found.type, call: call.id });
          return found;
        }
        await pause(25);
      }
      if (closed || malformed || requireBroker && !available) throw new Blocked('socket observation interrupted');
      log.push({ ws: connection, event: 'absent', types, call: call.id });
      return null;
    }
  };
}
