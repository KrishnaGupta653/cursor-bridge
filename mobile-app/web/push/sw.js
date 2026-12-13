// Shows the notifications the relay pushes when a reply arrives while the app is in the background.
// It has a scope of its own: Flutter's service worker, registered at the root, unregisters itself.
'use strict';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let n = {};
  try {
    n = event.data ? event.data.json() : {};
  } catch (e) {
    n = {};
  }
  event.waitUntil(self.registration.showNotification(n.title || 'Cursor Remote', {
    body: n.body || '',
    tag: n.tag || 'cursor-remote',
    icon: '../icons/Icon-192.png',
    badge: '../icons/Icon-192.png',
    data: { chatId: n.chatId || null, source: n.source || null },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of windows) {
      w.postMessage({ type: 'cr-open-chat', chatId: data.chatId, source: data.source });
      if ('focus' in w) return w.focus();
    }
    const url = new URL('../', self.registration.scope);
    if (data.chatId) url.hash = `chat=${encodeURIComponent(data.source || 'agents')}:${encodeURIComponent(data.chatId)}`;
    return self.clients.openWindow(url.href);
  })());
});
