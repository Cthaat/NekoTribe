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

self.addEventListener('push', event => {
  let path;
  try {
    path = event.data?.json()?.url;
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
