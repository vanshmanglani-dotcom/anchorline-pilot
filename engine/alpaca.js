// Alpaca PAPER trading client.
// The trading host is hard-coded to the paper endpoint, and live keys are refused,
// so this system cannot touch a live account or real money.
import { http } from './util.js';

const TRADE = 'https://paper-api.alpaca.markets';
const DATA = 'https://data.alpaca.markets';

export function createAlpaca(env = process.env) {
  const keyId = (env.ALPACA_KEY_ID || '').trim();
  const secret = (env.ALPACA_SECRET_KEY || '').trim();
  if (!keyId || !secret) throw new Error('Alpaca paper keys are not set (ALPACA_KEY_ID / ALPACA_SECRET_KEY).');
  if (/^AK/i.test(keyId)) throw new Error('This looks like a LIVE Alpaca key. Only paper-trading keys are allowed.');
  const headers = { 'APCA-API-KEY-ID': keyId, 'APCA-API-SECRET-KEY': secret, 'content-type': 'application/json' };
  const t = (path, opts = {}) => http(TRADE + path, { headers, ...opts });
  const d = (path, opts = {}) => http(DATA + path, { headers, ...opts });

  return {
    mode: 'paper',
    getAccount: () => t('/v2/account'),
    getClock: () => t('/v2/clock'),
    getCalendar: (start, end) => t(`/v2/calendar?start=${start}&end=${end}`),
    getPositions: () => t('/v2/positions'),
    getOrder: (id) => t(`/v2/orders/${id}`),
    listOrders: (after) => t(`/v2/orders?status=all&limit=500&direction=asc${after ? `&after=${encodeURIComponent(after)}` : ''}`),
    getAsset: (symbol) => t(`/v2/assets/${encodeURIComponent(symbol)}`),
    submitOrder: ({ symbol, qty, side, clientOrderId }) => t('/v2/orders', {
      method: 'POST', retries: 0,
      body: { symbol, qty: String(qty), side, type: 'market', time_in_force: 'day', client_order_id: clientOrderId },
    }),
    closePosition: (symbol) => t(`/v2/positions/${encodeURIComponent(symbol)}`, { method: 'DELETE', retries: 0 }),
    async getNews({ start, limit = 50, pages = 3 }) {
      const out = [];
      let token = '';
      for (let i = 0; i < pages; i++) {
        const q = new URLSearchParams({ start, sort: 'desc', limit: String(limit), include_content: 'false', exclude_contentless: 'false' });
        if (token) q.set('page_token', token);
        const res = await d(`/v1beta1/news?${q}`);
        out.push(...(res?.news || []));
        token = res?.next_page_token;
        if (!token) break;
      }
      return out;
    },
    async getSnapshots(symbols) {
      const out = {};
      for (let i = 0; i < symbols.length; i += 50) {
        const chunk = symbols.slice(i, i + 50);
        try {
          const res = await d(`/v2/stocks/snapshots?symbols=${encodeURIComponent(chunk.join(','))}&feed=iex`);
          Object.assign(out, res?.snapshots || res || {});
        } catch (e) {
          // One bad symbol can fail a batch; fall back to one by one.
          for (const s of chunk) {
            try {
              const r = await d(`/v2/stocks/snapshots?symbols=${encodeURIComponent(s)}&feed=iex`);
              Object.assign(out, r?.snapshots || r || {});
            } catch { /* skip symbol */ }
          }
        }
      }
      return out;
    },
  };
}
