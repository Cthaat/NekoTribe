import type { B31PushSubscriptionRecord } from '@/utils/b31-client';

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

export async function readBrowserSubscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration('/');
  if (!registration?.active || new URL(registration.active.scriptURL).pathname !== '/sw-push.js') {
    return null;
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
  if (existing && !records.some(item => item.userId === owner && item.endpoint === existing.endpoint)) {
    throw new Error('B31_UNLINKED_DEVICE');
  }
  const subscription = existing ?? await manager.subscribe({ userVisibleOnly: true, applicationServerKey });
  signal.throwIfAborted();
  const { keys } = subscription.toJSON();
  if (!keys?.p256dh || !keys.auth) throw new Error('B31_MISSING_KEYS');
  const saved = await save({
    endpoint: subscription.endpoint,
    keys: { p256dh: keys.p256dh, auth: keys.auth }
  });
  signal.throwIfAborted();
  if (saved.endpoint !== subscription.endpoint || saved.userId !== owner || !saved.id) {
    throw new Error('B31_SUBSCRIPTION_MISMATCH');
  }
  return saved;
}
