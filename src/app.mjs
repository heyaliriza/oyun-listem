/**
 * OyunListem — API mantığı (Netlify Functions + Netlify Blobs)
 *
 * Depolama: tek bir Blobs deposu ("oyunlistem")
 *   db              → { version, nextId, settings, games[] }
 *   auth/tok/<hash> → oturum anahtarı kaydı
 *   auth/ip/<hash>  → hatalı giriş denemeleri
 *
 * GET  /api?action=bootstrap | export
 * POST /api?action=login | logout | logout_all | save_game | delete_game | reorder | save_settings | import
 *                 | bulk_update | add_session | delete_session | sync | steam_search | steam_lookup
 * POST istekleri JSON gövde ve "X-OyunListem: 1" başlığı ister (CSRF koruması).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  steamStoreItems, steamMetacritic, steamSearch, steamFindByTitle, steamErrorText,
  steamTagIds, gameKinds,
} from './external.mjs';
import { vapidKeys, sendPushAll, addSubscription, removeSubscription, subscriptionCount } from './push.mjs';

export const APP_VERSION = '2.0.0-netlify';

const SESSION_DAYS = 30;
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_WINDOW_SEC = 15 * 60;
const TIMEZONE = 'Europe/Istanbul';
const COOKIE = 'oyunlistem_auth';

const STATUSES = ['backlog', 'playing', 'completed', 'dropped'];
const OWNERSHIPS = ['owned', 'wishlist'];
const DEFAULT_PLATFORMS = ['PC', 'Nintendo Switch', 'PlayStation 5', 'Xbox', 'Steam Deck', 'Mobil'];
const DEFAULT_CATEGORIES = ['Lineer', 'Açık Dünya', 'Indie'];
const GAME_FIELDS = [
  'title', 'ownership', 'platform', 'categories', 'status', 'start_date', 'end_date', 'rating', 'review', 'cover_url', 'playtime_hours',
  // v2: dış kaynaklardan gelen ve kişisel alanlar
  'steam_appid', 'genres', 'release_year', 'metacritic', 'developer', 'description', 'steam_reviews', 'last_played',
  'time_to_beat', 'achievements', 'price', 'shelves', 'sessions', 'playtime_months', 'meta_checked', 'mc_checked', 'link_checked', 'kind_checked', 'kind_auto', 'target_price', 'price_alerted', 'timer_started',
];
// Yalnızca anahtar gerektirmeyen adımlar (Steam API anahtarı / IGDB kullanılmıyor)
const SYNC_PARTS = ['link', 'kinds', 'prices', 'meta'];

export class ApiError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/* ------------------------------------------------------------------ */
/* Yardımcılar                                                         */
/* ------------------------------------------------------------------ */
const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');
const clean = (s) => String(s ?? '').replace(/\s+/gu, ' ').trim();
const len = (s) => [...s].length;
const cut = (s, n) => (len(s) > n ? [...s].slice(0, n).join('') : s);
const lower = (s) => s.toLocaleLowerCase('tr-TR');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowSec = () => Math.floor(Date.now() / 1000);

const dtf = new Intl.DateTimeFormat('sv-SE', {
  timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const nowStr = (d = new Date()) => dtf.format(d).replace('T', ' ');
const todayStr = (d = new Date()) => nowStr(d).slice(0, 10);

function cleanList(items, maxItems, maxLen) {
  if (!Array.isArray(items)) return [];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (typeof item !== 'string' && typeof item !== 'number') continue;
    const v = cut(clean(item), maxLen);
    if (!v) continue;
    const key = lower(v);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
    if (out.length >= maxItems) break;
  }
  return out;
}

function validDate(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const isNumeric = (v) => (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)));

/* ------------------------------------------------------------------ */
/* Veri modeli                                                         */
/* ------------------------------------------------------------------ */
function gameDefaults() {
  return {
    title: '', ownership: 'owned', platform: '', categories: [], status: 'backlog', start_date: null, end_date: null, rating: null, review: '', cover_url: '', playtime_hours: null,
    steam_appid: null, genres: [], release_year: null, metacritic: null, developer: '', description: '', steam_reviews: null, last_played: null,
    time_to_beat: null, achievements: null, price: null, shelves: [], sessions: [], playtime_months: {}, meta_checked: null, mc_checked: null, link_checked: null, kind_auto: null, target_price: null, price_alerted: null, timer_started: null,
  };
}

/* --- v2 alan temizleyicileri --- */
const num = (v) => (isNumeric(v) ? Number(v) : null);
function intField(v, min, max, label) {
  if (v === null || v === undefined || v === '') return null;
  const n = num(v);
  if (n === null || !Number.isInteger(n) || n < min || n > max) throw new ApiError(`${label} ${min} ile ${max} arasında bir tam sayı olmalıdır.`, 422);
  return n;
}
const softDate = (v) => (validDate(v) ? v : null);
const softStr = (v, n) => cut(clean(typeof v === 'string' || typeof v === 'number' ? v : ''), n);
const softNum = (v, min, max) => { const n = num(v); return n !== null && n >= min && n <= max ? n : null; };
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function cleanReviews(v) {
  if (!isObj(v)) return null;
  const pct = softNum(v.pct, 0, 100);
  const count = softNum(v.count, 0, 1e9);
  if (pct === null || !count) return null;
  return { pct: Math.round(pct), label: softStr(v.label, 40), count: Math.round(count) };
}
function cleanTtb(v) {
  if (!isObj(v)) return null;
  const h = (x, label) => {
    if (x === null || x === undefined || x === '') return null;
    const n = num(x);
    if (n === null || n < 0 || n > 10000) throw new ApiError(`${label} 0 ile 10000 saat arasında olmalıdır.`, 422);
    return Math.round(n * 10) / 10 || null;
  };
  const out = { main: h(v.main, 'Bitirme süresi'), extra: h(v.extra, 'Ekstralarla süre'), complete: h(v.complete, 'Tamamlama süresi'), source: ['igdb', 'manual'].includes(v.source) ? v.source : 'manual', checked: softDate(v.checked) };
  return out.main === null && out.extra === null && out.complete === null && !out.checked ? null : out;
}
function cleanAchievements(v) {
  if (!isObj(v)) return null;
  const total = softNum(v.total, 0, 100000);
  const done = softNum(v.done, 0, 100000);
  if (total === null || done === null) return null;
  return { done: Math.min(Math.round(done), Math.round(total)), total: Math.round(total), checked: softDate(v.checked) };
}
function cleanPrice(v) {
  if (!isObj(v)) return null;
  const status = ['ok', 'soon', 'free', 'none'].includes(v.status) ? v.status : 'ok';
  const checked = softDate(v.checked);
  if (status !== 'ok') return { status, checked };
  const final = softNum(v.final, 0, 1e9);
  if (final === null) return null;
  const initial = softNum(v.initial, 0, 1e9) ?? final;
  const low = softNum(v.low, 0, 1e9) ?? final;
  return {
    status, checked, final, initial, discount: Math.round(softNum(v.discount, 0, 100) ?? 0),
    fmt: softStr(v.fmt, 30), initial_fmt: softStr(v.initial_fmt, 30), low: Math.min(low, final), low_fmt: softStr(v.low_fmt, 30) || softStr(v.fmt, 30),
  };
}
function cleanSessions(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const x of v) {
    if (!isObj(x) || !validDate(x.date)) continue;
    const hours = softNum(x.hours, 0, 100);
    out.push({
      id: /^[a-f0-9]{8,16}$/.test(String(x.id)) ? String(x.id) : randomBytes(4).toString('hex'),
      date: x.date, hours: hours ? Math.round(hours * 10) / 10 : null, note: cut(String(typeof x.note === 'string' ? x.note : '').replace(/\r\n/g, '\n').trim(), 500), added: !!x.added,
    });
    if (out.length >= 1000) break;
  }
  return out.sort((a, b) => b.date.localeCompare(a.date));
}
function cleanMonths(v) {
  if (!isObj(v)) return {};
  const out = {};
  for (const [k, x] of Object.entries(v).slice(-600)) {
    if (!/^\d{4}-\d{2}$/.test(k) || !isObj(x)) continue;
    const f = softNum(x.f, 0, 1e6); const l = softNum(x.l, 0, 1e6);
    if (f === null || l === null) continue;
    out[k] = { f, l };
  }
  return out;
}

function seedDb() {
  const now = nowStr();
  const samples = [
    {
      title: 'Clair Obscur: Expedition 33', ownership: 'owned', platform: 'PlayStation 5', categories: ['Lineer'],
      status: 'completed', start_date: '2025-05-01', end_date: '2025-05-28', rating: 9.5,
      review: 'Sıra tabanlı savaşı gerçek zamanlı savuşturma ve kaçışlarla birleştirmesi her karşılaşmayı gergin tutuyor.\n\nHikâyenin ikinci yarısındaki ters köşe ve müzikler uzun süre aklımda kalacak. Sanat yönetimi tek kelimeyle büyüleyici.',
    },
    {
      title: 'Hades II', ownership: 'owned', platform: 'Steam Deck', categories: ['Indie'],
      status: 'playing', start_date: todayStr(new Date(Date.now() - 12 * 86400000)), end_date: null, rating: null,
      review: 'Kısa oturumlar için harika; her denemede yeni bir yapı kurmak çok keyifli.',
    },
    {
      title: 'The Legend of Zelda: Tears of the Kingdom', ownership: 'owned', platform: 'Nintendo Switch', categories: ['Açık Dünya'],
      status: 'backlog', start_date: null, end_date: null, rating: null, review: '',
    },
    {
      title: 'Hollow Knight: Silksong', ownership: 'wishlist', platform: 'PC', categories: ['Indie'],
      status: 'backlog', start_date: null, end_date: null, rating: null, review: 'İndirimi bekliyorum.',
    },
  ];
  const games = samples.map((g, i) => ({ id: i + 1, ...gameDefaults(), ...g, sort_order: i, created_at: now, updated_at: now }));
  return {
    version: 1,
    nextId: games.length + 1,
    settings: { site_title: 'Oyun Listem', private_mode: false, categories: [...DEFAULT_CATEGORIES], platforms: [...DEFAULT_PLATFORMS] },
    games,
  };
}

/** Gelen veriyi base üzerine uygular ve doğrular (kısmi güncellemeyi destekler). */
function validateGame(input, base) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ApiError('Geçersiz oyun verisi.', 422);
  const defs = gameDefaults();
  const g = {};
  for (const k of GAME_FIELDS) g[k] = k in input ? input[k] : (k in base ? base[k] : defs[k]);
  g.timer_started = base.timer_started ?? null; // kronometreyi yalnızca 'timer' işlemi değiştirir

  g.title = clean(typeof g.title === 'string' || typeof g.title === 'number' ? g.title : '');
  if (!g.title) throw new ApiError('Oyun adı zorunludur.', 422);
  if (len(g.title) > 200) throw new ApiError('Oyun adı en fazla 200 karakter olabilir.', 422);

  if (!OWNERSHIPS.includes(g.ownership)) throw new ApiError('Geçersiz sahiplik durumu.', 422);
  if (!STATUSES.includes(g.status)) throw new ApiError('Geçersiz oynama durumu.', 422);

  g.platform = cut(clean(typeof g.platform === 'string' ? g.platform : ''), 60);
  if (g.ownership === 'wishlist') g.platform = ''; // istek listesi platformsuz ve toplu tutulur
  g.categories = cleanList(g.categories, 12, 60);

  for (const k of ['start_date', 'end_date']) {
    if (g[k] === null || g[k] === undefined || g[k] === '') { g[k] = null; continue; }
    if (!validDate(g[k])) throw new ApiError('Geçersiz tarih biçimi (YYYY-AA-GG bekleniyor).', 422);
  }
  if (g.start_date && g.end_date && g.end_date < g.start_date) throw new ApiError('Bitiş tarihi başlangıç tarihinden önce olamaz.', 422);

  if (g.rating === null || g.rating === undefined || g.rating === '') {
    g.rating = null;
  } else {
    if (!isNumeric(g.rating)) throw new ApiError('Puan sayı olmalıdır.', 422);
    const r = Math.round(Number(g.rating) * 10) / 10;
    if (r < 1 || r > 10) throw new ApiError('Puan 1 ile 10 arasında olmalıdır.', 422);
    g.rating = r;
  }

  g.review = cut(String(typeof g.review === 'string' ? g.review : '').replace(/\r\n/g, '\n').trim(), 20000);

  const url = String(typeof g.cover_url === 'string' ? g.cover_url : '').trim();
  if (url && !/^https?:\/\/[^\s"'<>`]+$/i.test(url)) {
    throw new ApiError('Kapak görseli adresi http:// veya https:// ile başlayan geçerli bir bağlantı olmalıdır.', 422);
  }
  g.cover_url = cut(url, 1000);

  if (g.playtime_hours === null || g.playtime_hours === undefined || g.playtime_hours === '') {
    g.playtime_hours = null;
  } else {
    if (!isNumeric(g.playtime_hours)) throw new ApiError('Oynama süresi sayı olmalıdır.', 422);
    const h = Math.round(Number(g.playtime_hours) * 10) / 10;
    if (h < 0 || h > 100000) throw new ApiError('Oynama süresi 0 ile 100000 saat arasında olmalıdır.', 422);
    g.playtime_hours = h;
  }

  g.steam_appid = intField(g.steam_appid, 1, 999999999, 'Steam uygulama numarası');
  g.genres = cleanList(g.genres, 10, 40);
  g.release_year = intField(g.release_year, 1970, 2100, 'Çıkış yılı');
  g.metacritic = intField(g.metacritic, 1, 100, 'Metacritic puanı');
  g.developer = softStr(g.developer, 120);
  g.description = softStr(g.description, 1000);
  g.steam_reviews = cleanReviews(g.steam_reviews);
  g.last_played = softDate(g.last_played);
  g.time_to_beat = cleanTtb(g.time_to_beat);
  g.achievements = cleanAchievements(g.achievements);
  g.price = cleanPrice(g.price);
  g.shelves = cleanList(g.shelves, 20, 40);
  g.sessions = cleanSessions(g.sessions);
  g.playtime_months = cleanMonths(g.playtime_months);
  g.meta_checked = softDate(g.meta_checked);
  g.mc_checked = softDate(g.mc_checked);
  g.link_checked = softDate(g.link_checked);
  g.kind_checked = softDate(g.kind_checked);
  // target_price: istek listesinde hedef fiyat (Steam fiyatıyla aynı para biriminde); price_alerted: son bildirimi yapılan fiyat (kuruş)
  if (g.target_price === '' || g.target_price === undefined) g.target_price = null;
  if (g.target_price !== null) {
    if (!isNumeric(g.target_price) || Number(g.target_price) < 0 || Number(g.target_price) > 100000) throw new ApiError('Hedef fiyat 0 ile 100000 arasında olmalıdır.', 422);
    g.target_price = Math.round(Number(g.target_price) * 100) / 100;
  }
  g.price_alerted = softNum(g.price_alerted, 0, 1e9);
  // kind_auto: Steam etiketlerinden otomatik gelen ve henüz onaylanmamış türler (null = hiç hesaplanmadı)
  g.kind_auto = g.kind_auto == null ? null : cleanList((Array.isArray(g.kind_auto) ? g.kind_auto : []).filter((k) => DEFAULT_CATEGORIES.includes(k) && g.categories.includes(k)), 3, 40);
  // timer_started: kronometre çalışıyorsa başladığı an (ISO); yalnızca sunucu yazar
  g.timer_started = typeof g.timer_started === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(g.timer_started) && !Number.isNaN(Date.parse(g.timer_started)) ? g.timer_started : null;
  return g;
}

/** Eski kayıtlarda olmayan ayarları varsayılanlarla tamamlar. */
function ensureSettings(db) {
  const s = db.settings || (db.settings = {});
  if (!Array.isArray(s.categories)) s.categories = [...DEFAULT_CATEGORIES];
  if (!Array.isArray(s.platforms)) s.platforms = [...DEFAULT_PLATFORMS];
  if (!Array.isArray(s.shelves)) s.shelves = [];
  if (typeof s.steam_id !== 'string') s.steam_id = '';
  if (typeof s.auto_playing !== 'boolean') s.auto_playing = true;
  if (!isObj(s.goals)) s.goals = {};
  if (!isObj(s.sync)) s.sync = {};
  if (!isObj(s.migrations)) s.migrations = {};
  if (!Array.isArray(s.steam_inbox)) s.steam_inbox = []; // Steam'de yeni görülen, siteye eklenmeyi bekleyen oyunlar
  if (!Array.isArray(s.alerts)) s.alerts = []; // fiyat / yeni oyun bildirimleri (en yeni başta)
  if (!Array.isArray(s.shares)) s.shares = []; // salt okunur paylaşım bağlantıları
  return s;
}

/* --- Salt okunur paylaşım --- */
const SHARE_SCOPES = ['shelf', 'wishlist', 'completed', 'kind', 'year', 'library', 'playing', 'backlog', 'dropped'];
const shareGames = (db, sh) => {
  const G = db.games;
  switch (sh.scope) {
    case 'shelf': return G.filter((g) => (g.shelves || []).includes(sh.value));
    case 'wishlist': return G.filter((g) => g.ownership === 'wishlist');
    case 'completed': return G.filter((g) => g.status === 'completed');
    case 'playing': return G.filter((g) => g.ownership === 'owned' && g.status === 'playing');
    case 'backlog': return G.filter((g) => g.ownership === 'owned' && g.status === 'backlog');
    case 'dropped': return G.filter((g) => g.status === 'dropped');
    case 'kind': return G.filter((g) => g.ownership === 'owned' && (g.categories || []).includes(sh.value));
    // Yıl: yalnızca o yıl başlanan / bitirilen / oynanan oyunlar (eklenen sayısı ayrıca, sayı olarak gider)
    case 'year': return G.filter((g) => (g.end_date || '').startsWith(sh.value) || (g.start_date || '').startsWith(sh.value)
      || Object.keys(g.playtime_months || {}).some((k) => k.startsWith(sh.value) && g.playtime_months[k].l > g.playtime_months[k].f)
      || (g.sessions || []).some((x) => (x.date || '').startsWith(sh.value) && x.hours));
    default: return G.filter((g) => g.ownership === 'owned');
  }
};
/** Paylaşılan oyunlarda yalnızca vitrine uygun alanlar: inceleme, günlük notları, hedef fiyat vb. gitmez. */
const PUBLIC_FIELDS = ['id', 'title', 'ownership', 'platform', 'categories', 'status', 'start_date', 'end_date', 'rating', 'cover_url', 'playtime_hours',
  'steam_appid', 'genres', 'release_year', 'metacritic', 'developer', 'description', 'steam_reviews', 'last_played', 'time_to_beat', 'price', 'sort_order', 'created_at'];
function publicGame(g, sh) {
  const o = {};
  for (const k of PUBLIC_FIELDS) o[k] = g[k];
  o.shelves = sh.scope === 'shelf' ? [sh.value] : [];
  // yıl özeti için yalnızca tarih + saat (notlar gitmez)
  o.sessions = sh.scope === 'year' ? (g.sessions || []).filter((x) => x.hours).map((x) => ({ id: x.id, date: x.date, hours: x.hours })) : [];
  o.playtime_months = sh.scope === 'year' ? g.playtime_months || {} : {};
  if (g.ownership === 'wishlist') o.platform = '';
  return o;
}
const shareLabel = (sh) => sh.label || ({ shelf: `Raf: ${sh.value}`, wishlist: 'İstek listesi', completed: 'Bitirdiklerim', kind: `${sh.value} oyunlarım`, year: `${sh.value} özeti`, library: 'Kütüphanem', playing: 'Şu an oynadıklarım', backlog: 'Sıradaki oyunlarım', dropped: 'Bıraktıklarım' })[sh.scope];

/** Hedef fiyatı, Steam fiyatının para birimiyle yazar ($12, 12 TL, 12€). */
const fmtTarget = (v, fmt) => {
  const n = Number(v).toLocaleString('tr-TR', { maximumFractionDigits: 2 });
  const f = String(fmt || '');
  if (f.includes('$')) return `$${n}`;
  if (f.includes('€')) return `${n}€`;
  return `${n} TL`;
};

/** Bildirim kaydı ekler (en fazla 40 tutulur). */
function pushAlert(db, alert) {
  const s = db.settings;
  s.alerts = [{ id: randomBytes(4).toString('hex'), at: new Date().toISOString(), seen: false, ...alert }, ...(s.alerts || [])].slice(0, 40);
}

/**
 * Tek seferlik veri düzeltmeleri (okumada bellekte uygulanır, ilk yazmada kalıcı olur).
 * wish_noplat: istek listesi platformsuz; farklı mağazalardan gelen aynı oyun tek kayıtta birleşir.
 */
/** v1 döneminden kalan kayıtlarda v2 alanları hiç yok: eksik alanları varsayılanla doldurur (yalnızca eksikleri; var olan değerlere dokunmaz). */
function fillGameDefaults(db) {
  if (!Array.isArray(db.games)) return;
  const defs = gameDefaults();
  for (const g of db.games) {
    if (!g || typeof g !== 'object') continue;
    for (const [k, v] of Object.entries(defs)) {
      if (k === 'title' || k === 'ownership' || k === 'status') continue;
      if (g[k] === undefined) g[k] = Array.isArray(v) ? [] : v && typeof v === 'object' ? {} : v;
    }
  }
}

function migrateDb(db) {
  fillGameDefaults(db);
  const m = db.settings.migrations;
  // kinds_v1: tür adları kısaldı (Lineer / Açık Dünya / Indie)
  if (!m.kinds_v1) {
    const RENAME = { 'Çizgisel Hikaye Oyunu': 'Lineer', 'Indie / Bağımsız': 'Indie' };
    const ren = (list) => cleanList((list || []).map((c) => RENAME[c] || c), 40, 60);
    db.settings.categories = cleanList([...DEFAULT_CATEGORIES, ...ren(db.settings.categories)], 40, 60);
    for (const g of db.games) if ((g.categories || []).some((c) => RENAME[c])) g.categories = cleanList(ren(g.categories), 12, 60);
    m.kinds_v1 = todayStr();
  }
  // wish_order_v1: istek listesi artık elle sıralanıyor; başlangıç sırası, şimdiye kadar görünen alfabetik düzen.
  // Diğer oyunların birbirine göre sırası değişmez (yalnızca numaralar 0..n olarak yeniden yazılır).
  if (!m.wish_order_v1) {
    const byOrd = (a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.id - b.id;
    const all = [...db.games].sort(byOrd);
    const wish = all.filter((g) => g.ownership === 'wishlist')
      .sort((a, b) => String(a.title).localeCompare(String(b.title), 'tr', { sensitivity: 'base' }));
    let w = 0;
    all.map((g) => (g.ownership === 'wishlist' ? wish[w++] : g)).forEach((g, i) => { g.sort_order = i; });
    m.wish_order_v1 = todayStr();
  }
  // played_order_v1: oynanan / açılmış / biten / bırakılan oyunlar da elle sıralanıyor; başlangıç, şimdiye kadarki alfabetik düzen.
  // Sıradaki (hiç açılmamış) oyunların ve istek listesinin sırası değişmez.
  if (!m.played_order_v1) {
    const grp = (g) => (g.ownership === 'wishlist' ? 5 : g.status === 'playing' ? 0
      : g.ownership === 'owned' && g.status === 'backlog' && !(g.playtime_hours > 0) ? 1 : g.status === 'backlog' ? 2 : g.status === 'completed' ? 3 : 4);
    const byOrd = (a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.id - b.id;
    const all = [...db.games].sort(byOrd);
    const byName = (a, b) => String(a.title).localeCompare(String(b.title), 'tr', { sensitivity: 'base' });
    const queues = new Map([0, 2, 3, 4].map((k) => [k, all.filter((g) => grp(g) === k).sort(byName)]));
    const out = all.map((g) => { const q = queues.get(grp(g)); return q ? q.shift() : g; });
    out.forEach((g, i) => { g.sort_order = i; });
    m.played_order_v1 = todayStr();
  }
  // library_merge_v1: Kütüphanem tek sıra (açılmış / hiç açılmamış ayrımı yok). Başlangıç, şimdiye kadar görünen düzen:
  // önce hiç açılmamışlar kendi sırasıyla, ardından açılmışlar kendi sırasıyla. Diğer oyunların sırası değişmez.
  if (!m.library_merge_v1) {
    const lib = (g) => g.ownership === 'owned' && g.status === 'backlog';
    const fresh = (g) => lib(g) && !(g.playtime_hours > 0);
    const byOrd = (a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.id - b.id;
    const all = [...db.games].sort(byOrd);
    const seq = [...all.filter(fresh), ...all.filter((g) => lib(g) && !fresh(g))];
    let k = 0;
    all.map((g) => (lib(g) ? seq[k++] : g)).forEach((g, i) => { g.sort_order = i; });
    m.library_merge_v1 = todayStr();
  }
  if (m.wish_noplat) return;
  const key = (t) => String(t).toLowerCase().replace(/ı/g, 'i').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
  const keep = new Map();
  const drop = new Set();
  const wish = db.games.filter((g) => g.ownership === 'wishlist')
    .sort((a, b) => (b.steam_appid ? 1 : 0) - (a.steam_appid ? 1 : 0) || a.sort_order - b.sort_order || a.id - b.id);
  for (const g of wish) {
    g.platform = '';
    const k = key(g.title);
    const main = k && keep.get(k);
    if (!main) { keep.set(k, g); continue; }
    for (const f of ['cover_url', 'developer', 'description', 'release_year', 'metacritic', 'steam_reviews', 'time_to_beat']) if (!main[f] && g[f]) main[f] = g[f];
    main.genres = cleanList([...(main.genres || []), ...(g.genres || [])], 10, 40);
    main.shelves = cleanList([...(main.shelves || []), ...(g.shelves || [])], 20, 40);
    drop.add(g.id);
  }
  if (drop.size) db.games = db.games.filter((g) => !drop.has(g.id));
  m.wish_noplat = todayStr();
}

function registerCustomValues(db, platform, categories, shelves = []) {
  const s = ensureSettings(db);
  const extraShelves = shelves.filter((c) => !s.shelves.some((x) => lower(x) === lower(c)));
  if (extraShelves.length) s.shelves = cleanList([...s.shelves, ...extraShelves], 40, 40);
  if (platform && !s.platforms.some((p) => lower(p) === lower(platform))) {
    s.platforms = cleanList([...s.platforms, platform], 40, 60);
  }
  const extra = categories.filter((c) => !s.categories.some((x) => lower(x) === lower(c)));
  if (extra.length) s.categories = cleanList([...s.categories, ...extra], 60, 60);
}

/** Verilen id'leri sıranın başına koyar; listede olmayanlar mevcut sıralarıyla sona eklenir. */
function applyOrder(db, ids) {
  if (!Array.isArray(ids)) throw new ApiError('Geçersiz sıralama verisi.', 422);
  const sorted = [...db.games].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  const remaining = new Map(sorted.map((g) => [g.id, g]));
  const final = [];
  for (const raw of ids) {
    const id = Number(raw);
    if (remaining.has(id)) { final.push(remaining.get(id)); remaining.delete(id); }
  }
  for (const g of sorted) if (remaining.has(g.id)) final.push(g);
  final.forEach((g, i) => { g.sort_order = i; });
}

function saveSettings(db, input) {
  if (!input || typeof input !== 'object') throw new ApiError('Geçersiz ayar verisi.', 422);
  const s = ensureSettings(db);
  if ('steam_id' in input) {
    const v = String(input.steam_id ?? '').trim();
    if (v && !/^7656119\d{10}$/.test(v)) throw new ApiError('Steam ID 7656119 ile başlayan 17 haneli bir sayı olmalıdır.', 422);
    s.steam_id = v;
  }
  if ('auto_playing' in input) s.auto_playing = !!input.auto_playing;
  if ('shelves' in input) s.shelves = cleanList(input.shelves, 40, 40);
  if ('goals' in input) {
    if (!isObj(input.goals)) throw new ApiError('Geçersiz hedef verisi.', 422);
    const goals = {};
    for (const [y, n] of Object.entries(input.goals)) {
      if (!/^\d{4}$/.test(y) || Number(y) < 2000 || Number(y) > 2100) continue;
      const v = intField(n, 0, 1000, 'Yıllık hedef');
      if (v) goals[y] = v;
    }
    s.goals = goals;
  }
  if ('site_title' in input) s.site_title = cut(clean(input.site_title), 80) || 'Oyun Listem';
  if ('private_mode' in input) s.private_mode = !!input.private_mode;
  if ('categories' in input) s.categories = cleanList(input.categories, 60, 60);
  if ('platforms' in input) s.platforms = cleanList(input.platforms, 40, 60);
}

const maxOrder = (db) => db.games.reduce((m, g) => Math.max(m, g.sort_order), -1);

/* ------------------------------------------------------------------ */
/* Uygulama                                                            */
/* ------------------------------------------------------------------ */
export function createApp({ store, getEnv }) {
  const adminPassword = () => {
    const p = getEnv('ADMIN_PASSWORD');
    return typeof p === 'string' && p.length > 0 ? p : null;
  };
  const passwordSignature = (pw) => sha256('oyunlistem|' + pw);

  async function loadDb() {
    const entry = await store.getWithMetadata('db', { type: 'json', consistency: 'strong' });
    if (entry && entry.data) { ensureSettings(entry.data); migrateDb(entry.data); return { db: entry.data, etag: entry.etag }; }
    const fresh = seedDb();
    await store.setJSON('db', fresh, { onlyIfNew: true });
    const again = await store.getWithMetadata('db', { type: 'json', consistency: 'strong' });
    if (again && again.data) { ensureSettings(again.data); migrateDb(again.data); return { db: again.data, etag: again.etag }; }
    ensureSettings(fresh);
    return { db: fresh, etag: null };
  }

  /** Oku → değiştir → yalnızca kimse araya girmediyse yaz (ETag ile), çakışmada yeniden dene. */
  async function mutate(fn) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const { db, etag } = await loadDb();
      const result = fn(db);
      const res = await store.setJSON('db', db, etag ? { onlyIfMatch: etag } : { onlyIfNew: true });
      if (!res || res.modified !== false) return { db, result };
      await sleep(80 * (attempt + 1));
    }
    throw new ApiError('Veri aynı anda başka bir cihazdan güncellendi; lütfen tekrar deneyin.', 409);
  }

  /* --- oturum --- */
  function cookieHeader(value, maxAge) {
    let c = `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax`;
    if (maxAge !== null) c += `; Max-Age=${maxAge}`;
    return c;
  }

  async function isAdmin(ctx) {
    if (ctx.admin !== null) return ctx.admin;
    ctx.admin = false;
    const raw = ctx.cookies[COOKIE];
    if (typeof raw !== 'string' || !/^[a-f0-9]{64}$/.test(raw)) return false;
    const pw = adminPassword();
    const key = 'auth/tok/' + sha256(raw);
    const rec = await store.get(key, { type: 'json', consistency: 'strong' });
    if (!rec) { ctx.setCookies.push(cookieHeader('', 0)); return false; }
    if (!pw || rec.expires_at < nowSec() || rec.pw_sig !== passwordSignature(pw)) {
      await store.delete(key);
      ctx.setCookies.push(cookieHeader('', 0));
      return false;
    }
    if (rec.remember && rec.expires_at - nowSec() < (SESSION_DAYS * 86400) / 2) {
      rec.expires_at = nowSec() + SESSION_DAYS * 86400;
      await store.setJSON(key, rec);
      ctx.setCookies.push(cookieHeader(raw, SESSION_DAYS * 86400));
    }
    ctx.admin = true;
    return true;
  }

  async function requireAdmin(ctx) {
    if (!(await isAdmin(ctx))) throw new ApiError('Bu işlem için yönetici girişi gerekli. Oturumunuzun süresi dolmuş olabilir.', 401);
  }

  async function login(ctx, password, remember) {
    const ipKey = 'auth/ip/' + sha256(ctx.ip);
    const cutoff = nowSec() - LOGIN_WINDOW_SEC;
    let attempts = (await store.get(ipKey, { type: 'json', consistency: 'strong' })) || [];
    attempts = Array.isArray(attempts) ? attempts.filter((t) => t > cutoff) : [];
    if (attempts.length >= LOGIN_MAX_ATTEMPTS) {
      const wait = attempts[0] + LOGIN_WINDOW_SEC - nowSec();
      throw new ApiError(`Çok fazla hatalı deneme yapıldı. ${Math.max(1, Math.ceil(wait / 60))} dakika sonra tekrar deneyin.`, 429);
    }

    const pw = adminPassword();
    if (!pw) {
      throw new ApiError('Yönetici şifresi henüz ayarlanmamış. Netlify panelinde ADMIN_PASSWORD ortam değişkenini ekleyip siteyi yeniden yayınlayın.', 503);
    }

    const ok = typeof password === 'string' && password.length > 0
      && timingSafeEqual(Buffer.from(sha256(password)), Buffer.from(sha256(pw)));
    if (!ok) {
      attempts.push(nowSec());
      await store.setJSON(ipKey, attempts);
      await sleep(400);
      const left = LOGIN_MAX_ATTEMPTS - attempts.length;
      throw new ApiError('Şifre hatalı.' + (left > 0 ? ` Kalan deneme hakkı: ${left}` : ''), 401);
    }

    await store.delete(ipKey);
    // Süresi dolmuş oturumları temizle
    try {
      const { blobs } = await store.list({ prefix: 'auth/tok/' });
      for (const b of blobs) {
        const r = await store.get(b.key, { type: 'json', consistency: 'strong' });
        if (!r || r.expires_at < nowSec()) await store.delete(b.key);
      }
    } catch (e) { /* temizlik başarısız olursa girişi engelleme */ }

    const raw = randomBytes(32).toString('hex');
    const ttl = remember ? SESSION_DAYS * 86400 : 12 * 3600;
    await store.setJSON('auth/tok/' + sha256(raw), {
      pw_sig: passwordSignature(pw),
      remember: !!remember,
      user_agent: cut(ctx.userAgent, 255),
      created_at: nowSec(),
      expires_at: nowSec() + ttl,
    });
    ctx.setCookies.push(cookieHeader(raw, remember ? ttl : null));
    ctx.cookies[COOKIE] = raw;
    ctx.admin = true;
  }

  async function logout(ctx) {
    const raw = ctx.cookies[COOKIE];
    if (typeof raw === 'string' && /^[a-f0-9]{64}$/.test(raw)) await store.delete('auth/tok/' + sha256(raw));
    ctx.setCookies.push(cookieHeader('', 0));
    ctx.admin = false;
  }

  async function logoutEverywhere(ctx) {
    const { blobs } = await store.list({ prefix: 'auth/tok/' });
    for (const b of blobs) await store.delete(b.key);
    ctx.setCookies.push(cookieHeader('', 0));
    ctx.admin = false;
  }

  /* --- yanıt --- */
  async function bootstrapPayload(ctx, dbArg) {
    const db = dbArg || (await loadDb()).db;
    const admin = await isAdmin(ctx);
    // Ziyaretçi modu yok: şifre girmeyen kimse hiçbir veriyi göremez.
    const locked = !admin;
    return {
      ok: true,
      version: APP_VERSION,
      isAdmin: admin,
      locked,
      defaultPassword: false,
      passwordConfigured: !!adminPassword(),
      today: todayStr(),
      settings: locked ? { site_title: db.settings.site_title, private_mode: true } : {
        site_title: db.settings.site_title,
        private_mode: true,
        goals: db.settings.goals || {},
        sync: db.settings.sync || {},
        shares: (db.settings.shares || []).map((sh) => ({ ...sh, label: shareLabel(sh) })),
        alerts: (db.settings.alerts || []).slice(0, 20),
      },
      pending: locked ? {} : {
        link: db.games.filter((g) => !g.steam_appid && !g.link_checked).length,
        meta: db.games.filter((g) => g.steam_appid && !g.meta_checked).length,
        kinds: db.games.filter((g) => g.steam_appid && (!g.kind_checked || g.kind_auto == null)).length,
        prices: db.games.filter((g) => g.ownership === 'wishlist' && g.steam_appid && !g.price).length,
      },
      categories: locked ? [] : db.settings.categories,
      platforms: locked ? [] : db.settings.platforms,
      shelves: locked ? [] : db.settings.shelves,
      games: locked ? [] : [...db.games].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id),
    };
  }

  /* --- işlemler --- */
  async function saveGame(input, order) {
    if (!input || typeof input !== 'object') throw new ApiError('Geçersiz oyun verisi.', 422);
    return mutate((db) => {
      const id = Number(input.id) || 0;
      let g;
      if (id > 0) {
        const existing = db.games.find((x) => x.id === id);
        if (!existing) throw new ApiError('Oyun bulunamadı (silinmiş olabilir).', 404);
        g = validateGame(input, existing);
        Object.assign(existing, g, { updated_at: nowStr() });
      } else {
        g = validateGame(input, gameDefaults());
        const now = nowStr();
        db.games.push({ id: db.nextId, ...g, sort_order: maxOrder(db) + 1, created_at: now, updated_at: now });
        db.nextId += 1;
      }
      registerCustomValues(db, g.platform, g.categories, g.shelves);
      if (Array.isArray(order)) applyOrder(db, order);
      return id > 0 ? id : db.nextId - 1;
    });
  }

  async function importBackup(data, mode) {
    if (!data || typeof data !== 'object' || !Array.isArray(data.games)) {
      throw new ApiError('Geçersiz yedek dosyası: "games" listesi bulunamadı.', 422);
    }
    return mutate((db) => {
      let next;
      if (mode === 'replace') {
        db.games = [];
        if (data.settings && typeof data.settings === 'object') {
          const s = data.settings;
          const picked = {};
          for (const k of ['site_title', 'private_mode', 'categories', 'platforms', 'steam_id', 'auto_playing', 'goals', 'shelves']) if (k in s) picked[k] = s[k];
          saveSettings(db, picked);
        }
        next = 0;
      } else {
        next = maxOrder(db) + 1;
      }
      const games = data.games.filter((g) => g && typeof g === 'object')
        .sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0));
      let imported = 0;
      let skipped = 0;
      for (const raw of games) {
        let g;
        try { g = validateGame(raw, gameDefaults()); } catch (e) { skipped++; continue; }
        const ts = (v) => (typeof v === 'string' && v.length <= 40 ? v : null);
        const now = nowStr();
        db.games.push({ id: db.nextId++, ...g, sort_order: next++, created_at: ts(raw.created_at) || now, updated_at: ts(raw.updated_at) || now });
        registerCustomValues(db, g.platform, g.categories, g.shelves);
        imported++;
      }
      return { imported, skipped };
    });
  }

  /** Birden çok oyunun yalnızca verilen alanlarını günceller (veri zenginleştirme için). */
  async function bulkUpdate(updates) {
    if (!Array.isArray(updates) || updates.length > 2000) throw new ApiError('Geçersiz toplu güncelleme verisi.', 422);
    return mutate((db) => {
      let updated = 0;
      const missing = [];
      for (const u of updates) {
        if (!isObj(u) || !isObj(u.game)) continue;
        const existing = db.games.find((x) => x.id === Number(u.id));
        if (!existing) { missing.push(u.id); continue; }
        const g = validateGame(u.game, existing);
        Object.assign(existing, g);
        registerCustomValues(db, g.platform, g.categories, g.shelves);
        updated++;
      }
      return { updated, missing };
    });
  }

  /** Oynama günlüğü: Steam ile eşitlenmeyen oyunlarda girilen saat toplam süreye eklenir. */
  async function addSession(input) {
    if (!isObj(input)) throw new ApiError('Geçersiz günlük verisi.', 422);
    const date = input.date;
    if (!validDate(date)) throw new ApiError('Geçersiz tarih (YYYY-AA-GG bekleniyor).', 422);
    if (date > todayStr(new Date(Date.now() + 86400000))) throw new ApiError('Gelecekteki bir tarih girilemez.', 422);
    let hours = null;
    if (input.hours !== null && input.hours !== undefined && input.hours !== '') {
      hours = num(input.hours);
      if (hours === null || hours <= 0 || hours > 24) throw new ApiError('Süre 0 ile 24 saat arasında olmalıdır.', 422);
      hours = Math.round(hours * 10) / 10;
    }
    const note = cut(String(typeof input.note === 'string' ? input.note : '').replace(/\r\n/g, '\n').trim(), 500);
    if (!hours && !note) throw new ApiError('Süre veya not girmelisin.', 422);
    return mutate((db) => {
      const g = db.games.find((x) => x.id === Number(input.game_id));
      if (!g) throw new ApiError('Oyun bulunamadı.', 404);
      const added = !!hours;
      const sessions = cleanSessions(g.sessions);
      sessions.unshift({ id: randomBytes(4).toString('hex'), date, hours, note, added });
      g.sessions = cleanSessions(sessions);
      if (added) g.playtime_hours = Math.round(((g.playtime_hours || 0) + hours) * 10) / 10;
      if (!g.last_played || date > g.last_played) g.last_played = date;
      g.updated_at = nowStr();
      return { added };
    });
  }
  /**
   * Kronometre (şu an oynanan oyunlar): başlat / durdur (süre oynama günlüğüne ve toplam süreye eklenir) / iptal.
   * Süre sunucunun saatiyle hesaplanır; günlük kaydının günü kronometrenin başladığı gündür (Türkiye saati).
   */
  const TIMER_MAX_H = 24;
  async function timerAction(input) {
    if (!isObj(input)) throw new ApiError('Geçersiz istek.', 422);
    const op = String(input.op || '');
    if (!['start', 'stop', 'cancel'].includes(op)) throw new ApiError('Geçersiz kronometre işlemi.', 422);
    let override = null;
    if (op === 'stop' && input.hours !== undefined && input.hours !== null && input.hours !== '') {
      override = num(input.hours);
      if (override === null || override <= 0 || override > TIMER_MAX_H) throw new ApiError(`Süre 0 ile ${TIMER_MAX_H} saat arasında olmalıdır.`, 422);
    }
    return mutate((db) => {
      const g = db.games.find((x) => x.id === Number(input.id));
      if (!g) throw new ApiError('Oyun bulunamadı.', 404);
      const now = new Date();
      if (op === 'start') {
        if (g.status !== 'playing') throw new ApiError('Kronometre yalnızca şu an oynanan oyunlarda başlatılabilir.', 422);
        if (g.timer_started) return { op, already: true };
        if (input.first) g.start_date = todayStr(now);
        g.timer_started = now.toISOString();
        g.updated_at = nowStr();
        return { op };
      }
      if (!g.timer_started) return { op, hours: 0, none: true }; // başka cihazdan zaten durdurulmuş
      const started = new Date(g.timer_started);
      g.timer_started = null;
      g.updated_at = nowStr();
      if (op === 'cancel') return { op };
      const ms = Math.max(0, now - started);
      if (ms < 60000 && override === null) return { op, hours: 0, short: true }; // 1 dakikadan kısa: eklenmez
      let hours = override !== null ? override : Math.min(TIMER_MAX_H, ms / 3600000);
      hours = Math.max(0.1, Math.round(hours * 10) / 10);
      const date = todayStr(started);
      const sessions = cleanSessions(g.sessions);
      sessions.unshift({ id: randomBytes(4).toString('hex'), date, hours, note: 'Kronometre', added: true });
      g.sessions = cleanSessions(sessions);
      g.playtime_hours = Math.round(((g.playtime_hours || 0) + hours) * 10) / 10;
      if (!g.last_played || date > g.last_played) g.last_played = date;
      return { op, hours };
    });
  }

  async function deleteSession(input) {
    if (!isObj(input)) throw new ApiError('Geçersiz istek.', 422);
    return mutate((db) => {
      const g = db.games.find((x) => x.id === Number(input.game_id));
      if (!g) throw new ApiError('Oyun bulunamadı.', 404);
      const sessions = cleanSessions(g.sessions);
      const i = sessions.findIndex((x) => x.id === String(input.session_id));
      if (i < 0) throw new ApiError('Günlük kaydı bulunamadı.', 404);
      const [rm] = sessions.splice(i, 1);
      if (rm.added && rm.hours) g.playtime_hours = Math.max(0, Math.round(((g.playtime_hours || 0) - rm.hours) * 10) / 10);
      g.sessions = sessions;
      g.updated_at = nowStr();
    });
  }

  /* --- eşitleme (Steam / IGDB) --- */
  const daysAgo = (n) => todayStr(new Date(Date.now() - n * 86400000));

  /** Hesaplanan yamaları tek yazımda uygular; oyunun updated_at değeri değişmez. */
  async function applyPatches(patches, part, message, extra = null) {
    return mutate((db) => {
      if (extra) extra(db);
      let changed = 0;
      for (const [id, patch] of patches) {
        const g = db.games.find((x) => x.id === id);
        if (!g) continue;
        Object.assign(g, validateGame(patch, g));
        changed++;
      }
      db.settings.sync[part] = { at: nowStr(), message };
      return changed;
    });
  }

  const pushSubject = () => getEnv('URL') || 'https://oyunlistem.heyaliriza.com';
  /** Yeni bildirimleri abone cihazlara gönderir; hata olursa eşitlemeyi bozmaz. */
  async function notify() {
    try { return await sendPushAll(store, pushSubject()); } catch (e) { console.error('[OyunListem] bildirim', e); return null; }
  }

  async function markSync(part, message, error = false) {
    await mutate((db) => { db.settings.sync[part] = { at: nowStr(), message, error }; });
  }

  /**
   * Tek bir eşitleme adımı. budgetMs dolunca durur; { done:false } dönerse tekrar çağrılmalı.
   */
  async function syncPart(part, budgetMs = 7000) {
    if (!SYNC_PARTS.includes(part)) throw new ApiError('Bilinmeyen eşitleme türü.', 422);
    const started = Date.now();
    const timeLeft = () => budgetMs - (Date.now() - started);
    const { db } = await loadDb();
    const today = todayStr();
    const patches = new Map();
    const put = (id, p) => patches.set(id, { ...(patches.get(id) || {}), ...p });
    const fail = async (msg) => { await markSync(part, msg, true); return { part, done: true, error: true, message: msg, changed: 0 }; };

    if (part === 'link') {
      // Steam numarası olmayan oyunları eşleştir: kapak adresinden ya da ada göre aramayla.
      const fromCover = (u) => { const m = /(?:steamstatic|steampowered|steamcdn)[^\s]*\/apps\/(\d+)\//.exec(u || ''); return m ? Number(m[1]) : null; };
      const todo = db.games.filter((g) => !g.steam_appid && !g.link_checked);
      const search = [];
      let linked = 0;
      for (const g of todo) {
        const appid = fromCover(g.cover_url) || null;
        if (appid) { put(g.id, { steam_appid: appid, link_checked: today }); linked++; } else search.push(g);
      }
      let searched = 0;
      let missing = 0;
      let limited = false;
      for (let i = 0; i < search.length && timeLeft() > 4500 && !limited; i += 3) {
        const group = search.slice(i, i + 3);
        const res = await Promise.allSettled(group.map((g) => steamFindByTitle(g.title)));
        res.forEach((r, k) => {
          if (r.status === 'rejected') { if (r.reason && [403, 429].includes(r.reason.status)) limited = true; return; }
          searched++;
          if (r.value) { put(group[k].id, { steam_appid: r.value.appid, link_checked: today }); linked++; } else { put(group[k].id, { link_checked: today }); missing++; }
        });
      }
      const left = search.length - searched;
      const progress = searched + (todo.length - search.length);
      const msg = todo.length
        ? `${linked} oyun Steam ile eşleşti${missing ? `, ${missing} oyun Steam’de yok` : ''}${left ? `, ${left} oyun kaldı` : ''}.${limited ? ' Steam istek sınırına takıldı; kalanlar sonra eşleşecek.' : ''}`
        : 'Tüm oyunlar eşleşmiş durumda.';
      await applyPatches(patches, part, msg);
      return { part, done: !left || limited || !progress, message: msg, changed: patches.size, remaining: left };
    }

    if (part === 'kinds') {
      // Steam etiketlerinden tür (Lineer / Açık Dünya / Indie) ekler; her oyuna bir kez, elle seçilenler silinmez.
      // Eski kayıtlar (kind_auto hiç hesaplanmamış): tür eklenmez, yalnızca Steam'in önerdiği türler “otomatik” işaretlenir.
      const todo = db.games.filter((g) => g.steam_appid && (!g.kind_checked || g.kind_auto == null));
      let i = 0;
      let added = 0;
      let error = null;
      while (i < todo.length && timeLeft() > 3000) {
        const group = todo.slice(i, i + 50);
        let tags;
        try { tags = await steamTagIds(group.map((g) => g.steam_appid)); } catch (e) { error = e; break; }
        i += group.length;
        for (const g of group) {
          const ids = tags.get(g.steam_appid);
          const cats = g.categories || [];
          if (g.kind_checked) { put(g.id, { kind_auto: ids ? gameKinds(ids).filter((k) => cats.includes(k)) : [] }); continue; }
          const extra = ids ? gameKinds(ids).filter((k) => !cats.includes(k)) : [];
          if (extra.length) added++;
          put(g.id, extra.length ? { categories: [...cats, ...extra], kind_checked: today, kind_auto: extra } : { kind_checked: today, kind_auto: [] });
        }
      }
      if (error && !patches.size) return fail('Steam etiketleri alınamadı: ' + error.message);
      const left = todo.length - i;
      const msg = todo.length ? `${added} oyuna tür eklendi (Lineer / Açık Dünya / Indie)${left ? `, ${left} oyun kaldı` : ''}.` : 'Tüm oyunların türü kontrol edilmiş.';
      await applyPatches(patches, part, msg);
      return { part, done: !left || !!error, message: msg, changed: patches.size, remaining: left };
    }

    if (part === 'prices') {
      const wish = db.games.filter((g) => g.ownership === 'wishlist' && g.steam_appid);
      let items;
      try { items = await steamStoreItems(wish.map((g) => g.steam_appid), { withPrice: true }); } catch (e) { return fail('Fiyatlar alınamadı: ' + e.message); }
      let onSale = 0;
      const hits = [];
      for (const g of wish) {
        const it = items.get(g.steam_appid);
        if (!it) continue;
        let price;
        if (it.price) {
          const prev = g.price && g.price.status === 'ok' ? g.price : null;
          const low = prev && prev.low < it.price.final ? prev : null;
          price = { status: 'ok', checked: today, ...it.price, low: low ? low.low : it.price.final, low_fmt: low ? low.low_fmt : it.price.fmt };
          if (it.price.discount > 0) onSale++;
        } else {
          price = { status: it.coming_soon ? 'soon' : it.free ? 'free' : 'none', checked: today };
        }
        const p = { price };
        // Hedef fiyat: altına inince bir kez bildir; fiyat hedefin üstüne çıkarsa yeniden kurulur.
        if (g.target_price != null && price.status === 'ok') {
          const hit = price.final / 100 <= g.target_price;
          if (hit && g.price_alerted !== price.final && !(g.price_alerted != null && price.final > g.price_alerted)) {
            p.price_alerted = price.final;
            hits.push({ type: 'price', game_id: g.id, title: 'Fiyat düştü', text: `${g.title} ${price.fmt} oldu (hedefin ${fmtTarget(g.target_price, price.fmt)}).` });
          } else if (!hit && g.price_alerted != null) p.price_alerted = null;
        }
        put(g.id, p);
      }
      const msg = `${patches.size} oyunun fiyatı kontrol edildi, ${onSale} oyun indirimde${hits.length ? `, ${hits.length} oyun hedef fiyatına indi` : ''}.`;
      await applyPatches(patches, part, msg, hits.length ? (d) => hits.forEach((h) => pushAlert(d, h)) : null);
      if (hits.length) await notify();
      return { part, done: true, message: msg, changed: patches.size };
    }

    if (part === 'meta') {
      // 1) Steam mağaza bilgisi (tür, yıl, açıklama, geliştirici, kullanıcı puanı): 50'şerlik tek istek.
      const todo = db.games.filter((g) => g.steam_appid && !g.meta_checked);
      const batch = todo.slice(0, 50);
      if (batch.length) {
        let items;
        try { items = await steamStoreItems(batch.map((g) => g.steam_appid), { withPrice: false }); } catch (e) { return fail('Oyun bilgileri alınamadı: ' + e.message); }
        for (const g of batch) {
          const it = items.get(g.steam_appid);
          const p = { meta_checked: today };
          if (it) {
            if (it.genres.length && !g.genres.length) p.genres = it.genres;
            if (it.release_year && !g.release_year) p.release_year = it.release_year;
            if (it.description && !g.description) p.description = it.description;
            if (it.developer && !g.developer) p.developer = it.developer;
            if (it.reviews) p.steam_reviews = it.reviews;
            if (it.cover_url && !g.cover_url) p.cover_url = it.cover_url;
          }
          put(g.id, p);
        }
      }
      // 2) Metacritic: oyun başına bir istek; Steam sınırına (403/429) takılınca durur, kalanlar sonra denenir.
      const mcTodo = db.games.filter((g) => g.steam_appid && !g.metacritic && !g.mc_checked);
      let mcDone = 0;
      let limited = false;
      for (let i = 0; i < mcTodo.length && timeLeft() > 3500 && !limited; i += 5) {
        const group = mcTodo.slice(i, i + 5);
        const res = await Promise.allSettled(group.map((g) => steamMetacritic(g.steam_appid)));
        res.forEach((r, k) => {
          const isLimit = r.status === 'rejected' && r.reason && [403, 429].includes(r.reason.status);
          if (isLimit) { limited = true; return; }
          const p = { mc_checked: today };
          if (r.status === 'fulfilled' && r.value) p.metacritic = r.value;
          put(group[k].id, p);
          mcDone++;
        });
      }
      const infoLeft = todo.length - batch.length;
      const mcLeft = mcTodo.length - mcDone;
      const done = !infoLeft && (!mcLeft || limited);
      const parts = [];
      if (batch.length) parts.push(`${batch.length} oyunun Steam bilgisi alındı`);
      if (mcDone) parts.push(`${mcDone} oyunda Metacritic kontrol edildi`);
      let msg = parts.length ? parts.join(', ') + '.' : 'Steam bilgileri güncel.';
      if (infoLeft) msg += ` ${infoLeft} oyun kaldı.`;
      else if (mcLeft && limited) msg += ` Steam istek sınırı nedeniyle ${mcLeft} oyunun Metacritic puanı sonraki eşitlemede alınacak.`;
      else if (mcLeft) msg += ` Metacritic için ${mcLeft} oyun kaldı.`;
      await applyPatches(patches, part, msg);
      return { part, done, message: msg, changed: patches.size, remaining: infoLeft + mcLeft };
    }
  }

  /** Gece çalışan zamanlanmış görev: tüm adımlar, toplam süre sınırıyla. */
  async function runAllSync(totalMs = 25000) {
    const started = Date.now();
    const report = [];
    for (const part of SYNC_PARTS) {
      let r;
      do {
        const left = totalMs - (Date.now() - started);
        if (left < 3000) { report.push({ part, skipped: 'süre doldu' }); break; }
        try { r = await syncPart(part, Math.min(left - 1000, 9000)); } catch (e) { r = { part, done: true, error: true, message: e.message }; }
        report.push(r);
      } while (r && !r.done);
    }
    return report;
  }

  /* --- yönlendirici --- */
  const POST_ACTIONS = ['login', 'logout', 'logout_all', 'save_game', 'delete_game', 'reorder', 'save_settings', 'import',
    'bulk_update', 'add_session', 'delete_session', 'timer', 'sync', 'steam_search', 'steam_lookup',
    'alerts_seen', 'push_subscribe', 'push_unsubscribe', 'push_test', 'share_create', 'share_delete'];

  async function handle(req, { ip = '0.0.0.0' } = {}) {
    const url = new URL(req.url);
    const action = url.searchParams.get('action') || '';
    const ctx = {
      ip,
      userAgent: req.headers.get('user-agent') || '',
      cookies: parseCookies(req.headers.get('cookie') || ''),
      setCookies: [],
      admin: null,
    };

    const respond = (data, status = 200, extra = {}) => {
      const headers = new Headers({
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store, max-age=0',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'same-origin',
        'X-Robots-Tag': 'noindex, nofollow, noarchive, nosnippet, noimageindex',
        ...extra,
      });
      for (const c of ctx.setCookies) headers.append('Set-Cookie', c);
      return new Response(typeof data === 'string' ? data : JSON.stringify(data), { status, headers });
    };

    try {
      let input = {};
      if (POST_ACTIONS.includes(action)) {
        if (req.method !== 'POST') throw new ApiError('Bu işlem POST isteği gerektirir.', 405);
        if (req.headers.get('x-oyunlistem') !== '1') throw new ApiError('Geçersiz istek başlığı.', 400);
        const origin = req.headers.get('origin');
        if (origin && origin !== 'null') {
          let originHost = '';
          try { originHost = new URL(origin).host; } catch (e) { /* geçersiz */ }
          if (originHost.toLowerCase() !== url.host.toLowerCase()) throw new ApiError('İstek reddedildi (farklı kaynak).', 403);
        }
        const text = await req.text();
        if (text) {
          try { input = JSON.parse(text); } catch (e) { throw new ApiError('Geçersiz JSON verisi.', 400); }
        }
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ApiError('Geçersiz JSON verisi.', 400);
      }

      switch (action) {
        case 'bootstrap':
          return respond(await bootstrapPayload(ctx));

        case 'login':
          await login(ctx, input.password, !!input.remember);
          return respond(await bootstrapPayload(ctx));

        case 'logout':
          await logout(ctx);
          return respond(await bootstrapPayload(ctx));

        case 'logout_all':
          await requireAdmin(ctx);
          await logoutEverywhere(ctx);
          return respond(await bootstrapPayload(ctx));

        case 'save_game': {
          await requireAdmin(ctx);
          const { db, result } = await saveGame(input.game, input.order);
          return respond({ ...(await bootstrapPayload(ctx, db)), savedId: result });
        }

        case 'delete_game': {
          await requireAdmin(ctx);
          const id = Number(input.id) || 0;
          const { db } = await mutate((d) => {
            const i = d.games.findIndex((g) => g.id === id);
            if (i < 0) throw new ApiError('Oyun bulunamadı (zaten silinmiş olabilir).', 404);
            d.games.splice(i, 1);
          });
          return respond(await bootstrapPayload(ctx, db));
        }

        case 'reorder': {
          await requireAdmin(ctx);
          const { db } = await mutate((d) => applyOrder(d, input.ids));
          return respond(await bootstrapPayload(ctx, db));
        }

        case 'save_settings': {
          await requireAdmin(ctx);
          const { db } = await mutate((d) => saveSettings(d, input.settings));
          return respond(await bootstrapPayload(ctx, db));
        }

        case 'export': {
          await requireAdmin(ctx);
          const { db } = await loadDb();
          const payload = {
            app: 'oyunlistem',
            version: APP_VERSION,
            exported_at: new Date().toISOString(),
            settings: { ...db.settings },
            games: [...db.games].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id),
          };
          const stamp = nowStr().replace(/[: ]/g, '-');
          return respond(JSON.stringify(payload, null, 2), 200, { 'Content-Disposition': `attachment; filename="oyunlistem-yedek-${stamp}.json"` });
        }

        case 'import': {
          await requireAdmin(ctx);
          const mode = input.mode === 'replace' ? 'replace' : 'merge';
          const { db, result } = await importBackup(input.backup, mode);
          return respond({ ...(await bootstrapPayload(ctx, db)), imported: result.imported, skipped: result.skipped });
        }

        case 'bulk_update': {
          await requireAdmin(ctx);
          const { db, result } = await bulkUpdate(input.updates);
          return respond({ ...(await bootstrapPayload(ctx, db)), updated: result.updated, missing: result.missing });
        }

        case 'timer': {
          await requireAdmin(ctx);
          const { db, result } = await timerAction(input);
          return respond({ ...(await bootstrapPayload(ctx, db)), timer: result });
        }

        case 'add_session': {
          await requireAdmin(ctx);
          const { db, result } = await addSession(input);
          return respond({ ...(await bootstrapPayload(ctx, db)), added: result.added });
        }

        case 'delete_session': {
          await requireAdmin(ctx);
          const { db } = await deleteSession(input);
          return respond(await bootstrapPayload(ctx, db));
        }

        case 'sync': {
          await requireAdmin(ctx);
          const r = await syncPart(String(input.part || ''), 7000);
          return respond({ ...(await bootstrapPayload(ctx)), sync: r });
        }

        case 'steam_search': {
          await requireAdmin(ctx);
          let results = [];
          try { results = await steamSearch(input.term); } catch (e) { throw new ApiError('Steam araması yapılamadı: ' + steamErrorText(e), 502); }
          return respond({ ok: true, results });
        }

        case 'steam_lookup': {
          await requireAdmin(ctx);
          const appid = Number(input.appid);
          if (!Number.isInteger(appid) || appid <= 0) throw new ApiError('Geçersiz Steam uygulama numarası.', 422);
          let it;
          try { it = (await steamStoreItems([appid], { withPrice: true })).get(appid); } catch (e) { throw new ApiError('Steam bilgileri alınamadı: ' + steamErrorText(e), 502); }
          if (!it) throw new ApiError('Bu oyun Steam mağazasında bulunamadı.', 404);
          let metacritic = null;
          let mcChecked = todayStr();
          try { metacritic = await steamMetacritic(appid); } catch (e) { mcChecked = null; /* sınırdaysa gece eşitlemesi tamamlar */ }
          return respond({
            ok: true,
            game: {
              title: it.name, steam_appid: appid, cover_url: it.cover_url, genres: it.genres, release_year: it.release_year,
              description: it.description, developer: it.developer, steam_reviews: it.reviews, metacritic, meta_checked: todayStr(), mc_checked: mcChecked,
              price: it.price ? { status: 'ok', checked: todayStr(), ...it.price, low: it.price.final, low_fmt: it.price.fmt }
                : { status: it.coming_soon ? 'soon' : it.free ? 'free' : 'none', checked: todayStr() },
            },
          });
        }

        case 'alerts_seen': {
          await requireAdmin(ctx);
          const { db } = await mutate((d) => {
            if (input.clear) d.settings.alerts = (d.settings.alerts || []).filter((a) => input.id && a.id !== String(input.id));
            else d.settings.alerts = (d.settings.alerts || []).map((a) => ({ ...a, seen: true }));
          });
          return respond(await bootstrapPayload(ctx, db));
        }

        case 'push_key': {
          await requireAdmin(ctx);
          const keys = await vapidKeys(store);
          return respond({ ok: true, publicKey: keys.publicKey, devices: await subscriptionCount(store) });
        }

        case 'push_subscribe': {
          await requireAdmin(ctx);
          try { await addSubscription(store, input.subscription, ctx.userAgent); } catch (e) { throw new ApiError(e.message, 422); }
          return respond({ ok: true, devices: await subscriptionCount(store) });
        }

        case 'push_unsubscribe': {
          await requireAdmin(ctx);
          await removeSubscription(store, input.endpoint);
          return respond({ ok: true, devices: await subscriptionCount(store) });
        }

        case 'push_test': {
          await requireAdmin(ctx);
          await mutate((d) => pushAlert(d, { type: 'test', title: 'OyunListem', text: 'Deneme bildirimi: bildirimler bu cihazda çalışıyor.' }));
          const r = await notify();
          return respond({ ok: true, ...(r || { sent: 0, failed: 1, removed: 0 }) });
        }

        case 'share_create': {
          await requireAdmin(ctx);
          const scope = String(input.scope || '');
          if (!SHARE_SCOPES.includes(scope)) throw new ApiError('Geçersiz paylaşım türü.', 422);
          let value = String(input.value ?? '').trim().slice(0, 60);
          if (scope === 'year' && !/^20\d\d$/.test(value)) throw new ApiError('Geçersiz yıl.', 422);
          if (scope === 'kind' && !DEFAULT_CATEGORIES.includes(value)) throw new ApiError('Geçersiz tür.', 422);
          if (scope === 'shelf' && !value) throw new ApiError('Bir raf seç.', 422);
          if (!['shelf', 'kind', 'year'].includes(scope)) value = '';
          const { db } = await mutate((d) => {
            if (d.settings.shares.length >= 20) throw new ApiError('En fazla 20 paylaşım bağlantısı olabilir; eskilerden birini sil.', 422);
            d.settings.shares.unshift({ id: randomBytes(4).toString('hex'), token: randomBytes(18).toString('base64url'), scope, value, label: softStr(input.label, 60), created: nowStr() });
          });
          return respond(await bootstrapPayload(ctx, db));
        }

        case 'share_delete': {
          await requireAdmin(ctx);
          const { db } = await mutate((d) => { d.settings.shares = d.settings.shares.filter((sh) => sh.id !== String(input.id)); });
          return respond(await bootstrapPayload(ctx, db));
        }

        case 'shared': {
          // Herkese açık, salt okunur: yalnızca bağlantının kapsamındaki oyunlar, vitrine uygun alanlarla.
          const tok = String(url.searchParams.get('t') || '');
          const { db } = await loadDb();
          const sh = /^[A-Za-z0-9_-]{20,40}$/.test(tok) && (db.settings.shares || []).find((x) => x.token.length === tok.length && timingSafeEqual(Buffer.from(x.token), Buffer.from(tok)));
          if (!sh) throw new ApiError('Bu paylaşım bağlantısı geçersiz ya da kaldırılmış.', 404);
          const games = shareGames(db, sh).map((g) => publicGame(g, sh));
          return respond({
            ok: true, isAdmin: false, locked: false,
            share: { label: shareLabel(sh), scope: sh.scope, value: sh.value, ...(sh.scope === 'year' ? { added: db.games.filter((g) => (g.created_at || '').startsWith(sh.value)).length } : {}) },
            settings: { site_title: db.settings.site_title, private_mode: true, goals: sh.scope === 'year' ? { [sh.value]: (db.settings.goals || {})[sh.value] } : {} },
            categories: DEFAULT_CATEGORIES, platforms: [], shelves: sh.scope === 'shelf' ? [sh.value] : [],
            games: games.sort((a, b) => a.sort_order - b.sort_order || a.id - b.id),
          });
        }

        case 'notifications': {
          // Service worker bildirim metnini buradan okur (bildirimler içeriksiz gönderilir).
          await requireAdmin(ctx);
          const { db } = await loadDb();
          const fresh = (db.settings.alerts || []).filter((a) => !a.seen && Date.now() - Date.parse(a.at) < 3 * 864e5);
          const last = fresh[0] || (db.settings.alerts || [])[0];
          const body = fresh.length > 1 ? fresh.slice(0, 4).map((a) => a.text).join('\n') : (last ? last.text : 'Yeni bir bildirim var.');
          return respond({ ok: true, title: fresh.length > 1 ? `${fresh.length} yeni bildirim` : (last ? last.title : 'OyunListem'), body, tag: last ? last.id : 'oyunlistem' });
        }

        default:
          throw new ApiError('Bilinmeyen işlem.', 404);
      }
    } catch (err) {
      if (err instanceof ApiError) return respond({ ok: false, error: err.message }, err.status);
      console.error('[OyunListem]', err);
      return respond({ ok: false, error: 'Sunucu hatası: ' + (err && err.message ? err.message : String(err)) }, 500);
    }
  }

  handle.runAllSync = runAllSync;
  return handle;
}

function parseCookies(header) {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k && !(k in out)) out[k] = part.slice(i + 1).trim();
  }
  return out;
}
