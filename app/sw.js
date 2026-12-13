/* Uygulama kabuğunu önbelleğe alır; tarif verisi (/api/) hiç önbelleğe alınmaz,
   uygulama son listeyi kendisi saklar. Dosyalar değişince SURUM'u artır. */
const SURUM = 'tariflerim-v34';
const FOTO = 'tariflerim-foto';   // sürümden bağımsız: güncellemede fotoğraflar yeniden inmesin
const KABUK = ['./', 'app.css', 'app.js', 'manifest.json',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png',
  'fonts/bricolage-grotesque-latin-wght-normal.woff2', 'fonts/bricolage-grotesque-latin-ext-wght-normal.woff2'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SURUM).then((c) => c.addAll(KABUK.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== SURUM && k !== FOTO).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // Kapak fotoğrafları: önce önbellek (çevrimdışı da görünsün). Videolar ve diğer API istekleri geçer.
  if (url.pathname.startsWith('/api/files/') && /\.(jpe?g|png|webp|heic|heif)$/i.test(url.pathname)) {
    e.respondWith(caches.open(FOTO).then((c) => c.match(e.request).then((hit) => hit ||
      fetch(e.request).then((res) => { if (res.ok) c.put(e.request, res.clone()); return res; }))));
    return;
  }
  if (url.pathname.includes('/api/')) return;
  // Önce önbellek (anında açılsın), arkada ağdan güncelle; bir sonraki açılışta yeni sürüm gelir.
  // Sayfa açılışları hep './' kaydını kullanır (index.html sunucuda './'a yönlendirilir; yönlendirilmiş yanıt sayfa açarken kullanılamaz).
  const anahtar = e.request.mode === 'navigate' ? './' : e.request;
  const agdan = fetch(e.request, { cache: 'no-cache' })
    .then((res) => {
      if (res.ok && !res.redirected) { const copy = res.clone(); caches.open(SURUM).then((c) => c.put(anahtar, copy)); }
      return res;
    });
  e.respondWith(caches.match(anahtar, { ignoreSearch: true }).then((hit) => {
    if (hit && hit.redirected) hit = null;   // eski sürümlerden kalmış yönlendirilmiş kayıt: ağdan al
    if (hit) { e.waitUntil(agdan.catch(() => {})); return hit; }
    return agdan.catch(() => Response.error());
  }));
});
