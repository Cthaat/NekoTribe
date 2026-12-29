import type { B31PushSubscriptionRecord } from '@/utils/b31-client';

export async function browserEndpointHash(endpoint: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function matchesBrowserEndpoint(row: B31PushSubscriptionRecord, endpoint: string, hash: string): boolean {
  if (!endpoint || (row.platform && row.platform !== 'web_push')) return false;
  // Older servers returned the full endpoint. Never match on origin alone.
  return row.endpointHash ? row.endpointHash === hash : row.endpoint === endpoint;
}

export function watchPushSession(
  queue: {
    readonly revision: number;
    readonly isIdentityChanging: boolean;
    subscribe(listener: () => void): () => void;
  },
  ownerRevision: number,
  expire: () => void
): () => void {
  let expired = false;
  const check = () => {
    if (!expired && (queue.isIdentityChanging || queue.revision !== ownerRevision)) {
      expired = true;
      expire();
    }
  };
  const stop = queue.subscribe(check);
  check();
  return stop;
}

export function confirmsPushDeletion(data: unknown, id: string): boolean {
  return !!id && !!data && typeof data === 'object' &&
    'deleted' in data && data.deleted === true && 'id' in data && data.id === id;
}

export function pushHost(endpoint: string): string {
  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol === 'https:') return parsed.hostname;
  } catch {
    // Never show the raw capability URL, even for legacy records.
  }
  return '—';
}

function isPushWorker(worker: ServiceWorker | null): worker is ServiceWorker {
  return !!worker && worker.scriptURL === new URL('/sw-push.js', location.origin).href;
}

function ownsScope(registration: ServiceWorkerRegistration): boolean {
  return registration.scope === new URL('/', location.origin).href;
}

// navigator.serviceWorker.ready may resolve to a different scope, or never settle.
export async function ensurePushWorker(
  container: ServiceWorkerContainer,
  signal: AbortSignal,
  timeout = 12000
): Promise<ServiceWorkerRegistration> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let finished = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (registered?: ServiceWorkerRegistration) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(limit);
      signal.removeEventListener('abort', cancel);
      if (registered) resolve(registered);
      else reject(signal.aborted ? signal.reason : new Error('B31_WORKER_UNAVAILABLE'));
    };
    const cancel = () => finish();
    const limit = setTimeout(cancel, timeout);
    signal.addEventListener('abort', cancel, { once: true });
    const check = (reg: ServiceWorkerRegistration) => {
      if (finished) return;
      if (!ownsScope(reg)) return cancel();
      if (isPushWorker(reg.active) && reg.active.state === 'activated') return finish(reg);
      timer = setTimeout(() => check(reg), 100);
    };
    void container.getRegistration('/').then(current => {
      if (finished) return;
      if (current && (!ownsScope(current) ||
          [current.active, current.waiting, current.installing].some(worker => worker && !isPushWorker(worker)))) {
        return cancel();
      }
      return container.register('/sw-push.js', { scope: '/' }).then(check);
    }).catch(cancel);
  });
}

export function browserKeyMatches(subscription: PushSubscription, key: Uint8Array<ArrayBuffer>): boolean {
  const actual = subscription.options?.applicationServerKey;
  if (!actual || actual.byteLength !== 65 || key.length !== 65 || key[0] !== 4) return false;
  const bytes = new Uint8Array(actual);
  return key.every((value, index) => value === bytes[index]);
}

export async function readBrowserSubscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration('/');
  if (!registration) return null;
  if (!ownsScope(registration) || !isPushWorker(registration.active)) {
    throw new Error('B31_WORKER_UNAVAILABLE');
  }
  return registration.pushManager.getSubscription();
}

export async function detachBrowserSubscription(
  endpoint: string,
  read = readBrowserSubscription
): Promise<boolean> {
  const subscription = await read();
  if (subscription?.endpoint !== endpoint) return true;
  await subscription.unsubscribe();
  return (await read())?.endpoint !== endpoint;
}

// A subscription belongs to the browser profile. Never attach an existing
// device to an account that does not already own that endpoint.
export async function saveBrowserSubscription(
  manager: Pick<PushManager, 'getSubscription' | 'subscribe'>,
  applicationServerKey: Uint8Array<ArrayBuffer>,
  owner: number,
  records: B31PushSubscriptionRecord[],
  signal: AbortSignal,
  save: (input: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
  }) => Promise<B31PushSubscriptionRecord>
): Promise<B31PushSubscriptionRecord> {
  signal.throwIfAborted();
  const existing = await manager.getSubscription();
  signal.throwIfAborted();
  const existingHash = existing ? await browserEndpointHash(existing.endpoint) : '';
  signal.throwIfAborted();
  if (existing && !records.some(item => item.userId === owner && matchesBrowserEndpoint(item, existing.endpoint, existingHash))) {
    throw new Error('B31_UNLINKED_DEVICE');
  }
  const subscription = existing ?? await manager.subscribe({ userVisibleOnly: true, applicationServerKey });
  signal.throwIfAborted();
  if (!browserKeyMatches(subscription, applicationServerKey)) throw new Error('B31_VAPID_CHANGED');
  const { keys } = subscription.toJSON();
  if (!keys?.p256dh || !keys.auth) throw new Error('B31_MISSING_KEYS');
  const saved = await save({
    endpoint: subscription.endpoint,
    keys: { p256dh: keys.p256dh, auth: keys.auth }
  });
  signal.throwIfAborted();
  const hash = existingHash || await browserEndpointHash(subscription.endpoint);
  signal.throwIfAborted();
  if (!matchesBrowserEndpoint(saved, subscription.endpoint, hash) || saved.userId !== owner || !saved.id) {
    throw new Error('B31_SUBSCRIPTION_MISMATCH');
  }
  const current = await manager.getSubscription();
  signal.throwIfAborted();
  const liveKeys = current?.toJSON().keys;
  if (!current || current.endpoint !== subscription.endpoint || !browserKeyMatches(current, applicationServerKey) ||
      liveKeys?.p256dh !== keys.p256dh || liveKeys.auth !== keys.auth) {
    throw new Error('B31_DEVICE_CHANGED');
  }
  return saved;
}
