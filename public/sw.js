// Valu Dash alerts: shows pushed alerts and opens the right place when one is tapped.
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
self.addEventListener('push', function (e) {
  var d = {}; try { d = e.data ? e.data.json() : {}; } catch (x) { d = { title: 'Valu Dash', body: e.data ? e.data.text() : '' }; }
  var o = { body: d.body || '', icon: 'icon-192.png', badge: 'icon-192.png', tag: d.tag || undefined, renotify: true, timestamp: d.t || Date.now(), data: { url: d.url || './' } };
  if (d.pic) o.image = d.pic;
  e.waitUntil(self.registration.showNotification(d.title || 'Valu Dash', o));
});
self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  var url = new URL((e.notification.data && e.notification.data.url) || './', self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) { var c = list[i]; if (c.url.indexOf(self.registration.scope) === 0 && 'focus' in c) { c.postMessage({ vdAlert: url }); return c.focus(); } }
    return self.clients.openWindow(url);
  }));
});
