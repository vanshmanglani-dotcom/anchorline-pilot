// Small shared helpers. No dependencies.

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
export const round = (x, d = 2) => {
  const n = Number(x);
  if (!Number.isFinite(n)) return 0;
  const p = 10 ** d;
  return Math.round(n * p) / p;
};
export const num = (x, fallback = 0) => {
  const n = Number(x);
  return Number.isFinite(n) ? n : fallback;
};

// The engine's clock. MOCK_NOW lets the offline simulation move time.
export function now() {
  return process.env.MOCK_NOW ? new Date(process.env.MOCK_NOW) : new Date();
}
export const iso = (d = now()) => new Date(d).toISOString();

// Calendar date in New York (the exchange's time zone), as YYYY-MM-DD.
export function nyDate(d = now()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(d));
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function fmtIST(d) {
  if (!d) return '';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true,
  }).format(new Date(d)) + ' IST';
}
export function fmtET(d) {
  if (!d) return '';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: true,
  }).format(new Date(d)) + ' ET';
}
export const money = (x) => {
  const n = num(x);
  return (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};
export const pct = (x, d = 2) => `${num(x) >= 0 ? '+' : ''}${round(x, d).toFixed(d)}%`;

export function log(...args) {
  console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...args);
}

// fetch with a timeout and a couple of retries on network errors / 5xx / 429.
export async function http(url, { method = 'GET', headers = {}, body, timeoutMs = 20000, retries = 2, raw = false } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method, headers, signal: ctrl.signal,
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      });
      clearTimeout(timer);
      const text = await res.text();
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} ${method} ${url.split('?')[0]}: ${text.slice(0, 300)}`);
        err.status = res.status;
        err.body = text;
        if ((res.status >= 500 || res.status === 429) && attempt < retries) {
          lastErr = err;
          await sleep(800 * (attempt + 1));
          continue;
        }
        throw err;
      }
      if (raw) return text;
      return text ? JSON.parse(text) : null;
    } catch (e) {
      clearTimeout(timer);
      lastErr = e;
      if (e.status && e.status < 500 && e.status !== 429) throw e;
      if (attempt < retries) await sleep(800 * (attempt + 1));
    }
  }
  throw lastErr;
}

export function maskEmail(addr = '') {
  const m = String(addr).toLowerCase().match(/^([^@]+)@(.+)$/);
  if (!m) return 'unknown sender';
  return `${m[1].slice(0, 1)}***@${m[2]}`;
}

export function uid(prefix = 't') {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function escapeHtml(s = '') {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
