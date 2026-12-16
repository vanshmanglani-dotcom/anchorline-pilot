// News and filings collection. Every source is wrapped so that one failing feed
// never stops the run. Each item keeps the public link it came from.
import { http, log, now } from './util.js';

const decode = (s = '') => s
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
  .replace(/&amp;/g, '&');
const clean = (s = '') => decode(decode(s)).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

export function parseFeed(xml = '') {
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>|<entry[\s>][\s\S]*?<\/entry>/g) || [];
  return blocks.map((b) => {
    const tag = (name) => {
      const m = b.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
      return m ? clean(m[1]) : '';
    };
    let link = tag('link');
    if (!/^https?:/.test(link)) {
      const m = b.match(/<link[^>]*href="([^"]+)"/i);
      link = m ? decode(m[1]) : link;
    }
    return {
      title: tag('title'),
      link,
      description: tag('description') || tag('summary') || tag('content'),
      date: tag('pubDate') || tag('updated') || tag('published') || tag('dc:date'),
      id: tag('guid') || tag('id') || link,
    };
  });
}

const TICKER_RE = /\(\s*(?:[^()]{0,40}?\b)?(?:NASDAQ|NYSE(?:\s+American|\s+Arca)?|AMEX|NasdaqGS|NasdaqGM|NasdaqCM|Nasdaq)\s*:\s*([A-Z]{1,5})\b/gi;
export function extractTickers(text = '') {
  const out = new Set();
  for (const m of text.matchAll(TICKER_RE)) {
    const t = m[1];
    if (t === t.toUpperCase()) out.add(t);
  }
  return [...out];
}

// Notices that mention a ticker but are not company events.
const NOISE_RE = /class action|investor alert|shareholder alert|shareholder rights|law offices?|law firm|lead plaintiff|securities fraud|investigation on behalf|reminds investors|deadline (alert|reminder)|encourages .* investors|rosen|pomerantz|levi & korsinsky/i;
export const isNoise = (headline = '') => NOISE_RE.test(headline);

function benzingaSource(author = '') {
  if (/newsdesk/i.test(author)) return 'benzinga_newsdesk';
  if (/insights/i.test(author)) return 'benzinga_insights';
  return 'benzinga_staff';
}

async function fromAlpaca(broker, since) {
  const raw = await broker.getNews({ start: since });
  return raw.map((n) => ({
    id: `bz:${n.id}`,
    source: benzingaSource(n.author),
    headline: clean(n.headline || ''),
    summary: clean(n.summary || '').slice(0, 500),
    url: n.url,
    symbols: (n.symbols || []).filter((s) => /^[A-Z]{1,5}$/.test(s)),
    published_at: n.created_at || n.updated_at,
    author: n.author || '',
  }));
}

async function fromWire(key, url, since) {
  const xml = await http(url, { raw: true, headers: { 'user-agent': 'Mozilla/5.0 (compatible; AnchorlinePilot/1.0)' }, retries: 1 });
  return parseFeed(xml)
    .map((it) => ({
      id: `${key}:${it.id}`,
      source: key,
      headline: it.title,
      summary: it.description.slice(0, 500),
      url: it.link,
      symbols: extractTickers(`${it.title} ${it.description}`),
      published_at: it.date ? new Date(it.date).toISOString() : null,
      author: '',
    }))
    .filter((it) => it.url && it.published_at && it.symbols.length && new Date(it.published_at) >= new Date(since));
}

let tickerMapCache = null;
async function secTickerMap(url, ua) {
  if (tickerMapCache) return tickerMapCache;
  const raw = await http(url, { headers: { 'user-agent': ua }, retries: 1, timeoutMs: 30000 });
  const map = {};
  for (const row of Object.values(raw || {})) {
    const cik = String(row.cik_str).padStart(10, '0');
    if (!map[cik]) map[cik] = row.ticker;
  }
  tickerMapCache = map;
  return map;
}

async function fromEdgar(cfg, since, ua) {
  const xml = await http(cfg.feeds.sec_edgar_8k, { raw: true, headers: { 'user-agent': ua }, retries: 1 });
  const entries = parseFeed(xml);
  if (!entries.length) return [];
  const map = await secTickerMap(cfg.feeds.sec_tickers, ua);
  const out = [];
  for (const e of entries) {
    const cik = (e.title.match(/\((\d{10})\)/) || [])[1];
    const ticker = cik && map[cik];
    if (!ticker || !/^[A-Z]{1,5}$/.test(ticker)) continue;
    const company = e.title.replace(/^8-K(\/A)?\s*-\s*/, '').replace(/\s*\(\d{10}\).*$/, '');
    const items = e.description.split(/Item\s+(?=\d\.\d{2}:)/).slice(1).map((s) => s.replace(':', '').trim());
    const published = e.date ? new Date(e.date).toISOString() : null;
    if (!published || new Date(published) < new Date(since)) continue;
    out.push({
      id: `sec:${e.id || e.link}`,
      source: 'sec_edgar_8k',
      headline: `8-K filed by ${company}${items.length ? `: ${items.slice(0, 3).join('; ')}` : ''}`,
      summary: e.description.slice(0, 400),
      url: e.link,
      symbols: [ticker],
      published_at: published,
      author: 'SEC EDGAR',
      filing: true,
    });
  }
  return out;
}

async function fromFed(url, since) {
  const xml = await http(url, { raw: true, headers: { 'user-agent': 'Mozilla/5.0 (compatible; AnchorlinePilot/1.0)' }, retries: 1 });
  return parseFeed(xml)
    .map((it) => ({
      id: `fed:${it.id}`,
      source: 'federal_reserve',
      headline: it.title,
      summary: it.description.slice(0, 400),
      url: it.link,
      symbols: [],
      published_at: it.date ? new Date(it.date).toISOString() : null,
      author: 'Federal Reserve',
      macro: true,
    }))
    .filter((it) => it.published_at && new Date(it.published_at) >= new Date(since));
}

// Returns { items, status } where status says which sources answered.
export async function collectNews({ broker, cfg, since, env = process.env }) {
  const ua = env.SEC_USER_AGENT || `AnchorlinePilot/1.0 (${env.MAIL_USER || 'student-project@example.com'})`;
  const jobs = {
    benzinga: () => fromAlpaca(broker, since),
    globenewswire: () => fromWire('globenewswire', cfg.feeds.globenewswire, since),
    prnewswire: () => fromWire('prnewswire', cfg.feeds.prnewswire, since),
    sec_edgar_8k: () => fromEdgar(cfg, since, ua),
    federal_reserve: () => fromFed(cfg.feeds.federal_reserve, since),
  };
  if (env.OFFLINE) for (const k of Object.keys(jobs)) if (k !== 'benzinga') delete jobs[k];
  const items = [];
  const status = {};
  await Promise.all(Object.entries(jobs).map(async ([name, fn]) => {
    try {
      const got = await fn();
      status[name] = { ok: true, count: got.length, checked_at: now().toISOString() };
      items.push(...got);
    } catch (e) {
      status[name] = { ok: false, error: String(e.message || e).slice(0, 160), checked_at: now().toISOString() };
      log(`news source ${name} failed: ${status[name].error}`);
    }
  }));
  items.sort((a, b) => new Date(b.published_at) - new Date(a.published_at));
  return { items, status };
}
