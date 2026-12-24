'use strict';
/* Service worker : garde l'interface disponible hors ligne.
   Réseau d'abord, cache en secours : vos mises à jour arrivent tout de suite.
   Les requêtes vers Invidious (API, vidéos) ne sont jamais interceptées. */
const CACHE = 'litetube-v4';
const SHELL = ['./', 'index.html', 'style.css', 'script.js', 'manifest.json', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('litetube-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const { request } = e;
  if (request.method !== 'GET' || new URL(request.url).origin !== location.origin) return;
  e.respondWith((async () => {
    try {
      const res = await fetch(request);
      // On ne met pas en cache les adresses avec paramètres (?v=…).
      if (res.ok && !new URL(request.url).search) {
        const copy = res.clone();
        e.waitUntil(caches.open(CACHE).then((c) => c.put(request, copy)));
      }
      return res;
    } catch (err) {
      const hit = await caches.match(request, { ignoreSearch: true });
      if (hit) return hit;
      if (request.mode === 'navigate') return caches.match('index.html');
      throw err;
    }
  })());
});
