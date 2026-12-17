/**
 * Web Push (VAPID) — ek kütüphane olmadan.
 * Bildirimler içeriksiz gönderilir (şifreleme gerekmez); service worker metni /api?action=notifications'tan okur.
 * Anahtar çifti ilk kullanımda üretilir ve Blobs'ta saklanır (push/vapid).
 */
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

/** { publicKey (base64url, 65 bayt sıkıştırılmamış nokta), privateJwk } — yoksa üretir. */
export async function vapidKeys(store) {
  const have = await store.get('push/vapid', { type: 'json', consistency: 'strong' });
  if (have && have.publicKey && have.privateJwk) return have;
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' });
  const keys = { publicKey: b64url(Buffer.concat([Buffer.from([4]), fromB64url(jwk.x), fromB64url(jwk.y)])), privateJwk: jwk, created: new Date().toISOString() };
  await store.setJSON('push/vapid', keys, { onlyIfNew: true });
  return (await store.get('push/vapid', { type: 'json', consistency: 'strong' })) || keys;
}

/** ES256 imzalı VAPID JWT. */
export function vapidJwt(keys, endpoint, subject) {
  const aud = new URL(endpoint).origin;
  const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64url(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject }));
  const data = `${header}.${claims}`;
  const key = createPrivateKey({ key: keys.privateJwk, format: 'jwk' });
  const sig = sign('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' });
  return `${data}.${b64url(sig)}`;
}

/**
 * Tüm aboneliklere içeriksiz bildirim gönderir. Süresi dolan abonelikler (404/410) silinir.
 * Dönüş: { sent, failed, removed }
 */
export async function sendPushAll(store, subject, fetchImpl = fetch) {
  const subs = (await store.get('push/subs', { type: 'json', consistency: 'strong' })) || [];
  if (!subs.length) return { sent: 0, failed: 0, removed: 0 };
  const keys = await vapidKeys(store);
  const dead = new Set();
  let sent = 0;
  let failed = 0;
  await Promise.all(subs.map(async (s) => {
    try {
      const res = await fetchImpl(s.endpoint, {
        method: 'POST',
        headers: { TTL: '86400', Urgency: 'normal', 'Content-Length': '0', Authorization: `vapid t=${vapidJwt(keys, s.endpoint, subject)}, k=${keys.publicKey}` },
        signal: AbortSignal.timeout(5000),
      });
      if (res.status === 404 || res.status === 410) dead.add(s.endpoint);
      else if (res.ok) sent++;
      else failed++;
    } catch (e) { failed++; }
  }));
  if (dead.size) await store.setJSON('push/subs', subs.filter((s) => !dead.has(s.endpoint)));
  return { sent, failed, removed: dead.size };
}

/** Aboneliği ekler/günceller (endpoint'e göre tekil, en fazla 10 cihaz). */
export async function addSubscription(store, sub, userAgent = '') {
  const endpoint = String(sub && sub.endpoint || '');
  if (!/^https:\/\/[^\s"'<>`]+$/.test(endpoint) || endpoint.length > 1000) throw new Error('Geçersiz bildirim aboneliği.');
  const subs = ((await store.get('push/subs', { type: 'json', consistency: 'strong' })) || []).filter((s) => s.endpoint !== endpoint);
  subs.unshift({ endpoint, added: new Date().toISOString(), ua: String(userAgent).slice(0, 160) });
  await store.setJSON('push/subs', subs.slice(0, 10));
  return subs.length;
}

export async function removeSubscription(store, endpoint) {
  const subs = (await store.get('push/subs', { type: 'json', consistency: 'strong' })) || [];
  await store.setJSON('push/subs', subs.filter((s) => s.endpoint !== String(endpoint || '')));
}

export async function subscriptionCount(store) {
  return ((await store.get('push/subs', { type: 'json', consistency: 'strong' })) || []).length;
}
