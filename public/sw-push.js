/* NekoTribe Web Push Service Worker */
function notificationUrl(path) {
  const home = new URL('/', self.location.origin);
  if (typeof path !== 'string' || !path.startsWith('/') ||
      path.startsWith('//') || /[\\\x00-\x20]/.test(path)) return home.href;
  try {
    const target = new URL(path, home);
    // Notifications never need redirect parameters, fragments or API paths.
    if (target.origin !== home.origin || target.search || target.hash) return home.href;
    if (!/^\/(?:[a-z]{2}(?:-[A-Za-z]{2,4})?\/)?(?:tweet\/[1-9]\d*|user\/[1-9]\d*\/notifications|account\/settings)\/?$/.test(target.pathname)) {
      return home.href;
    }
    return target.href;
  } catch {
    return home.href;
  }
}

const checkKind = 'nekotribe-push-check-v1';
self.addEventListener('message', event => {
  if (event.origin === self.location.origin && event.source?.type === 'window' &&
      event.data?.kind === checkKind && event.ports?.length === 1) {
    event.ports[0].postMessage(event.source.id);
  }
});

async function showCheck(data) {
  if (!Number.isSafeInteger(data.deadline) || data.deadline * 1000 <= Date.now() ||
      data.deadline * 1000 > Date.now() + 120000 ||
      typeof data.client !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(data.client) ||
      typeof data.receipt !== 'string' || !/^[a-f0-9]{32}$/.test(data.receipt) ||
      typeof data.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(data.nonce)) return;
  await self.registration.showNotification('NekoTribe', { data: { url: '/' } });
  // Never broadcast a receipt, even to other tabs on this origin.
  const client = await self.clients.get(data.client);
  if (client?.type === 'window' && new URL(client.url).origin === self.location.origin &&
      data.deadline * 1000 > Date.now()) {
    client.postMessage({ kind: checkKind, nonce: data.nonce, receipt: data.receipt });
  }
}

self.addEventListener('push', event => {
  let path;
  try {
    const data = event.data?.json();
    if (data?.kind === checkKind) {
      event.waitUntil(showCheck(data));
      return;
    }
    path = data?.url;
  } catch {
    // The device may be shared. Never copy a raw payload to the lock screen.
  }
  const url = new URL(notificationUrl(path));
  event.waitUntil(self.registration.showNotification('NekoTribe', {
    data: { url: url.pathname }
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = notificationUrl(event.notification.data?.url);
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const match = windows.find(client => client.url === target);
    if (match?.focus) return match.focus();
    // Leave other open pages and their unsaved drafts intact.
    return self.clients.openWindow?.(target);
  })());
});
