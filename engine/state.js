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
  s.conditions ||= { ...cfg.rules, standing_instructions: [], history: [] };
  for (const [k, v] of Object.entries(cfg.rules)) if (s.conditions[k] === undefined) s.conditions[k] = v;
  s.sources ||= {};
  for (const [key, def] of Object.entries(cfg.sources)) {
    s.sources[key] ||= { label: def.label, kind: def.kind, initial_trust: def.initial_trust, trust: def.initial_trust, trades: 0, wins: 0, losses: 0, pnl: 0, muted: false, history: [] };
    s.sources[key].label = def.label;
    s.sources[key].kind = def.kind;
  }
  s.trades ||= [];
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
