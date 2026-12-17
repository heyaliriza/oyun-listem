/**
 * OyunListem — her gece çalışan eşitleme (Netlify Scheduled Function)
 * Sırasıyla: Steam oynama süreleri, istek listesi fiyatları, eksik oyun bilgileri, başarımlar, bitirme süreleri.
 * Anahtarı olmayan adımlar atlanır ve ayarlardaki eşitleme durumuna not düşülür.
 */
import { getStore } from '@netlify/blobs';
import { createApp } from '../../src/app.mjs';

export default async () => {
  const app = createApp({
    store: getStore({ name: 'oyunlistem', consistency: 'strong' }),
    getEnv: (key) => Netlify.env.get(key),
  });
  const report = await app.runAllSync(25000);
  console.log('[OyunListem] gece eşitlemesi', JSON.stringify(report));
};

// Her gün 01:00 UTC = 04:00 Türkiye saati
export const config = {
  schedule: '0 1 * * *',
};
