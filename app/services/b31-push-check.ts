import type { B31PushSubscriptionRecord } from '@/utils/b31-client';
import { browserEndpointHash, browserKeyMatches, matchesBrowserEndpoint, readBrowserSubscription } from './b31-browser-push.ts';

const kind = 'nekotribe-push-check-v1';

function clientId(worker: ServiceWorker, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    const done = (id?: unknown) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      port1.close();
      if (typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id)) resolve(id);
      else reject(new Error('B31_CHECK_UNAVAILABLE'));
    };
    const cancel = () => done();
    const timer = setTimeout(cancel, 3000);
    signal.addEventListener('abort', cancel, { once: true });
    port1.onmessage = event => done(event.data);
    try {
      worker.postMessage({ kind }, [port2]);
    } catch {
      cancel();
    }
  });
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
}

export async function browserTicket(
  prefix: string, sub: PushSubscription, key: Uint8Array<ArrayBuffer>
): Promise<string> {
  const keys = sub.toJSON().keys;
  if (!keys?.p256dh || !keys.auth || !browserKeyMatches(sub, key)) throw new Error('B31_CHECK_KEYS');
  const publicKey = btoa(String.fromCharCode(...key)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  const bytes = new TextEncoder().encode([prefix, sub.endpoint, keys.p256dh, keys.auth, publicKey].join('\n'));
  return prefix + '.' + hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

export async function checkBrowserReceipt(
  record: B31PushSubscriptionRecord,
  key: Uint8Array<ArrayBuffer>,
  signal: AbortSignal,
  showTicket: (ticket: string) => void,
  list: () => Promise<B31PushSubscriptionRecord[]>,
  read = readBrowserSubscription
): Promise<string> {
  const container = navigator.serviceWorker;
  const worker = container.controller;
  if (!worker || worker.scriptURL !== new URL('/sw-push.js', location.origin).href ||
      !/^[a-f0-9]{32}$/.test(record.id) || !Number.isSafeInteger(record.userId) || record.userId <= 0) {
    throw new Error('B31_CHECK_UNAVAILABLE');
  }
  const client = await clientId(worker, signal);
  const nonce = hex(crypto.getRandomValues(new Uint8Array(16)));
  const deadline = Math.floor(Date.now() / 1000) + 120;
  const prefix = ['v1', record.userId, record.id, client, nonce, deadline].join('.');
  const check = () => {
    signal.throwIfAborted();
    if (container.controller !== worker || Date.now() >= deadline * 1000) throw new Error('B31_CHECK_EXPIRED');
  };
  const currentTicket = async () => {
    const sub = await read();
    check();
    if (!sub || !matchesBrowserEndpoint(record, sub.endpoint, await browserEndpointHash(sub.endpoint))) {
      throw new Error('B31_CHECK_CHANGED');
    }
    return browserTicket(prefix, sub, key);
  };
  const ticket = await currentTicket();
  check();
  const receipt = await new Promise<string>((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      container.removeEventListener('message', receive);
      container.removeEventListener('controllerchange', cancel);
      signal.removeEventListener('abort', cancel);
    };
    const cancel = () => {
      stop();
      reject(new Error('B31_CHECK_INTERRUPTED'));
    };
    const receive = (event: MessageEvent) => {
      if (event.source !== worker || event.origin !== location.origin || event.data?.kind !== kind ||
          event.data.nonce !== nonce || typeof event.data.receipt !== 'string' ||
          !/^[a-f0-9]{32}$/.test(event.data.receipt)) return;
      stop();
      resolve(event.data.receipt);
    };
    const timer = setTimeout(cancel, deadline * 1000 - Date.now());
    container.addEventListener('message', receive);
    container.addEventListener('controllerchange', cancel);
    signal.addEventListener('abort', cancel, { once: true });
    showTicket(ticket);
  });
  check();
  const rows = await list();
  check();
  if (!rows.some(row => row.userId === record.userId && row.id === record.id && row.endpoint === record.endpoint &&
      row.endpointHash === record.endpointHash) ||
      await currentTicket() !== ticket) throw new Error('B31_CHECK_CHANGED');
  check();
  return receipt;
}
