/**
 * OyunListem — dış veri kaynakları
 *
 *  Steam Store (anahtarsız): oyun bilgileri, etiketler, kapak, fiyat, arama, Metacritic
 *  Steam Web API (STEAM_API_KEY + herkese açık oyun ayrıntıları): oynama süresi, son oynama, başarımlar
 *  IGDB (IGDB_CLIENT_ID + IGDB_CLIENT_SECRET, isteğe bağlı): tahmini bitirme süreleri
 */

const UA = 'OyunListem/1.0 (+kisisel oyun listesi)';
const API = 'https://api.steampowered.com';
const STORE = 'https://store.steampowered.com';
const ASSET_BASE = 'https://shared.akamai.steamstatic.com/store_item_assets/';

export class ExternalError extends Error {}

export async function fetchJSON(url, { method = 'GET', headers = {}, body, timeout = 8000 } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, { method, headers: { 'User-Agent': UA, Accept: 'application/json', ...headers }, body, signal: ctrl.signal });
    const text = await res.text();
    if (!res.ok) {
      const e = new ExternalError(`HTTP ${res.status}`);
      e.status = res.status;
      e.body = text.slice(0, 300);
      throw e;
    }
    try { return JSON.parse(text); } catch (e) { throw new ExternalError('Geçersiz JSON yanıtı'); }
  } catch (err) {
    if (err.name === 'AbortError') throw new ExternalError('Zaman aşımı');
    throw err;
  } finally {
    clearTimeout(t);
  }
}

const chunk = (arr, n) => { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; };
const round1 = (n) => Math.round(n * 10) / 10;

/* ------------------------------------------------------------------ */
/* Steam Store                                                          */
/* ------------------------------------------------------------------ */
let tagCache = null;
export async function steamTagNames() {
  if (tagCache) return tagCache;
  const d = await fetchJSON(`${API}/IStoreService/GetTagList/v1/?language=turkish`);
  const map = new Map();
  for (const t of (d.response && d.response.tags) || []) map.set(t.tagid, t.name);
  tagCache = map;
  return map;
}

/** Fiyat seçeneğini sade bir nesneye çevirir (null: satın alınamıyor / fiyat yok). */
export function parsePrice(opt) {
  if (!opt || opt.final_price_in_cents === undefined) return null;
  const final = Number(opt.final_price_in_cents);
  if (!Number.isFinite(final)) return null;
  const initial = opt.original_price_in_cents !== undefined ? Number(opt.original_price_in_cents) : final;
  const discount = Number(opt.discount_pct) || (initial > final ? Math.round((1 - final / initial) * 100) : 0);
  return {
    final,
    initial: Number.isFinite(initial) ? initial : final,
    discount: Math.max(0, Math.min(100, discount)),
    fmt: String(opt.formatted_final_price || ''),
    initial_fmt: String(opt.formatted_original_price || opt.formatted_final_price || ''),
  };
}

/**
 * Steam mağaza öğelerini toplu getirir (anahtar gerekmez).
 * Dönüş: Map(appid → { name, genres, release_year, description, developer, reviews, cover_url, price, free, coming_soon })
 */
export async function steamStoreItems(appids, { withPrice = true } = {}) {
  const ids = [...new Set(appids.map(Number).filter((x) => Number.isInteger(x) && x > 0))];
  const out = new Map();
  if (!ids.length) return out;
  const tags = await steamTagNames().catch(() => new Map());
  for (const part of chunk(ids, 50)) {
    const input = {
      ids: part.map((appid) => ({ appid })),
      context: { language: 'turkish', country_code: 'TR' },
      data_request: {
        include_assets: true, include_basic_info: true, include_release: true, include_reviews: true,
        include_tag_count: 6, include_all_purchase_options: withPrice,
      },
    };
    const d = await fetchJSON(`${API}/IStoreBrowseService/GetItems/v1/?input_json=${encodeURIComponent(JSON.stringify(input))}`, { timeout: 6000 });
    for (const it of (d.response && d.response.store_items) || []) {
      if (!it || it.success !== 1 || !it.appid) continue;
      const a = it.assets || {};
      let cover = '';
      if (a.asset_url_format && a.library_capsule) cover = ASSET_BASE + a.asset_url_format.replace('${FILENAME}', a.library_capsule);
      const tagList = (it.tags || []).slice().sort((x, y) => (y.weight || 0) - (x.weight || 0))
        .map((t) => tags.get(t.tagid)).filter(Boolean).slice(0, 4);
      const rel = it.release || {};
      const ts = rel.steam_release_date || rel.original_release_date || 0;
      const rv = it.reviews && (it.reviews.summary_filtered || it.reviews.summary_language_specific);
      const bi = it.basic_info || {};
      out.set(it.appid, {
        name: it.name || '',
        genres: tagList,
        release_year: ts ? new Date(ts * 1000).getUTCFullYear() : null,
        coming_soon: !!rel.is_coming_soon,
        description: String(bi.short_description || '').replace(/\s+/g, ' ').trim(),
        developer: ((bi.developers || [])[0] || {}).name || '',
        reviews: rv && rv.review_count ? { pct: rv.percent_positive, label: rv.review_score_label || '', count: rv.review_count } : null,
        cover_url: cover,
        free: !!it.is_free,
        price: withPrice ? parsePrice(it.best_purchase_option) : null,
      });
    }
  }
  return out;
}

/** Tek oyun için Metacritic puanı (appdetails; bulunamazsa null). */
export async function steamMetacritic(appid) {
  const d = await fetchJSON(`${STORE}/api/appdetails?appids=${Number(appid)}&cc=tr&l=turkish&filters=metacritic`, { timeout: 3000 });
  const e = d && d[String(appid)];
  if (!e || !e.success || !e.data || Array.isArray(e.data) || !e.data.metacritic) return null;
  const s = Number(e.data.metacritic.score);
  return Number.isInteger(s) && s > 0 && s <= 100 ? s : null;
}

/**
 * Steam mağazasında ada göre arama. Önce api.steampowered.com üzerindeki arama önerileri servisi
 * (istek sınırı çok daha geniş), olmazsa mağazanın eski arama uç noktası denenir.
 */
export async function steamSearch(term) {
  const q = String(term || '').trim().slice(0, 100);
  if (q.length < 2) return [];
  try {
    const input = {
      context: { language: 'turkish', country_code: 'TR' },
      search_term: q, max_results: 10,
      filters: { type_filters: { include_games: true } },
      data_request: { include_assets: true },
    };
    const d = await fetchJSON(`${API}/IStoreQueryService/SearchSuggestions/v1/?input_json=${encodeURIComponent(JSON.stringify(input))}`, { timeout: 4000 });
    const items = (d && d.response && d.response.store_items) || [];
    return items.filter((x) => x && x.success === 1 && x.appid && x.type === 0).slice(0, 10).map((x) => {
      const a = x.assets || {};
      const image = a.asset_url_format && a.small_capsule ? ASSET_BASE + a.asset_url_format.replace('${FILENAME}', a.small_capsule) : '';
      return { appid: x.appid, name: x.name, image };
    });
  } catch (e) {
    const d = await fetchJSON(`${STORE}/api/storesearch/?term=${encodeURIComponent(q)}&l=turkish&cc=TR`, { timeout: 4000 });
    return ((d && d.items) || []).filter((x) => x.type === 'app' && x.id).slice(0, 10)
      .map((x) => ({ appid: x.id, name: x.name, image: x.tiny_image || '' }));
  }
}

const titleKey = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[™®©]/g, '').replace(/[’'`]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
const titleCore = (s) => titleKey(s)
  .replace(/\b(game of the year|goty|definitive|complete|remastered|deluxe|standard|ultimate|enhanced|directors cut|digital|edition|ps4|ps5)\b/g, '')
  .replace(/\s+/g, ' ').trim();

/**
 * Bir oyun adının Steam'deki karşılığını bulur (yalnızca adı birebir uyuşan sonuç kabul edilir).
 * Dönüş: { appid, name } ya da null. Steam istek sınırında hata fırlatır.
 */
export async function steamFindByTitle(title) {
  const tries = [String(title).replace(/[™®]/g, '').trim()];
  const core = titleCore(title);
  if (core && core !== titleKey(tries[0])) tries.push(core);
  for (const term of tries) {
    const res = await steamSearch(term);
    const hit = res.find((r) => titleKey(r.name) === titleKey(title))
      || res.find((r) => core.length > 3 && titleCore(r.name) === core);
    if (hit) return { appid: hit.appid, name: hit.name };
  }
  return null;
}

/** Steam hata kodlarını kullanıcıya anlaşılır bir cümleye çevirir. */
export function steamErrorText(e) {
  if (e && (e.status === 403 || e.status === 429)) return 'Steam şu an çok fazla istek aldığı için geçici olarak yanıt vermiyor; birkaç dakika sonra tekrar dene.';
  return (e && e.message) || 'Bilinmeyen hata';
}

/* ------------------------------------------------------------------ */
/* Steam Web API (anahtar gerekli)                                      */
/* ------------------------------------------------------------------ */
/** Sahip olunan oyunlar: Map(appid → { minutes, last_played_ts }). Profil gizliyse hata verir. */
export async function steamOwnedGames(key, steamid) {
  const url = `${API}/IPlayerService/GetOwnedGames/v1/?key=${encodeURIComponent(key)}&steamid=${encodeURIComponent(steamid)}&include_played_free_games=1&include_appinfo=0&skip_unvetted_apps=0&format=json`;
  let d;
  try {
    d = await fetchJSON(url, { timeout: 6000 });
  } catch (e) {
    if (e.status === 401 || e.status === 403) throw new ExternalError('Steam API anahtarı geçersiz veya yetkisiz.');
    throw new ExternalError('Steam oyun listesi alınamadı: ' + e.message);
  }
  const games = d && d.response && d.response.games;
  if (!Array.isArray(games)) {
    throw new ExternalError('Steam oyun listesi boş döndü. Steam profilinde "Oyun ayrıntıları" herkese açık olmalı.');
  }
  const map = new Map();
  for (const g of games) map.set(g.appid, { minutes: Number(g.playtime_forever) || 0, last: Number(g.rtime_last_played) || 0 });
  return map;
}

/** Başarım durumu: { done, total } — oyunda başarım yoksa total: 0. */
export async function steamAchievements(key, steamid, appid) {
  const url = `${API}/ISteamUserStats/GetPlayerAchievements/v1/?key=${encodeURIComponent(key)}&steamid=${encodeURIComponent(steamid)}&appid=${Number(appid)}`;
  try {
    const d = await fetchJSON(url, { timeout: 3000 });
    const list = (d.playerstats && d.playerstats.achievements) || [];
    return { done: list.filter((a) => a.achieved === 1).length, total: list.length };
  } catch (e) {
    // "Requested app has no stats" → 400; başarımı olmayan oyun
    if (e.status === 400) return { done: 0, total: 0 };
    if (e.status === 403) throw new ExternalError('Başarımlar okunamadı: Steam profilinde "Oyun ayrıntıları" herkese açık olmalı.');
    throw e;
  }
}

/* ------------------------------------------------------------------ */
/* IGDB (isteğe bağlı)                                                  */
/* ------------------------------------------------------------------ */
let igdbTok = null;
async function igdbToken(id, secret) {
  if (igdbTok && igdbTok.exp > Date.now() + 60000) return igdbTok.token;
  const d = await fetchJSON(`https://id.twitch.tv/oauth2/token?client_id=${encodeURIComponent(id)}&client_secret=${encodeURIComponent(secret)}&grant_type=client_credentials`, { method: 'POST', timeout: 3000 });
  if (!d.access_token) throw new ExternalError('IGDB erişim anahtarı alınamadı.');
  igdbTok = { token: d.access_token, exp: Date.now() + (Number(d.expires_in) || 3600) * 1000 };
  return igdbTok.token;
}

async function igdbQuery(id, secret, endpoint, body) {
  const token = await igdbToken(id, secret);
  return fetchJSON(`https://api.igdb.com/v4/${endpoint}`, {
    method: 'POST',
    headers: { 'Client-ID': id, Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' },
    body,
    timeout: 3500,
  });
}

const normTitle = (s) => String(s || '').toLowerCase()
  .replace(/[™®©]/g, '').replace(/[’'`]/g, '').replace(/&/g, ' and ')
  .replace(/\b(edition|remastered|definitive|complete|goty|game of the year|deluxe|ultimate|directors cut|director's cut)\b/g, ' ')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * Bitirme süreleri. items: [{ key, steam_appid?, title }]
 * Dönüş: Map(key → { main, extra, complete } | null) — saat cinsinden.
 * result.tried: gerçekten aranabilen oyunların anahtarları (süre dolunca kalanlar sonraki çağrıya kalır).
 */
/** items → IGDB oyun numaraları: Steam numarasıyla toplu, olmayanlar ada göre tek tek. */
async function igdbGameIds(id, secret, items, deadline) {
  const tried = new Set();
  const gameIdFor = new Map(); // key → igdb game id
  const steamItems = items.filter((x) => x.steam_appid);
  for (const part of chunk(steamItems, 100)) {
    const uids = part.map((x) => `"${Number(x.steam_appid)}"`).join(',');
    let rows;
    try {
      rows = await igdbQuery(id, secret, 'external_games', `fields game,uid; where external_game_source = 1 & uid = (${uids}); limit 500;`);
    } catch (e) {
      if (e.status !== 400) throw e;
      rows = await igdbQuery(id, secret, 'external_games', `fields game,uid; where category = 1 & uid = (${uids}); limit 500;`);
    }
    const byUid = new Map(rows.map((r) => [String(r.uid), r.game]));
    for (const x of part) if (byUid.has(String(x.steam_appid))) { gameIdFor.set(x.key, byUid.get(String(x.steam_appid))); tried.add(x.key); }
  }
  for (const x of items.filter((i) => !gameIdFor.has(i.key))) {
    if (Date.now() > deadline) break;
    tried.add(x.key);
    const q = String(x.title).replace(/[™®©"\\]/g, '').trim().slice(0, 80);
    if (!q) continue;
    const rows = await igdbQuery(id, secret, 'games', `search "${q}"; fields id,name; limit 10;`);
    const want = normTitle(x.title);
    const hit = rows.find((r) => normTitle(r.name) === want);
    if (hit) gameIdFor.set(x.key, hit.id);
    await new Promise((r) => setTimeout(r, 260)); // IGDB: saniyede en fazla 4 istek
  }
  return { gameIdFor, tried };
}

export async function igdbTimes(id, secret, items, { deadline = Infinity } = {}) {
  const result = new Map();
  const { gameIdFor, tried } = await igdbGameIds(id, secret, items, deadline);
  const ids = [...new Set(gameIdFor.values())];
  const times = new Map();
  for (const part of chunk(ids, 200)) {
    const rows = await igdbQuery(id, secret, 'game_time_to_beats', `fields game_id,hastily,normally,completely; where game_id = (${part.join(',')}); limit 500;`);
    for (const r of rows) times.set(r.game_id, r);
  }
  const hrs = (s) => (Number(s) > 0 ? Math.max(0.5, Math.round((Number(s) / 3600) * 2) / 2) : null);
  for (const [key, gid] of gameIdFor) {
    const t = times.get(gid);
    if (t && (t.hastily || t.normally || t.completely)) result.set(key, { main: hrs(t.hastily || t.normally), extra: hrs(t.normally), complete: hrs(t.completely) });
    else result.set(key, null);
  }
  for (const k of tried) if (!result.has(k)) result.set(k, null);
  result.tried = tried;
  return result;
}

export const minutesToHours = (m) => round1((Number(m) || 0) / 60);

/* ---------------------------------------------------------------
 * Tür sekmeleri: Steam etiketlerinden Lineer / Açık Dünya / Indie
 * ------------------------------------------------------------- */
export const KINDS = ['Lineer', 'Açık Dünya', 'Indie'];
const TAG = {
  open: 1695, indie: 492, linear: 7250, story: 1742, single: 4182, multi: 3859,
  sandbox: 3810, survivalCraft: 1100689, roguelike: 1716, roguelite: 3959, actionAdventure: 4106,
};

/** Steam etiket numaraları, ağırlığa göre sıralı (anahtar gerekmez). Dönüş: Map(appid → [tagid]) */
export async function steamTagIds(appids) {
  const ids = [...new Set(appids.map(Number).filter((x) => Number.isInteger(x) && x > 0))];
  const out = new Map();
  for (const part of chunk(ids, 50)) {
    const input = { ids: part.map((appid) => ({ appid })), context: { language: 'english', country_code: 'TR' }, data_request: { include_tag_count: 20 } };
    const d = await fetchJSON(`${API}/IStoreBrowseService/GetItems/v1/?input_json=${encodeURIComponent(JSON.stringify(input))}`, { timeout: 6000 });
    for (const it of (d.response && d.response.store_items) || []) {
      if (!it || it.success !== 1 || !it.appid) continue;
      out.set(it.appid, (it.tags || []).slice().sort((x, y) => (y.weight || 0) - (x.weight || 0)).map((t) => t.tagid));
    }
  }
  return out;
}

/**
 * Etiketlerden tür çıkarır. Açık Dünya: "Open World" ilk 12 etikette. Indie: "Indie" etiketi.
 * Lineer: "Linear" etiketi ya da açık dünya etiketi hiç olmayan, tek kişilik, hikâyeli/aksiyon-macera,
 * sandbox / hayatta kalma / roguelike olmayan oyunlar. Emin olunamayanlar türsüz kalır.
 */
export function gameKinds(tagIds) {
  const r = (t) => { const i = tagIds.indexOf(t); return i < 0 ? 99 : i; };
  const out = [];
  if (r(TAG.open) < 12) out.push('Açık Dünya');
  if (r(TAG.indie) < 99) out.push('Indie');
  if (r(TAG.linear) < 99 || (r(TAG.open) === 99 && r(TAG.single) < 99 && r(TAG.multi) > r(TAG.single)
    && (r(TAG.story) < 99 || r(TAG.actionAdventure) < 12) && r(TAG.sandbox) === 99 && r(TAG.survivalCraft) === 99
    && Math.min(r(TAG.roguelike), r(TAG.roguelite)) >= 10)) out.push('Lineer');
  return out;
}

/* IGDB'den tür (Steam'de karşılığı olmayan oyunlar için): tema / tarz / oyun modu */
const IG = { openWorld: 38, indieGenre: 32, single: 1, multi: [2, 3, 4, 5, 6], linearGenres: [5, 8, 25, 31, 33], sandboxTheme: 33, strategy: [11, 15, 16] };

/** IGDB alanlarından Lineer / Açık Dünya / Indie. */
export function igdbKindsFrom(row) {
  const themes = row.themes || [];
  const genres = row.genres || [];
  const modes = row.game_modes || [];
  const out = [];
  const open = themes.includes(IG.openWorld);
  if (open) out.push('Açık Dünya');
  if (genres.includes(IG.indieGenre)) out.push('Indie');
  const single = modes.includes(IG.single);
  const multiOnly = !single && modes.some((m) => IG.multi.includes(m));
  if (!open && single && !multiOnly && !themes.includes(IG.sandboxTheme) && !genres.some((g) => IG.strategy.includes(g))
    && genres.some((g) => IG.linearGenres.includes(g)) && !modes.includes(5)) out.push('Lineer');
  return out;
}

/** items: [{ key, steam_appid?, title }] → Map(key → [türler] | null); result.tried */
export async function igdbKinds(id, secret, items, { deadline = Infinity } = {}) {
  const result = new Map();
  const { gameIdFor, tried } = await igdbGameIds(id, secret, items, deadline);
  const ids = [...new Set(gameIdFor.values())];
  const rows = new Map();
  for (const part of chunk(ids, 200)) {
    const got = await igdbQuery(id, secret, 'games', `fields id,themes,genres,game_modes; where id = (${part.join(',')}); limit 500;`);
    for (const r of got) rows.set(r.id, r);
  }
  for (const [key, gid] of gameIdFor) result.set(key, rows.has(gid) ? igdbKindsFrom(rows.get(gid)) : null);
  for (const k of tried) if (!result.has(k)) result.set(k, null);
  result.tried = tried;
  return result;
}
