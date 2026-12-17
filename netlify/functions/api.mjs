/**
 * OyunListem — Netlify Function (/api)
 * Yönetici şifresi Netlify ortam değişkeninden okunur: ADMIN_PASSWORD
 */
import { getStore } from '@netlify/blobs';
import { createApp } from '../../src/app.mjs';

export default async (req, context) => {
  const app = createApp({
    store: getStore({ name: 'oyunlistem', consistency: 'strong' }),
    getEnv: (key) => Netlify.env.get(key),
  });
  return app(req, { ip: context.ip || '0.0.0.0' });
};

export const config = {
  path: '/api',
  method: ['GET', 'POST'],
};
