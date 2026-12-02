'use strict';

/* Tariflerim — Surface'taki PocketBase'e bağlanan PWA.
   Tarifler sunucuda "tarifler" koleksiyonunda durur; son liste bu cihazda da
   saklanır, böylece bağlantı yokken de tarifler açılır. */

const COLLECTION = 'tarifler';
const DEFAULT_CATEGORIES = ['Çorba', 'Tatlı', 'Hamur İşi', 'Kahvaltılık', 'Salata', 'Meze', 'Makarna', 'Et Yemeği', 'Tavuk Yemeği', 'Deniz Ürünleri', 'Atıştırmalık', 'Sos', 'İçecek'];

const store = {
  get(key, fallback = null) {
    try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* depolama kapalı olabilir */ }
  },
  remove(key) { try { localStorage.removeItem(key); } catch { /* yok say */ } },
};

const state = {
  jobs: [],
  server: store.get('server', ''),
  auth: store.get('auth', null),          // { token, email }
  recipes: store.get('recipes_cache', []),
  filter: { q: '', category: 'Tümü' },
  current: null,                           // ayrıntıda açık tarif
  editing: null,                           // düzenlenen tarif (yeni ise null)
  wakeLock: null,
};

const $ = (id) => document.getElementById(id);
// iPhone/iPad uygulamasının içindeysek yerel köprü (titreşim, ekran kapanmasın).
const YEREL = !!window.webkit?.messageHandlers?.tariflerim;
function yerel(mesaj) {
  try { window.webkit?.messageHandlers?.tariflerim?.postMessage(mesaj); } catch { /* tarayıcıda yok */ }
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const trLower = (s) => String(s ?? '').toLocaleLowerCase('tr');
// Arama için: büyük/küçük harf ve Türkçe harf farkını yok say (ı=i, ş=s, ğ=g, ü=u, ö=o, ç=c).
const katla = (s) => trLower(s)
  .replace(/ı/g, 'i').replace(/ş/g, 's').replace(/ğ/g, 'g').replace(/ü/g, 'u').replace(/ö/g, 'o').replace(/ç/g, 'c')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const aramaMetni = new WeakMap();

/* ---------- Sunucu ---------- */

function apiBase() {
  const s = (state.server || '').trim().replace(/\/+$/, '');
  return s || location.origin;
}

class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

async function api(path, { method = 'GET', body, auth = true } = {}) {
  const headers = {};
  const isForm = body instanceof FormData;
  if (body !== undefined && !isForm) headers['Content-Type'] = 'application/json';
  if (auth && state.auth?.token) headers.Authorization = state.auth.token;
  let res;
  try {
    res = await fetch(apiBase() + path, { method, headers, body: body === undefined ? undefined : (isForm ? body : JSON.stringify(body)) });
  } catch {
    throw new ApiError('Sunucuya ulaşılamadı.', 0);
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 && auth) { logout(true); }
    throw new ApiError(data?.message || `Sunucu hatası (${res.status}).`, res.status);
  }
  return data;
}

async function login(email, password) {
  const data = await api('/api/collections/users/auth-with-password', {
    method: 'POST', auth: false, body: { identity: email, password },
  });
  state.auth = { token: data.token, email: data.record?.email || email };
  store.set('auth', state.auth);
}

async function refreshAuth() {
  if (!state.auth?.token) return;
  try {
    const data = await api('/api/collections/users/auth-refresh', { method: 'POST' });
    state.auth.token = data.token;
    store.set('auth', state.auth);
  } catch { /* çevrimdışı olabilir; mevcut belirteçle devam */ }
}

function logout(expired = false) {
  state.auth = null;
  store.remove('auth');
  store.remove('recipes_cache');
  state.recipes = [];
  go('login');
  if (expired) showError('login-error', 'Oturumun süresi doldu. Tekrar giriş yap.');
}

function toRecord(r) {
  return {
    title: r.title?.trim() || '',
    category: r.category?.trim() || '',
    ingredients: Array.isArray(r.ingredients) ? r.ingredients.map((x) => String(x).trim()).filter(Boolean) : [],
    instructions: r.instructions?.trim() || '',
    url: r.url?.trim() || '',
    favorite: !!r.favorite,
    yapildi: !!r.yapildi,
    ...Object.fromEntries(TEXT_FIELDS.map((k) => [k, String(r[k] ?? '').trim()])),
  };
}

const TEXT_FIELDS = ['porsiyon', 'hazirlik', 'pisirme', 'notlar', 'thermomix', 'yazar'];

function fileUrl(r, field, thumb) {
  if (!r?.[field]) return '';
  return `${apiBase()}/api/files/${encodeURIComponent(r.collectionId)}/${encodeURIComponent(r.id)}/${encodeURIComponent(r[field])}`
    + (thumb ? `?thumb=${thumb}` : '');
}

async function fetchAll() {
  const out = [];
  for (let page = 1; page < 100; page++) {
    const data = await api(`/api/collections/${COLLECTION}/records?page=${page}&perPage=200&sort=-created&skipTotal=1`);
    out.push(...data.items);
    if (data.items.length < 200) break;
  }
  return out;
}

async function sync({ quiet = false } = {}) {
  if (!state.auth) return;
  if (!quiet) setStatus('Güncelleniyor…');
  try {
    state.recipes = await fetchAll();
    store.set('recipes_cache', state.recipes);
    setStatus('');
    renderList();
  } catch (e) {
    if (e.status === 401) return;
    setStatus(state.recipes.length ? 'Çevrimdışı: kayıtlı tarifler gösteriliyor.' : e.message);
  }
}

function upsertLocal(rec) {
  const i = state.recipes.findIndex((x) => x.id === rec.id);
  if (i >= 0) state.recipes[i] = rec; else state.recipes.unshift(rec);
  store.set('recipes_cache', state.recipes);
}

/* ---------- Gezinme ---------- */

const VIEWS = ['login', 'list', 'detail', 'edit', 'settings'];

function go(view, { push = true } = {}) {
  for (const v of VIEWS) $('view-' + v).hidden = v !== view;
  document.body.dataset.kat = view === 'list' ? katRenk(state.filter.category)
    : view === 'detail' && state.current ? katRenk(state.current.category) : '';
  if (view !== 'detail') { releaseWake(); document.querySelectorAll('#detail video').forEach((v) => v.pause()); }
  if (push && location.hash !== '#' + view) history.pushState({ view }, '', '#' + view);
  window.scrollTo(0, 0);
}

window.addEventListener('popstate', () => {
  const view = (location.hash || '#list').slice(1);
  if (!state.auth) return go('login', { push: false });
  if (view === 'detail') {
    if (!state.current) return go('list', { push: false });
    renderDetail(state.current);
  }
  if (view === 'list' || !VIEWS.includes(view)) {
    state.filter.category = history.state?.kat || 'Tümü';
    if (state.filter.q) { state.filter.q = ''; $('search').value = ''; }
  }
  if (VIEWS.includes(view) && view !== 'login') go(view, { push: false }); else go('list', { push: false });
  if (view === 'list') renderList();
});

document.querySelectorAll('[data-back]').forEach((b) => b.addEventListener('click', () => history.back()));

/* ---------- Liste ---------- */

// Kategoriler bu sırayla gösterilir; listede olmayanlar ardından alfabetik gelir.
const KATEGORI_SIRASI = ['Et Yemeği', 'Tavuk Yemeği', 'Deniz Ürünleri', 'Makarna'];
function kategoriSirasi(c) {
  const i = KATEGORI_SIRASI.indexOf(c);
  return i >= 0 ? i : c ? KATEGORI_SIRASI.length : KATEGORI_SIRASI.length + 1;   // kategorisizler en sonda
}
function kategoriKarsilastir(a, b) {
  return kategoriSirasi(a) - kategoriSirasi(b) || String(a).localeCompare(String(b), 'tr');
}

// Kategori renkleri: et açık kırmızı, tavuk açık sarı, balık açık mavi, salata açık yeşil, makarna beyaz,
// meze açık turuncu, çorba açık kahverengi; atıştırmalık lavanta, sos turkuaz, kahvaltılık fıstık yeşili,
// tatlı pembe, hamur işi buğday, içecek açık camgöbeği.
function katRenk(c) {
  const k = katla(c || '');
  if (/^et\b|et yemeg|kirmizi et|biftek/.test(k)) return 'et';
  if (/tavuk|pilic/.test(k)) return 'tavuk';
  if (/deniz|balik|baliklar/.test(k)) return 'deniz';
  if (/salata/.test(k)) return 'salata';
  if (/makarna/.test(k)) return 'makarna';
  if (/meze/.test(k)) return 'meze';
  if (/corba/.test(k)) return 'corba';
  if (/atistirmalik|aperatif|cerez/.test(k)) return 'atistirmalik';
  if (/\bsos/.test(k)) return 'sos';
  if (/kahvalti/.test(k)) return 'kahvalti';
  if (/tatli|pasta|kurabiye|kek\b/.test(k)) return 'tatli';
  if (/hamur|borek|ekmek|pide/.test(k)) return 'hamur';
  if (/icecek|kokteyl|smoothie/.test(k)) return 'icecek';
  return '';
}
const katSinif = (c) => (katRenk(c) ? ` kat-${katRenk(c)}` : '');

function categories() {
  const used = new Set(state.recipes.map((r) => r.category).filter(Boolean));
  return [...used].sort(kategoriKarsilastir);
}

function renderChips() {
  const cats = ['Tümü', 'Favoriler', ...categories()];
  if (!cats.includes(state.filter.category)) state.filter.category = 'Tümü';
  $('chips').innerHTML = cats.map((c) =>
    `<button class="chip${katSinif(c)}" aria-pressed="${c === state.filter.category}" data-cat="${esc(c)}">${esc(c)}</button>`).join('');
  if (!$('view-list').hidden) document.body.dataset.kat = katRenk(state.filter.category);
  renderSidebar(cats);
  renderKutular(cats);
}

// Kategori ikonları: Phosphor Icons "fill" (MIT, phosphoricons.com), 256×256 görünüm kutusu.
const KAT_IKON = {
 "et": "<path d=\"M104,192a8,8,0,0,1-8,8H80a8,8,0,0,1,0-16H96A8,8,0,0,1,104,192Zm72-8H160a8,8,0,0,0,0,16h16a8,8,0,0,0,0-16Zm68.39-61.88A16,16,0,0,1,232,128H200v32a40,40,0,0,1-24,72H80a40,40,0,0,1-24-72V128H24A16,16,0,0,1,8.31,109,56.13,56.13,0,0,1,63.22,64h1.64A55.83,55.83,0,0,1,48,24a8,8,0,0,1,16,0,40,40,0,0,0,40,40h48a40,40,0,0,0,40-40,8,8,0,0,1,16,0,55.83,55.83,0,0,1-16.86,40h1.64a56.13,56.13,0,0,1,54.91,45A15.82,15.82,0,0,1,244.39,122.12ZM144,124a12,12,0,1,0,12-12A12,12,0,0,0,144,124Zm-56,0a12,12,0,1,0,12-12A12,12,0,0,0,88,124ZM56,112v-8a39.81,39.81,0,0,1,8-24h-.8A40.09,40.09,0,0,0,24,112Zm144,80a24,24,0,0,0-24-24H80a24,24,0,0,0,0,48h96A24,24,0,0,0,200,192Zm32-80a40.08,40.08,0,0,0-39.2-32H192a39.81,39.81,0,0,1,8,24v8Z\"/>",
 "tavuk": "<path d=\"M236.44,73.34,213.21,57.86A60,60,0,0,0,156,16h-.29C122.79,16.16,96,43.47,96,76.89V96.63L11.63,197.88l-.1.12A16,16,0,0,0,24,224h88A104.11,104.11,0,0,0,216,120V100.28l20.44-13.62a8,8,0,0,0,0-13.32ZM126.15,133.12l-60,72a8,8,0,1,1-12.29-10.24l60-72a8,8,0,1,1,12.29,10.24ZM164,80a12,12,0,1,1,12-12A12,12,0,0,1,164,80Z\"/>",
 "deniz": "<path d=\"M168,76a12,12,0,1,1-12-12A12,12,0,0,1,168,76Zm48.72,67.64c-19.37,34.9-55.44,53.76-107.24,56.1l-22,51.41A8,8,0,0,1,80.1,256l-.51,0a8,8,0,0,1-7.19-5.78L57.6,198.39,5.8,183.56a8,8,0,0,1-1-15.05l51.41-22c2.35-51.78,21.21-87.84,56.09-107.22,24.75-13.74,52.74-15.84,71.88-15.18,18.64.64,36,4.27,38.86,6a8,8,0,0,1,2.83,2.83c1.69,2.85,5.33,20.21,6,38.85C232.55,90.89,230.46,118.89,216.72,143.64Zm-4.3-100.07c-14.15-3-64.1-11-100.3,14.75a81.21,81.21,0,0,0-16,15.07,36,36,0,0,0,39.35,38.44,8,8,0,0,1,8.73,8.73,36,36,0,0,0,38.47,39.34,80.81,80.81,0,0,0,15-16C223.42,107.73,215.42,57.74,212.42,43.57Z\"/>",
 "makarna": "<path d=\"M224,104h-8.37a88,88,0,0,0-175.26,0H32a8,8,0,0,0-8,8,104.35,104.35,0,0,0,56,92.28V208a16,16,0,0,0,16,16h64a16,16,0,0,0,16-16v-3.72A104.35,104.35,0,0,0,232,112,8,8,0,0,0,224,104ZM173.48,56.23q2.75,2.25,5.27,4.75a87.92,87.92,0,0,0-49.15,43H100.1A72.26,72.26,0,0,1,168,56C169.83,56,171.66,56.09,173.48,56.23ZM148.12,104a71.84,71.84,0,0,1,41.27-29.57A71.45,71.45,0,0,1,199.54,104ZM128,40a71.87,71.87,0,0,1,19,2.57A88.36,88.36,0,0,0,83.33,104H56.46A72.08,72.08,0,0,1,128,40Z\"/>",
 "salata": "<path d=\"M211,130.66,181.2,46.47a56,56,0,0,0-106-1.14h0l-29.51,83.5A88,88,0,1,0,211,130.66ZM128,200a40,40,0,1,1,40-40A40,40,0,0,1,128,200Z\"/>",
 "meze": "<path d=\"M184,32a7.81,7.81,0,0,0-2.3.34l-160,48h0A8,8,0,0,0,16,88v16a8,8,0,0,0,8,8h7.46c13.45,0,24.79,11,24.54,24.46A24,24,0,0,1,32,160H24a8,8,0,0,0-8,8v24a8,8,0,0,0,8,8H224a16,16,0,0,0,16-16V88A56.06,56.06,0,0,0,184,32ZM80,184a32,32,0,0,1,64,0Zm88-48a32,32,0,0,1-31-40h62a32,32,0,0,1-31,40ZM78.51,80,185.12,48a40.06,40.06,0,0,1,38.07,32Z\"/>",
 "corba": "<path d=\"M81.77,55c5.35-6.66,6.67-11.16,6.12-13.14-.42-1.49-2.41-2.26-2.43-2.26A8,8,0,0,1,88,24a8.11,8.11,0,0,1,2.38.36c1,.31,9.91,3.33,12.79,12.76,2.46,8.07-.55,17.45-8.94,27.89-5.35,6.66-6.67,11.16-6.12,13.14.42,1.49,2.37,2.24,2.39,2.25A8,8,0,0,1,88,96a8.11,8.11,0,0,1-2.38-.36c-1-.31-9.91-3.33-12.79-12.76C70.37,74.81,73.38,65.43,81.77,55Zm31.06,27.89c2.88,9.43,11.79,12.45,12.79,12.76A8.11,8.11,0,0,0,128,96a8,8,0,0,0,2.5-15.6s-2-.76-2.39-2.25c-.55-2,.77-6.48,6.12-13.14,8.39-10.44,11.4-19.82,8.94-27.89-2.88-9.43-11.78-12.45-12.79-12.76A8.11,8.11,0,0,0,128,24a8,8,0,0,0-2.54,15.59s2,.77,2.43,2.26c.55,2-.77,6.48-6.12,13.14C113.38,65.43,110.37,74.81,112.83,82.88Zm40,0c2.88,9.43,11.79,12.45,12.79,12.76A8.11,8.11,0,0,0,168,96a8,8,0,0,0,2.5-15.6s-2-.76-2.39-2.25c-.55-2,.77-6.48,6.12-13.14,8.39-10.44,11.4-19.82,8.94-27.89-2.88-9.43-11.78-12.45-12.79-12.76A8.11,8.11,0,0,0,168,24a8,8,0,0,0-2.54,15.59s2,.77,2.43,2.26c.55,2-.77,6.48-6.12,13.14C153.38,65.43,150.37,74.81,152.83,82.88ZM224,112H32a8,8,0,0,0-8,8,104.35,104.35,0,0,0,56,92.28V216a16,16,0,0,0,16,16h64a16,16,0,0,0,16-16v-3.72A104.35,104.35,0,0,0,232,120,8,8,0,0,0,224,112Z\"/>",
 "atistirmalik": "<path d=\"M229.52,74.21a8,8,0,0,0-7.13-2A44,44,0,0,0,168,41.67a44,44,0,0,0-80,0,44,44,0,0,0-54.4,30.51,8,8,0,0,0-9.4,9.65L54.76,211.67A16,16,0,0,0,70.34,224H185.66a16,16,0,0,0,15.58-12.33L231.79,81.83A8,8,0,0,0,229.52,74.21ZM70.34,208,42.91,91.44l37.85,10.81L94.86,208ZM122.06,73.76,87.57,87.56,49,76.54a28,28,0,0,1,40.1-17.28,8,8,0,0,0,11.56-5.34,28,28,0,0,1,54.66,0,8,8,0,0,0,11.56,5.34A28,28,0,0,1,207,76.54l-38.56,11-34.49-13.8A16,16,0,0,0,122.06,73.76ZM185.66,208H161.14l14.1-105.75,37.85-10.81Z\"/>",
 "sos": "<path d=\"M184,48.81V32a16,16,0,0,0-16-16H88A16,16,0,0,0,72,32V48.81A40.05,40.05,0,0,0,40,88V200a40,40,0,0,0,40,40h96a40,40,0,0,0,40-40V88A40.05,40.05,0,0,0,184,48.81ZM120,48V32h16V48Zm48,0H152V32h16ZM104,32V48H88V32Z\"/>",
 "kahvalti": "<path d=\"M216,152a88,88,0,0,1-176,0c0-30.77,10.7-64.46,29.34-92.44C87.53,32.29,109.46,16,128,16s40.47,16.29,58.66,43.56C205.3,87.54,216,121.23,216,152Z\"/>",
 "tatli": "<path d=\"M208,88H136V79a32.06,32.06,0,0,0,24-31c0-28-26.44-45.91-27.56-46.66a8,8,0,0,0-8.88,0C122.44,2.09,96,20,96,48a32.06,32.06,0,0,0,24,31v9H48a24,24,0,0,0-24,24v23.33a40.84,40.84,0,0,0,8,24.24V200a24,24,0,0,0,24,24H200a24,24,0,0,0,24-24V159.57a40.84,40.84,0,0,0,8-24.24V112A24,24,0,0,0,208,88ZM112,48c0-13.57,10-24.46,16-29.79,6,5.33,16,16.22,16,29.79a16,16,0,0,1-32,0Zm104,87.33c0,13.25-10.46,24.31-23.32,24.66A24,24,0,0,1,168,136a8,8,0,0,0-16,0,24,24,0,0,1-48,0,8,8,0,0,0-16,0,24,24,0,0,1-24.68,24C50.46,159.64,40,148.58,40,135.33V112a8,8,0,0,1,8-8H208a8,8,0,0,1,8,8Z\"/>",
 "hamur": "<path d=\"M200,40H48a40,40,0,0,0-16,76.65V200a16,16,0,0,0,16,16H200a16,16,0,0,0,16-16V116.65A40,40,0,0,0,200,40Zm-56,64a8,8,0,0,0,0,16v80H48V120a8,8,0,0,0,0-16,24,24,0,0,1,0-48h96a24,24,0,0,1,0,48Z\"/>",
 "icecek": "<path d=\"M208,80H32a8,8,0,0,0-8,8v48a96.3,96.3,0,0,0,32.54,72H32a8,8,0,0,0,0,16H208a8,8,0,0,0,0-16H183.46a96.59,96.59,0,0,0,27-40.09A40,40,0,0,0,248,128v-8A40,40,0,0,0,208,80Zm24,48a24,24,0,0,1-17.2,23,95.78,95.78,0,0,0,1.2-15V97.38A24,24,0,0,1,232,120ZM112,56V24a8,8,0,0,1,16,0V56a8,8,0,0,1-16,0Zm32,0V24a8,8,0,0,1,16,0V56a8,8,0,0,1-16,0ZM80,56V24a8,8,0,0,1,16,0V56a8,8,0,0,1-16,0Z\"/>",
 "favori": "<path d=\"M240,102c0,70-103.79,126.66-108.21,129a8,8,0,0,1-7.58,0C119.79,228.66,16,172,16,102A62.07,62.07,0,0,1,78,40c20.65,0,38.73,8.88,50,23.89C139.27,48.88,157.35,40,178,40A62.07,62.07,0,0,1,240,102Z\"/>",
 "diger": "<path d=\"M216,40V224a8,8,0,0,1-16,0V176H152a8,8,0,0,1-8-8,268.75,268.75,0,0,1,7.22-56.88c9.78-40.49,28.32-67.63,53.63-78.47A8,8,0,0,1,216,40Zm-96.11-1.31a8,8,0,1,0-15.78,2.63L111.89,88H88V40a8,8,0,0,0-16,0V88H48.11l7.78-46.68a8,8,0,1,0-15.78-2.63l-8,48A8.17,8.17,0,0,0,32,88a48.07,48.07,0,0,0,40,47.32V224a8,8,0,0,0,16,0V135.32A48.07,48.07,0,0,0,128,88a8.17,8.17,0,0,0-.11-1.31Z\"/>",
};

function katIkon(c, favori = false) {
  const yol = favori ? KAT_IKON.favori : (KAT_IKON[katRenk(c)] || KAT_IKON.diger);
  return `<svg class="kutu-ikon" viewBox="0 0 256 256" aria-hidden="true">${yol}</svg>`;
}

// Ana sayfa: her kategori kendi renginde büyük bir ikonla. Yalnızca "Tümü" açıkken ve arama yokken.
function renderKutular(cats) {
  const kutu = $('kutular');
  const goster = state.filter.category === 'Tümü' && !state.filter.q && cats.length > 2;
  kutu.hidden = !goster;
  $('chips').hidden = goster;
  if (!goster) return;
  const ogeler = cats.slice(2).map((c) => ({ c, n: state.recipes.filter((r) => r.category === c).length }));
  const favori = state.recipes.filter((r) => r.favorite).length;
  if (favori) ogeler.push({ c: 'Favoriler', n: favori, favori: true });
  kutu.innerHTML = ogeler.map(({ c, n, favori: f }, i) => `
    <button class="kutu${i === 0 ? ' kutu-genis' : ''}${f ? ' kutu-favori' : katSinif(c)}" data-cat="${esc(c)}">
      <span class="kutu-daire">${katIkon(c, f)}</span>
      <span class="kutu-yazi">
        <span class="kutu-ad">${esc(c)}</span>
        <span class="kutu-say">${n} tarif</span>
      </span>
    </button>`).join('');
}

// Bilgisayarda soldaki menü: kategoriler ve tarif sayıları.
function renderSidebar(cats) {
  const say = (c) => c === 'Tümü' ? state.recipes.length
    : c === 'Favoriler' ? state.recipes.filter((r) => r.favorite).length
    : state.recipes.filter((r) => r.category === c).length;
  const satir = (c) => `<button class="side-link${katSinif(c)}" aria-current="${c === state.filter.category ? 'true' : 'false'}" data-cat="${esc(c)}">
      <span>${esc(c)}</span><span class="side-count">${say(c)}</span></button>`;
  $('side-nav').innerHTML = satir('Tümü') + satir('Favoriler')
    + `<div class="side-title">Kategoriler</div>` + cats.slice(2).map(satir).join('');
}

function kategoriSec(e) {
  const b = e.target.closest('[data-cat]');
  if (!b) return;
  kategoriyeGit(b.dataset.cat);
}

function kategoriyeGit(yeni) {
  const onceki = state.filter.category;
  // Kategori seçince eski arama metni listeyi boş göstermesin.
  if (state.filter.q || $('search').value) { $('search').value = ''; state.filter.q = ''; }
  if (yeni === 'Tümü') {
    if (history.state?.kat) { history.back(); return; }   // popstate ana sayfayı çizer
  } else if (onceki === 'Tümü') {
    history.pushState({ view: 'list', kat: yeni }, '', '#list');
  } else {
    history.replaceState({ view: 'list', kat: yeni }, '', '#list');
  }
  state.filter.category = yeni;
  renderList();
  window.scrollTo({ top: 0 });
}

$('kat-geri').addEventListener('click', () => kategoriyeGit('Tümü'));

// Kategori sayfasının başındaki fotoğraflı şerit ve üst çubuk başlığı.
function renderKatBant() {
  const kat = state.filter.category;
  const anaSayfa = kat === 'Tümü';
  $('kat-geri').hidden = anaSayfa;
  $('liste-baslik').hidden = !anaSayfa;
  // "+" ve ayarlar yalnızca ana sayfada; kategori sayfasında gerek yok.
  $('btn-add').hidden = !anaSayfa;
  $('btn-settings').hidden = !anaSayfa;
  const bant = $('kat-bant');
  bant.hidden = anaSayfa;
  if (anaSayfa) return;
  const liste = kat === 'Favoriler' ? state.recipes.filter((r) => r.favorite) : state.recipes.filter((r) => r.category === kat);
  const favori = kat === 'Favoriler';
  bant.className = `kat-bant${favori ? ' kutu-favori' : katSinif(kat)}`;
  bant.innerHTML = `<span class="kutu-daire">${katIkon(kat, favori)}</span>
    <div class="kat-bant-yazi"><h1>${esc(kat)}</h1><span>${liste.length} tarif</span></div>`;
}
$('chips').addEventListener('click', kategoriSec);
$('side-nav').addEventListener('click', kategoriSec);
$('kutular').addEventListener('click', kategoriSec);

function matches(r) {
  const { q, category } = state.filter;
  if (category === 'Favoriler' && !r.favorite) return false;
  if (category !== 'Tümü' && category !== 'Favoriler' && r.category !== category) return false;
  if (!q) return true;
  let hay = aramaMetni.get(r);
  if (hay === undefined) {
    hay = katla([r.title, r.category, r.notlar, ...(r.ingredients || [])].join(' '));
    aramaMetni.set(r, hay);
  }
  return katla(q).split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

function renderList() {
  renderChips();
  renderKatBant();
  // Ana sayfa ("Tümü", arama yok): yalnızca kategori kutuları; tarifler kutuya dokununca açılır.
  if (state.filter.category === 'Tümü' && !state.filter.q && !$('kutular').hidden) {
    $('cards').innerHTML = '';
    $('empty').hidden = true;
    renderJobs();
    return;
  }
  const list = state.recipes.filter(matches);
  const gruplu = state.filter.category === 'Tümü' || state.filter.category === 'Favoriler';
  if (gruplu) list.sort((a, b) => kategoriKarsilastir(a.category || '', b.category || ''));   // sıralama kararlı: grup içinde en yeni üstte
  const adet = {};
  for (const r of list) adet[r.category || ''] = (adet[r.category || ''] || 0) + 1;
  let onceki = null;
  $('cards').innerHTML = list.map((r) => {
    const k = r.category || '';
    const baslik = gruplu && k !== onceki
      ? `<li class="grup-baslik${katSinif(k)}"><h2>${esc(k || 'Diğer')}</h2><span>${adet[k]} tarif</span></li>` : '';
    onceki = k;
    return baslik + kart(r);
  }).join('');

  renderJobs();
  const empty = $('empty');
  if (list.length) { empty.hidden = true; return; }
  empty.hidden = false;
  empty.innerHTML = state.recipes.length
    ? (state.filter.q
      ? `<strong>“${esc(state.filter.q)}” için tarif yok</strong>${state.filter.category !== 'Tümü' ? `${esc(state.filter.category)} içinde arandı. ` : ''}<button class="btn secondary" id="aramayi-temizle">Aramayı temizle</button>`
      : `<strong>Bu kategoride tarif yok</strong>`)
    : `<strong>Henüz tarif yok</strong>“Tarif ekle” ile bir Instagram bağlantısı yapıştır; Claude videoyu izleyip tarifi çıkarsın.`;
}

const TIK_YOL = '<path d="M5 12.5l4.5 4.5L19 7.5"/>';
const KALP_YOL = '<path d="M12 20.5s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7.6a4.3 4.3 0 0 1 7.5 2.7c0 5.6-7.5 10.2-7.5 10.2Z"/>';
function isaretDugmeleri(r) {
  return `<div class="card-isaret">
      <button class="isaret-btn isaret-tik${r.yapildi ? ' on' : ''}" data-isaret="yapildi" data-rid="${esc(r.id)}"
        aria-pressed="${!!r.yapildi}" aria-label="Yaptım" title="Yaptım"><svg viewBox="0 0 24 24" aria-hidden="true">${TIK_YOL}</svg></button>
      <button class="isaret-btn isaret-kalp${r.favorite ? ' on' : ''}" data-isaret="favorite" data-rid="${esc(r.id)}"
        aria-pressed="${!!r.favorite}" aria-label="Beğendim" title="Beğendim"><svg viewBox="0 0 24 24" aria-hidden="true">${KALP_YOL}</svg></button>
    </div>`;
}
function kart(r) {
  return `
    <li class="kart-satir"><button class="card has-img${katSinif(r.category)}" data-id="${esc(r.id)}">
      ${r.kapak ? `<img class="card-img" src="${esc(fileUrl(r, 'kapak', '400x400f'))}"
        srcset="${esc(fileUrl(r, 'kapak', '400x400f'))} 400w, ${esc(fileUrl(r, 'kapak', '800x600'))} 800w"
        sizes="(min-width: 760px) 440px, 88px" alt="" loading="lazy">`
        : `<span class="card-img card-ikon">${katIkon(r.category)}</span>`}
      <div class="card-body"><div class="card-title">${esc(r.title)}</div></div>
    </button>${isaretDugmeleri(r)}</li>`;
}

$('empty').addEventListener('click', (e) => {
  if (e.target.id !== 'aramayi-temizle') return;
  $('search').value = ''; state.filter.q = ''; renderList(); $('search').focus();
});

$('cards').addEventListener('click', (e) => {
  const isaret = e.target.closest('[data-isaret]');
  if (isaret) { listedenIsaretle(isaret); return; }
  const b = e.target.closest('[data-id]');
  if (b) openDetail(b.dataset.id);
});

let searchTimer;
function aramayiUygula() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    const q = $('search').value.trim();
    if (q === state.filter.q) return;
    state.filter.q = q;
    renderList();
  }, 120);
}
// iPhone'da öneri çubuğu, dikte ve "Ara" tuşu her zaman 'input' olayı göndermiyor; hepsini dinle.
for (const olay of ['input', 'change', 'search', 'keyup', 'compositionend']) $('search').addEventListener(olay, aramayiUygula);
$('search').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('search').blur(); } });

function setStatus(text) {
  $('status').hidden = !text;
  $('status').textContent = text;
}

/* ---------- Ayrıntı ---------- */

function splitSteps(text) {
  return String(text || '')
    .split(/\n+/)
    .map((s) => s.replace(/^\s*(\d+[.)-]|[-•*])\s*/, '').trim())
    .filter(Boolean);
}

function openDetail(id, { push = true } = {}) {
  const r = state.recipes.find((x) => x.id === id);
  if (!r) return;
  state.current = r;
  renderDetail(r);
  go('detail', { push });
}

function renderDetail(r) {
  const steps = splitSteps(r.instructions);
  const kapak = fileUrl(r, 'kapak');
  const media = r.video
    ? `<div class="detail-media"><video controls playsinline preload="none" src="${esc(fileUrl(r, 'video'))}"${kapak ? ` poster="${esc(kapak)}"` : ''}></video></div>`
    : (kapak ? `<div class="detail-media"><img src="${esc(kapak)}" alt=""></div>` : '');
  const meta = [['Porsiyon', r.porsiyon], ['Hazırlık', r.hazirlik], ['Pişirme', r.pisirme]].filter(([, v]) => v);
  $('detail').innerHTML = `
    ${media}
    <div class="detail-body">
    ${r.category ? `<div class="kat-etiket${katSinif(r.category)}">${esc(r.category)}</div>` : ''}
    <h1>${esc(r.title)}</h1>
    ${meta.length ? `<div class="meta">${meta.map(([k, v]) => `<span>${k === 'Porsiyon' ? `<span class="sr-only">${k}: </span>` : `<span class="muted">${k} </span>`}${esc(v)}</span>`).join('')}</div>` : ''}
    ${(r.ingredients || []).length ? `
      <h2>Malzemeler</h2>
      <ul class="ing-list">${r.ingredients.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>` : ''}
    ${steps.length ? `
      <h2>Hazırlanışı</h2>
      <ol class="step-list">${steps.map((s) => `<li><span>${esc(s)}</span></li>`).join('')}</ol>` : ''}
    ${r.thermomix ? `
      <h2>Thermomix</h2>
      <ol class="step-list">${splitSteps(r.thermomix).map((s) => `<li><span>${esc(s)}</span></li>`).join('')}</ol>` : ''}
    ${r.notlar ? `<h2>Notlar</h2><p class="note">${esc(r.notlar)}</p>` : ''}
    ${safeUrl(r.url) ? `<a class="source-link" href="${esc(safeUrl(r.url))}" target="_blank" rel="noopener">Kaynağı aç ↗</a>` : ''}
    ${r.yazar ? `<div class="source-meta">@${esc(r.yazar.replace(/^@/, ''))}</div>` : ''}
    ${('wakeLock' in navigator || YEREL) ? `<label class="wake"><span>Pişirirken ekran kapanmasın</span><input type="checkbox" role="switch" id="wake-toggle"></label>` : ''}
    </div>
  `;
  $('detail').classList.toggle('has-media', !!media);

  $('wake-toggle')?.addEventListener('change', (e) => (e.target.checked ? holdWake() : releaseWake()));
  setFavButton(r.favorite);
  setYaptimButton(r.yapildi);
}

function safeUrl(u) {
  try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.href : ''; } catch { return ''; }
}

function setFavButton(on) {
  $('btn-fav').classList.toggle('on', !!on);
  $('btn-fav').setAttribute('aria-label', on ? 'Favorilerden çıkar' : 'Favorilere ekle');
  $('btn-fav').setAttribute('aria-pressed', String(!!on));
}

function setYaptimButton(on) {
  $('btn-yaptim').classList.toggle('on', !!on);
  $('btn-yaptim').setAttribute('aria-label', on ? 'Yapıldı işaretini kaldır' : 'Yaptım olarak işaretle');
  $('btn-yaptim').setAttribute('aria-pressed', String(!!on));
}

// Listedeki ✓ / ♥ düğmesi: tarifi açmadan işaretler.
function listedenIsaretle(btn) {
  const r = state.recipes.find((x) => x.id === btn.dataset.rid);
  if (!r) return;
  const goster = (on) => { btn.classList.toggle('on', !!on); btn.setAttribute('aria-pressed', String(!!on)); };
  alanDegistir(btn.dataset.isaret, goster, 'Bağlantı yok, işaret kaydedilemedi.', r);
}

// Tarifteki bir açık/kapalı alanı (favori, yapıldı) değiştirip sunucuya kaydeder.
async function alanDegistir(alan, goster, hataMetni, kayit) {
  const r = kayit || state.current;
  if (!r) return;
  const next = !r[alan];
  goster(next);
  yerel({ tur: 'titresim', stil: 'hafif' });
  try {
    const rec = await api(`/api/collections/${COLLECTION}/records/${r.id}`, { method: 'PATCH', body: { [alan]: next } });
    if (!kayit) state.current = rec;
    upsertLocal(rec);
    if (alan === 'favorite') renderChips();   // kenar çubuğu ve kutulardaki Favoriler sayısı
  } catch (e) {
    goster(r[alan]);
    toast(e.status === 0 ? hataMetni : e.message);
  }
}

$('btn-fav').addEventListener('click', () => alanDegistir('favorite', setFavButton, 'Bağlantı yok, favori kaydedilemedi.'));
$('btn-yaptim').addEventListener('click', () => alanDegistir('yapildi', setYaptimButton, 'Bağlantı yok, işaret kaydedilemedi.'));

$('btn-edit').addEventListener('click', () => openEdit(state.current));

async function holdWake() {
  yerel({ tur: 'ekran', acik: true });
  try { state.wakeLock = await navigator.wakeLock.request('screen'); } catch { /* desteklenmiyor */ }
}
function releaseWake() {
  yerel({ tur: 'ekran', acik: false });
  state.wakeLock?.release().catch(() => {});
  state.wakeLock = null;
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && $('wake-toggle')?.checked && !$('view-detail').hidden) holdWake();
});

/* ---------- Ekle / düzenle ---------- */

function openEdit(r) {
  state.editing = r || null;
  $('edit-title').textContent = r ? 'Tarifi düzenle' : 'Yeni tarif';
  $('ai-box').hidden = !!r;
  $('elle-baslik').hidden = !!r;
  $('ai-box').querySelector('details').open = false;
  $('btn-delete').hidden = !r;
  fillForm(r || {});
  $('f-title-error').hidden = true;
  $('edit-error').hidden = true;
  $('ig-error').hidden = true;
  $('category-list').innerHTML = [...new Set([...DEFAULT_CATEGORIES, ...categories()])]
    .map((c) => `<option value="${esc(c)}">`).join('');
  go('edit');
}

function fillForm(r) {
  $('f-title').value = r.title || '';
  $('f-category').value = r.category || '';
  $('f-ingredients').value = (r.ingredients || []).join('\n');
  $('f-instructions').value = r.instructions || '';
  $('f-url').value = r.url || '';
  for (const k of ['porsiyon', 'hazirlik', 'pisirme', 'notlar', 'thermomix']) $('f-' + k).value = r[k] || '';
  $('f-kapak').value = '';
  const onizleme = $('f-kapak-onizleme');
  const url = r.id ? fileUrl(r, 'kapak', '400x400f') : '';
  onizleme.hidden = !url;
  if (url) onizleme.src = url; else onizleme.removeAttribute('src');
}

$('f-kapak').addEventListener('change', (e) => {
  const f = e.target.files[0];
  const onizleme = $('f-kapak-onizleme');
  if (!f) return;
  onizleme.src = URL.createObjectURL(f);
  onizleme.hidden = false;
});

function readForm() {
  return toRecord({
    title: $('f-title').value,
    category: $('f-category').value,
    ingredients: $('f-ingredients').value.split('\n'),
    instructions: $('f-instructions').value,
    url: $('f-url').value,
    favorite: state.editing?.favorite,
    yapildi: state.editing?.yapildi,
    yazar: state.editing?.yazar,
    ...Object.fromEntries(['porsiyon', 'hazirlik', 'pisirme', 'notlar', 'thermomix'].map((k) => [k, $('f-' + k).value])),
  });
}

function toBody(data) {
  const file = $('f-kapak').files[0];
  if (!file) return data;
  const fd = new FormData();
  for (const [k, v] of Object.entries(data)) fd.append(k, typeof v === 'string' ? v : JSON.stringify(v));
  fd.append('kapak', file);
  return fd;
}

$('btn-add').addEventListener('click', () => openEdit(null));
$('side-add').addEventListener('click', () => openEdit(null));

$('f-title').addEventListener('blur', () => { $('f-title-error').hidden = !!$('f-title').value.trim(); });
$('f-title').addEventListener('input', () => { if ($('f-title').value.trim()) $('f-title-error').hidden = true; });

$('edit-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = readForm();
  if (!data.title) { $('f-title-error').hidden = false; $('f-title').focus(); return; }
  const btn = $('btn-save');
  btn.disabled = true; btn.textContent = 'Kaydediliyor…';
  $('edit-error').hidden = true;
  try {
    const rec = state.editing
      ? await api(`/api/collections/${COLLECTION}/records/${state.editing.id}`, { method: 'PATCH', body: toBody(data) })
      : await api(`/api/collections/${COLLECTION}/records`, { method: 'POST', body: toBody(data) });
    upsertLocal(rec);
    state.current = rec;
    toast('Tarif kaydedildi.');
    yerel({ tur: 'titresim', stil: 'basari' });
    renderList();
    if (state.editing) {
      history.back();                       // düzenleme ayrıntıdan açıldı: oraya dön
    } else {
      history.replaceState({ view: 'detail' }, '', '#detail');
      openDetail(rec.id, { push: false });
    }
  } catch (err) {
    showError('edit-error', err.status === 0
      ? 'Sunucuya ulaşılamadı. Bağlantını kontrol edip tekrar kaydet; yazdıkların burada duruyor.'
      : 'Kaydedilemedi: ' + err.message);
  } finally {
    btn.disabled = false; btn.textContent = 'Tarifi kaydet';
  }
});

$('btn-delete').addEventListener('click', async () => {
  const r = state.editing;
  if (!r) return;
  const ok = await confirmDialog(`“${r.title}” tarifi silinsin mi? Bu geri alınamaz.`, 'Tarifi sil');
  if (!ok) return;
  try {
    await api(`/api/collections/${COLLECTION}/records/${r.id}`, { method: 'DELETE' });
    state.recipes = state.recipes.filter((x) => x.id !== r.id);
    store.set('recipes_cache', state.recipes);
    state.current = null;
    toast('Tarif silindi.');
    yerel({ tur: 'titresim', stil: 'uyari' });
    history.go(-2);                         // düzenle → ayrıntı → liste
  } catch (err) {
    showError('edit-error', err.status === 0 ? 'Sunucuya ulaşılamadı, tarif silinmedi.' : 'Silinemedi: ' + err.message);
  }
});

/* ---------- Instagram'dan ekle (Surface'taki Claude) ---------- */

const ISTEK = 'istekler';
let jobTimer = null;

$('ai-box').addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = $('ig-url').value.trim();
  const metin = $('ig-metin').value.trim();
  $('ig-error').hidden = true;
  if (!url && !metin) { showError('ig-error', 'Instagram bağlantısını yapıştır ya da tarif metnini yaz.'); return; }
  if (url && !/^https?:\/\/\S+$/i.test(url)) { showError('ig-error', 'Bağlantı "https://" ile başlamalı.'); return; }
  const btn = $('btn-ig');
  btn.disabled = true; btn.textContent = 'Gönderiliyor…';
  try {
    const job = await api(`/api/collections/${ISTEK}/records`, { method: 'POST', body: { url, metin, durum: 'bekliyor' } });
    state.jobs = [job, ...(state.jobs || []).filter((j) => j.id !== job.id)];
    $('ig-url').value = ''; $('ig-metin').value = '';
    toast('Gönderildi. Tarif hazır olunca listede görünecek.');
    history.back();
    renderJobs();
    pollJobs();
  } catch (err) {
    showError('ig-error', err.status === 0 ? 'Sunucuya ulaşılamadı. Bağlantını kontrol edip tekrar dene.' : 'Gönderilemedi: ' + err.message);
  } finally {
    btn.disabled = false; btn.textContent = "Claude'a izlet ve tarifi çıkar";
  }
});

async function fetchJobs() {
  const since = new Date(Date.now() - 3 * 86400e3).toISOString().replace('T', ' ');
  const filter = encodeURIComponent(`durum != "bitti" || updated >= "${since}"`);
  const data = await api(`/api/collections/${ISTEK}/records?filter=${filter}&sort=-created&perPage=30&skipTotal=1`);
  return data.items;
}

const ACTIVE = (j) => j.durum === 'bekliyor' || j.durum === 'isleniyor';
const seen = new Set(store.get('jobs_seen', []));

function renderJobs() {
  // İstek bildirimleri yalnızca ana sayfada; kategori ve arama sonuçlarında tarifleri aşağı itmesin.
  $('jobs').hidden = !(state.filter.category === 'Tümü' && !state.filter.q);
  const jobs = (state.jobs || []).filter((j) => ACTIVE(j) || (j.durum === 'hata' && !seen.has(j.id)));
  $('jobs').innerHTML = jobs.map((j) => {
    const etiket = j.url ? j.url.replace(/^https?:\/\/(www\.)?/, '').slice(0, 48) : 'Yapıştırılan metin';
    if (ACTIVE(j)) return `<li class="job"><span class="spinner" aria-hidden="true"></span>
      <div class="job-body"><div class="job-title">${esc(j.durum === 'bekliyor' ? 'Sırada' : (j.adim || 'Hazırlanıyor'))}…</div>
      <div class="job-sub">${esc(etiket)}</div></div></li>`;
    if (j.durum === 'hata') return `<li class="job err"><span class="job-icon" aria-hidden="true">!</span>
      <div class="job-body"><div class="job-title">Tarif çıkarılamadı</div><div class="job-sub">${esc(j.mesaj || '')}</div>
      <div class="job-actions"><button class="btn secondary sm" data-retry="${esc(j.id)}">Tekrar dene</button>
      <button class="btn danger-text sm" data-remove="${esc(j.id)}">Kaldır</button></div></div></li>`;
    const r = state.recipes.find((x) => x.id === j.tarif);
    return `<li class="job ok"><span class="job-icon" aria-hidden="true">✓</span>
      <div class="job-body"><div class="job-title">${esc(r ? r.title : 'Tarif hazır')}</div><div class="job-sub">${esc(j.mesaj || '')}</div>
      <div class="job-actions">${j.tarif ? `<button class="btn secondary sm" data-open="${esc(j.tarif)}" data-job="${esc(j.id)}">Aç</button>` : ''}
      <button class="btn danger-text sm" data-dismiss="${esc(j.id)}">Kapat</button></div></div></li>`;
  }).join('');
}

function markSeen(id) {
  seen.add(id);
  store.set('jobs_seen', [...seen].slice(-200));
}

$('jobs').addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  try {
    if (b.dataset.retry) {
      await api(`/api/collections/${ISTEK}/records/${b.dataset.retry}`, { method: 'PATCH', body: { durum: 'bekliyor', mesaj: '', adim: '' } });
      pollJobs();
    } else if (b.dataset.remove) {
      await api(`/api/collections/${ISTEK}/records/${b.dataset.remove}`, { method: 'DELETE' });
      state.jobs = state.jobs.filter((j) => j.id !== b.dataset.remove);
    } else if (b.dataset.dismiss) {
      markSeen(b.dataset.dismiss);
    } else if (b.dataset.open) {
      markSeen(b.dataset.job);
      if (!state.recipes.some((r) => r.id === b.dataset.open)) await sync({ quiet: true });
      openDetail(b.dataset.open);
    }
  } catch (err) {
    toast(err.status === 0 ? 'Sunucuya ulaşılamadı.' : err.message);
  }
  renderJobs();
});

async function pollJobs() {
  clearTimeout(jobTimer);
  if (!state.auth) return;
  try {
    const before = new Map((state.jobs || []).map((j) => [j.id, j.durum]));
    state.jobs = await fetchJobs();
    const finished = state.jobs.filter((j) => j.durum === 'bitti' && before.get(j.id) && before.get(j.id) !== 'bitti');
    if (finished.length) { await sync({ quiet: true }); toast(finished.length > 1 ? `${finished.length} tarif hazır.` : 'Tarif hazır.'); }
    renderJobs();
  } catch { /* çevrimdışı */ }
  if ((state.jobs || []).some(ACTIVE) && document.visibilityState === 'visible') jobTimer = setTimeout(pollJobs, 4000);
}

/* ---------- Ayarlar, yedek ---------- */

$('side-settings').addEventListener('click', () => $('btn-settings').click());
$('btn-settings').addEventListener('click', () => {
  $('s-account').textContent = state.auth?.email || '';
  $('import-status').textContent = '';
  go('settings');
});

$('btn-export').addEventListener('click', () => {
  const data = state.recipes.map((r) => ({ ...toRecord(r), created: r.created }));
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `tarifler-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

$('import-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const status = $('import-status');
  let items;
  try {
    const json = JSON.parse(await file.text());
    items = (Array.isArray(json) ? json : json.items || json.recipes || []).map(toRecord).filter((r) => r.title);
  } catch {
    status.textContent = 'Dosya okunamadı. Tarif listesi içeren bir JSON dosyası seç.';
    return;
  }
  const existing = new Set(state.recipes.map((r) => trLower(r.title)));
  const fresh = items.filter((r) => !existing.has(trLower(r.title)));
  let done = 0, failed = 0;
  for (const r of fresh) {
    status.textContent = `Aktarılıyor… ${done + failed + 1}/${fresh.length}`;
    try { upsertLocal(await api(`/api/collections/${COLLECTION}/records`, { method: 'POST', body: r })); done++; }
    catch { failed++; }
  }
  const skipped = items.length - fresh.length;
  status.textContent = `${done} tarif aktarıldı` + (skipped ? `, ${skipped} tanesi zaten vardı` : '') +
    (failed ? `, ${failed} tanesi aktarılamadı (bağlantıyı kontrol edip dosyayı tekrar seç)` : '') + '.';
  renderList();
});

$('btn-logout').addEventListener('click', async () => {
  if (await confirmDialog('Bu cihazda çıkış yapılsın mı? Tarifler sunucuda kalır.', 'Çıkış yap')) logout();
});

/* ---------- Giriş ---------- */

$('login-server').value = state.server;
$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = $('login-email').value.trim();
  const pass = $('login-pass').value;
  $('login-error').hidden = true;
  if (!email || !pass) { showError('login-error', 'E-posta ve şifreyi yaz.'); return; }
  state.server = $('login-server').value.trim();
  store.set('server', state.server);
  const btn = $('login-btn');
  btn.disabled = true; btn.textContent = 'Giriş yapılıyor…';
  try {
    await login(email, pass);
    $('login-pass').value = '';
    history.replaceState({ view: 'list' }, '', '#list');
    go('list', { push: false });
    renderList();
    sync();
    pollJobs();
  } catch (err) {
    showError('login-error', err.status === 400
      ? 'E-posta veya şifre yanlış.'
      : err.status === 0 ? 'Sunucuya ulaşılamadı. Adresi ve internet bağlantını kontrol et.' : err.message);
  } finally {
    btn.disabled = false; btn.textContent = 'Giriş yap';
  }
});

/* ---------- Yardımcılar ---------- */

function showError(id, text) { const el = $(id); el.textContent = text; el.hidden = false; }

let toastTimer;
function toast(text) {
  const t = $('toast');
  t.textContent = text; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}

function confirmDialog(text, okLabel) {
  const d = $('confirm-dialog');
  $('confirm-text').textContent = text;
  $('confirm-ok').textContent = okLabel;
  d.showModal();
  return new Promise((resolve) => d.addEventListener('close', () => resolve(d.returnValue === 'ok'), { once: true }));
}

/* ---------- Başlat ---------- */

if ('serviceWorker' in navigator) {
  const ilkKontrol = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
    .then((reg) => reg.update()).catch(() => {});
  // Yeni sürüm devreye girince bir kez yenile; eski dosyalar ekranda kalmasın.
  let yenilendi = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (ilkKontrol && !yenilendi) { yenilendi = true; location.reload(); }
  });
}

if (state.auth) {
  history.replaceState({ view: 'list' }, '', '#list');
  go('list', { push: false });
  renderList();
  refreshAuth().then(() => { sync({ quiet: state.recipes.length > 0 }); pollJobs(); });
} else {
  history.replaceState({ view: 'login' }, '', '#login');
  go('login', { push: false });
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.auth) { pollJobs(); if (!$('view-list').hidden) sync({ quiet: true }); }
});
