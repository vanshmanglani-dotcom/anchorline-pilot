// State lives in plain JSON files so every decision can be audited later.
// In production these files are committed to the repo's `data` branch after every run.
import fs from 'node:fs';
import path from 'node:path';
import { iso, now, nyDate } from './util.js';

export const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
export const dataDir = () => path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
export function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 1));
}

export function loadConfig() {
  const cfg = readJson(path.join(ROOT, 'config', 'pilot.json'));
  cfg.families = readJson(path.join(ROOT, 'config', 'families.json'));
  return cfg;
}

export function loadState(cfg) {
  const s = readJson(path.join(dataDir(), 'state.json'), {}) || {};
  s.version ||= 1;
  s.created_at ||= iso();
  s.pilot = cfg.pilot;
  s.people = cfg.people;
  s.families = cfg.families;
  s.infra_costs = cfg.infra_costs || [];
  s.conditions ||= { ...cfg.rules, standing_instructions: [], history: [] };
  for (const [k, v] of Object.entries(cfg.rules)) if (s.conditions[k] === undefined) s.conditions[k] = v;
  s.sources ||= {};
  for (const [key, def] of Object.entries(cfg.sources)) {
    s.sources[key] ||= { label: def.label, kind: def.kind, initial_trust: def.initial_trust, trust: def.initial_trust, trades: 0, wins: 0, losses: 0, pnl: 0, muted: false, history: [] };
    s.sources[key].label = def.label;
    s.sources[key].kind = def.kind;
  }
  s.trades ||= [];
  s.email_counts ||= { ignored: 0 };
  // Mail from senders who may not change the pilot is counted, never listed (it can be personal mail).
  s.emails = (s.emails || []).filter((e) => {
    if (e.verdict === 'ignored' && !e.subject) { s.email_counts.ignored += 1; return false; }
    return true;
  });
  s.decisions ||= [];
  s.seen ||= {};
  s.recent ||= {};
  s.cursors ||= {};
  s.days ||= {};
  s.costs ||= {};
  s.emails ||= [];
  s.reports ||= [];
  s.account ||= {};
  s.positions ||= [];
  s.clock ||= {};
  s.calendar ||= [];
  s.macro ||= { items: [] };
  s.feeds ||= {};
  s.health ||= {};
  s.health.warnings = [];
  s.health.ticks ||= 0;
  return s;
}

// Which publisher a news link really comes from, and its source record (created on first sight).
export function hostOf(url = '') {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}
export function publisherFor(cfg, url) {
  const host = hostOf(url);
  const known = cfg.publishers.known;
  const match = Object.keys(known).find((d) => host === d || host.endsWith(`.${d}`));
  if (match) return { key: known[match].key || `pub:${match}`, label: known[match].label || null, trust: known[match].trust ?? cfg.publishers.default_trust, host: match };
  return { key: host ? `pub:${host}` : 'pub:unknown', label: host || 'Unknown publisher', trust: cfg.publishers.default_trust, host };
}
export function ensureSource(state, cfg, key, label, trust, kind = 'publisher') {
  const t = trust ?? cfg.publishers.default_trust;
  state.sources[key] ||= { label: label || key, kind, initial_trust: t, trust: t, trades: 0, wins: 0, losses: 0, pnl: 0, muted: false, history: [] };
  return state.sources[key];
}
export function migrateSources(state, cfg) {
  // Earlier versions filed every Alpaca news item under "Benzinga". Re-file by the real publisher.
  const relabel = (obj, labelField) => {
    if (!obj?.url || !/^benzinga_/.test(obj.source || '')) return;
    const pub = publisherFor(cfg, obj.url);
    const src = ensureSource(state, cfg, pub.key, pub.label, pub.trust);
    const oldLabel = obj[labelField];
    obj.source = pub.key;
    if (labelField) obj[labelField] = src.label;
    return oldLabel;
  };
  for (const t of state.trades) {
    const old = relabel(t.news, 'source_label');
    if (old && t.reason) t.reason = t.reason.split(old).join(state.sources[t.news.source].label);
    for (const c of t.corroboration || []) relabel(c, 'source_label');
  }
  for (const d of state.decisions) relabel(d);
  for (const list of Object.values(state.recent)) for (const r of list) relabel(r);
  for (const k of Object.keys(state.sources)) if (/^benzinga_/.test(k) && !state.sources[k].trades) delete state.sources[k];
}

export function saveState(state) {
  // Keep the files small: prune caches and old logs.
  const cutoff = Date.now() - 5 * 86400e3;
  const clock = now().getTime();
  for (const [k, t] of Object.entries(state.seen)) if (t < cutoff) delete state.seen[k];
  const recentCut = clock - 48 * 3600e3;
  for (const [sym, list] of Object.entries(state.recent)) {
    const kept = list.filter((r) => new Date(r.t).getTime() > recentCut).slice(-6);
    if (kept.length) state.recent[sym] = kept; else delete state.recent[sym];
  }
  state.decisions = state.decisions.slice(-400);
  state.emails = state.emails.slice(-100);
  state.health.warnings = [...new Set(state.health.warnings)].slice(-10);
  state.updated_at = iso();
  writeJson(path.join(dataDir(), 'state.json'), state);
}

export function appendEquity(point) {
  const file = path.join(dataDir(), 'equity.json');
  const arr = readJson(file, []) || [];
  const last = arr[arr.length - 1];
  // Outside market hours, only record when something changed.
  if (last && !point.market_open && last.equity === point.equity && last.cash === point.cash) return;
  arr.push(point);
  writeJson(file, arr.slice(-3000));
}

export function day(state, date = nyDate()) {
  return (state.days[date] ||= { news_read: 0, screened: 0, entered: 0, exited: 0, skipped: {}, notes: [] });
}

export function decide(state, entry) {
  // `quiet` entries are counted in the day's statistics but not listed one by one.
  if (!entry.quiet) state.decisions.push({ t: iso(), ...entry });
  if (entry.action === 'skip') {
    const d = day(state);
    d.skipped[entry.bucket || 'other'] = (d.skipped[entry.bucket || 'other'] || 0) + 1;
  }
}

export function warn(state, msg) {
  state.health.warnings.push(msg);
}
