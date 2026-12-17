/*
 * OyunListem service worker
 * - Sayfa kabuğu (index.html): önce ağ, ağ yoksa son kopya (çevrimdışı açılış).
 * - /api isteklerine hiç dokunulmaz ve hiçbir veri önbelleğe alınmaz (oyun verisi şifre arkasında kalır).
 * - Tailwind ve yazı tipleri: önbellekten hızlı aç, arka planda tazele.
 * - Oyun kapakları (başka sitelerden gelen görseller): önce önbellek; sürüm değişse de silinmez, en fazla COVER_MAX adet.
 */
const VERSION = 'oyunlistem-v2.11.0';
const SHELL = ['/', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/apple-touch-icon.png'];
const COVERS = 'oyunlistem-covers-v1';
const COVER_MAX = 900;
const CDN_HOSTS = ['cdn.tailwindcss.com', 'cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION && k !== COVERS).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

async function networkFirst(request) {
  const cache = await caches.open(VERSION);
  try {
    const res = await fetch(request);
    if (res && res.ok) cache.put('/', res.clone());
    return res;
  } catch (e) {
    const hit = (await cache.match(request)) || (await cache.match('/'));
    if (hit) return hit;
    throw e;
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(VERSION);
  const hit = await cache.match(request);
  const net = fetch(request).then((res) => {
    if (res && (res.ok || res.type === 'opaque')) cache.put(request, res.clone());
    return res;
  }).catch(() => hit);
  return hit || net;
}

let coverTrim = 0;
async function coverFirst(request) {
  let cache;
  try { cache = await caches.open(COVERS); } catch (e) { return fetch(request); }
  const hit = await cache.match(request).catch(() => null);
  if (hit) return hit;
  const res = await fetch(request);
  // yalnızca başarılı (ya da tarayıcının içini göremediği) yanıtlar saklanır; 404'ler saklanmaz
  if (res && (res.ok || res.type === 'opaque')) {
    cache.put(request, res.clone()).then(() => {
      if (++coverTrim % 25) return;
      return cache.keys().then((keys) => Promise.all(keys.slice(0, Math.max(0, keys.length - COVER_MAX)).map((k) => cache.delete(k))));
    }).catch(() => {});
  }
  return res;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin !== self.location.origin && req.destination === 'image' && url.protocol === 'https:') {
    event.respondWith(coverFirst(req));
    return;
  }

  if (url.origin === self.location.origin) {
    if (url.pathname === '/api' || url.pathname.startsWith('/.netlify/')) return; // veriye asla dokunma
    if (req.mode === 'navigate' && (url.pathname === '/' || url.pathname === '/index.html')) {
      event.respondWith(networkFirst(req));
      return;
    }
    if (url.pathname.startsWith('/icons/') || url.pathname.startsWith('/themes/') || url.pathname === '/manifest.webmanifest') {
      event.respondWith(staleWhileRevalidate(req));
    }
    return;
  }

  if (CDN_HOSTS.includes(url.hostname)) event.respondWith(staleWhileRevalidate(req));
});

/* Bildirimler içeriksiz gelir; metin oturum çereziyle /api'den okunur. */
self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let n = { title: 'OyunListem', body: 'Yeni bir bildirim var.', tag: 'oyunlistem' };
    try {
      const res = await fetch('/api?action=notifications', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      const d = await res.json();
      if (d && d.ok) n = { title: d.title || n.title, body: d.body || n.body, tag: d.tag || n.tag };
    } catch (e) { /* metin alınamazsa genel bildirim */ }
    await self.registration.showNotification(n.title, { body: n.body, tag: n.tag, icon: '/icons/icon-192.png', badge: '/icons/icon-192.png' });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const w = wins.find((c) => new URL(c.url).origin === self.location.origin);
    if (w) { await w.focus(); return; }
    await self.clients.openWindow('/');
  })());
});
