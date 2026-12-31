const cacheName = 'smartfarm-pocket-3'
const shell = ['/', '/style.css', '/app.js', '/logo.svg', '/icons.svg', '/manifest.webmanifest',
  '/icon-180.png','/icon-192.png','/icon-512.png']
self.addEventListener('install', event => event.waitUntil(
  caches.open(cacheName).then(cache => cache.addAll(shell)).then(() => self.skipWaiting())
))
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const key of await caches.keys()) if (key.startsWith('smartfarm-pocket-') && key !== cacheName) await caches.delete(key)
  await self.clients.claim()
})()))
// Readings and actions are never cached, replayed or queued by the phone.
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url)
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || !shell.includes(url.pathname)) return
  const immutable = /\.(svg|png)$/.test(url.pathname)
  event.respondWith(immutable ? caches.match(url.pathname).then(file=>file || fetch(event.request)) :
    fetch(event.request).catch(() => caches.match(url.pathname)))
})
self.addEventListener('push', event => {
  if (!event.data) return
  const {title, text, id} = event.data.json()
  event.waitUntil(self.registration.showNotification(title, {body:text, tag:id, icon:'/icon-192.png'}))
})
self.addEventListener('notificationclick', event => {
  event.notification.close()
  event.waitUntil((async () => {
    const [client] = await self.clients.matchAll({type:'window', includeUncontrolled:true})
    if (!client) return self.clients.openWindow('/#alerts')
    client.postMessage('alerts')
    return client.focus()
  })())
})
