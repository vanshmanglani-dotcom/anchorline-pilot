#!/usr/bin/env node
// Entry point. `node engine/main.js tick` runs one unattended check:
// read email -> reconcile with broker -> read news -> sell -> buy -> report -> save.
import fs from 'node:fs';
import { createAlpaca } from './alpaca.js';
import { createMailer } from './mail.js';
import { checkHoldings, createLLM, screenNews } from './brain.js';
import { collectNews, isNoise } from './news.js';
import { processInbox } from './conditions.js';
import { buildCandidates, reconcile, runEntries, runExits, syncPositions } from './trading.js';
import { buildReport, saveReport } from './report.js';
import { appendEquity, day, ensureSource, loadConfig, loadState, migrateSources, saveState, warn } from './state.js';
import { iso, log, now, num, nyDate, round } from './util.js';

const hhmm = (s) => { const [h, m] = String(s).split(':').map(Number); return h * 60 + m; };

function sessionInfo(state, cfg, clock) {
  const date = nyDate();
  const open = Boolean(clock?.is_open);
  const minutesToClose = open ? (new Date(clock.next_close) - now()) / 60000 : null;
  const cal = state.calendar_detail?.[date];
  const length = cal ? hhmm(cal.close) - hhmm(cal.open) : 390;
  return {
    date, open, minutesToClose,
    minutesSinceOpen: open ? length - minutesToClose : null,
    isFinalDay: date >= state.pilot.end_date,
    pilotOver: date > state.pilot.end_date,
  };
}

async function refreshCalendar(broker, state) {
  const today = nyDate();
  if (state.calendar.length && state.calendar.includes(today)) return;
  if (state.calendar.length && state.calendar_checked === today) return;
  const from = new Date(new Date(`${state.pilot.start_date}T12:00:00Z`).getTime() - 12 * 86400e3).toISOString().slice(0, 10);
  const to = new Date(now().getTime() + 20 * 86400e3).toISOString().slice(0, 10);
  const cal = await broker.getCalendar(from, to);
  state.calendar = cal.map((c) => c.date);
  state.calendar_detail = Object.fromEntries(cal.map((c) => [c.date, { open: c.open, close: c.close }]));
  state.calendar_checked = today;
}

async function maybeSendReport({ state, cfg, mailer, clock }) {
  if (!clock) return;
  let forDate; let due;
  if (clock.is_open) { forDate = nyDate(); due = true; } else {
    forDate = nyDate(clock.next_open);
    due = (new Date(clock.next_open) - now()) / 60000 <= cfg.report.send_minutes_before_open;
  }
  // After the last session of the pilot, the final report goes out straight away rather than before the next open.
  const pilotDone = !clock.is_open && nyDate() >= state.pilot.end_date && nyDate(clock.next_open) > state.pilot.end_date
    && state.trades.every((t) => !['open', 'closing', 'pending_entry'].includes(t.status));
  if (pilotDone) { forDate = `${state.pilot.end_date}-final`; due = true; }
  if (!due || state.reports.some((r) => r.date === forDate)) return;
  const final = pilotDone || forDate > state.pilot.end_date;
  if (final && state.final_report_sent) return;

  const report = buildReport(state, { forDate, final });
  const file = saveReport(forDate, report);
  const rec = { date: forDate, subject: report.subject, file, quiet: report.quiet, final, late: Boolean(clock.is_open) };
  if (!mailer.enabled) {
    state.unsent_report = { ...rec, built_at: iso(), error: 'The mailbox is not configured, so the report was written but not emailed.' };
    warn(state, 'Daily report was written but not emailed: the mailbox is not configured.');
    return;
  }
  try {
    const sent = await mailer.send({ to: cfg.people.report_recipient, subject: report.subject, text: report.text, html: report.html });
    state.reports.push({ ...rec, sent_at: iso(), message_id: sent.messageId, to: cfg.people.report_recipient });
    state.unsent_report = null;
    if (final) state.final_report_sent = true;
    log(`report sent: ${report.subject}`);
  } catch (e) {
    state.unsent_report = { ...rec, built_at: iso(), error: String(e.message).slice(0, 160) };
    warn(state, `Daily report could not be emailed: ${String(e.message).slice(0, 120)}`);
  }
}

export async function tick(overrides = {}) {
  const cfg = loadConfig();
  const state = loadState(cfg);
  const fast = Boolean(overrides.fast);
  migrateSources(state, cfg);
  state.health.ticks += 1;
  state.health.last_tick = iso();
  const costToday = (state.costs[nyDate()] ||= { runs: 0, llm_calls: 0, input_tokens: 0, output_tokens: 0, llm_usd: 0, infra_usd: 0 });
  costToday.runs += 1;

  let broker = overrides.broker || null;
  if (!broker) {
    try { broker = createAlpaca(); } catch (e) { warn(state, e.message); state.health.broker = 'not configured'; state.health.broker_ok = false; }
  }
  const mailer = overrides.mailer || await createMailer().catch((e) => { warn(state, `Mail setup failed: ${e.message}`); return { enabled: false }; });
  const llm = overrides.llm || createLLM(cfg, state);
  state.health.llm = llm.enabled ? llm.name : 'keyword rulebook (no AI key set)';
  if (!mailer.enabled) state.health.mail = 'not configured';

  let clock = null; let account = null; let positions = [];
  if (broker) {
    try {
      [clock, account, positions] = await Promise.all([broker.getClock(), broker.getAccount(), broker.getPositions()]);
      await refreshCalendar(broker, state);
      state.health.broker = 'ok (paper account)';
      state.health.broker_ok = true;
    } catch (e) {
      warn(state, `Could not reach the paper-trading account: ${String(e.message).slice(0, 140)}`);
      state.health.broker = 'error';
      state.health.broker_ok = false;
      clock = null;
    }
  }

  // Email first, so a change to the conditions applies before any trading in this check.
  await processInbox({ mailer, llm, cfg, state });

  if (clock && account) {
    const ctx = { broker, cfg, state, llm, account, fast };
    await reconcile(ctx);
    syncPositions({ cfg, state, positions, account });
    const sess = sessionInfo(state, cfg, clock);

    if (sess.open && sess.minutesSinceOpen < cfg.screen.no_entry_first_min) {
      // First minutes of the session: prices are erratic. Only manage existing positions now;
      // the news is read at the next check so that nothing from overnight is lost.
      await runExits(ctx, sess, new Map());
    } else if (sess.open) {
      const d = day(state, sess.date);
      const sinceBase = state.cursors.news_since ? new Date(state.cursors.news_since) : new Date(now().getTime() - 18 * 3600e3);
      const since = new Date(Math.max(sinceBase.getTime() - 3 * 60e3, now().getTime() - 18 * 3600e3)).toISOString();
      const { items, status } = await collectNews({ broker, cfg, since });
      state.feeds = { ...state.feeds, ...status };
      const fresh = items.filter((it) => it.url && it.published_at && !state.seen[it.id]);
      for (const it of fresh) ensureSource(state, cfg, it.source, it.source_label || state.sources[it.source]?.label, it.source_trust);
      for (const it of fresh) {
        state.seen[it.id] = Date.now();
        if (it.macro) { state.macro.items.push({ t: it.published_at, headline: it.headline, url: it.url }); continue; }
        if (it.symbols.length <= 2) for (const sym of it.symbols) (state.recent[sym] ||= []).push({ source: it.source, headline: it.headline, url: it.url, t: it.published_at });
      }
      state.macro.items = state.macro.items.slice(-8);
      d.news_read += fresh.length;

      const heldNow = new Set(state.trades.filter((t) => t.status === 'open').map((t) => t.symbol));
      const screenable = fresh
        .filter((it) => !it.macro && !it.filing && it.symbols.length >= 1 && it.symbols.length <= 2 && !isNoise(it.headline))
        .sort((a, b) => (heldNow.has(b.symbols[0]) - heldNow.has(a.symbols[0])) || (new Date(b.published_at) - new Date(a.published_at)))
        .slice(0, 400);
      const { verdicts, mode } = await screenNews(llm, screenable, state.conditions);
      d.screened += screenable.length;
      state.health.screening = mode;

      const { candidates, negatives } = buildCandidates({ cfg, state, items: fresh, verdicts, sess });
      // Standing instructions apply to stocks already held, not only to new buys.
      const instr = state.conditions.standing_instructions || [];
      const held = state.trades.filter((t) => t.status === 'open');
      const sig = JSON.stringify([instr.map((x) => x.text), held.map((t) => t.symbol)]);
      if (instr.length && held.length && state.cursors.holdings_sig !== sig) {
        const breaches = await checkHoldings(llm, held.map((t) => ({ symbol: t.symbol, headline: t.news.headline, price: t.last_price })), instr);
        ctx.instructionBreaches = new Map(breaches.map((b) => [b.symbol, b.why]));
        state.cursors.holdings_sig = sig;
      }
      await runExits(ctx, sess, negatives);
      ctx.account = await broker.getAccount().catch(() => account);
      await runEntries(ctx, sess, candidates);
      state.cursors.news_since = iso();

      try {
        [account, positions] = await Promise.all([broker.getAccount(), broker.getPositions()]);
        syncPositions({ cfg, state, positions, account });
      } catch { /* keep the earlier snapshot */ }
    }

    const posValue = positions.reduce((s, p) => s + num(p.market_value), 0);
    state.account = { equity: round(num(account.equity)), cash: round(num(account.cash)), positions_value: round(posValue), last_equity: round(num(account.last_equity)), updated_at: iso() };
    state.clock = { is_open: clock.is_open, next_open: clock.next_open, next_close: clock.next_close, checked_at: iso() };
    appendEquity({ t: iso(), equity: state.account.equity, cash: state.account.cash, market_open: Boolean(clock.is_open) });
  }

  await maybeSendReport({ state, cfg, mailer, clock });
  saveState(state);
  if (process.env.TICK_STATUS_FILE) fs.writeFileSync(process.env.TICK_STATUS_FILE, clock?.is_open ? 'open' : state.final_report_sent ? 'done' : 'closed');
  log(`tick done: market ${clock ? (clock.is_open ? 'open' : 'closed') : 'unknown'}, equity ${state.account.equity ?? 'n/a'}, open ${state.trades.filter((t) => t.status === 'open').length}, closed ${state.trades.filter((t) => t.status === 'closed').length}`);
  return state;
}

// Connectivity check. Prints which pieces are configured and reachable; places no orders.
async function selftest() {
  const cfg = loadConfig();
  const out = {};
  const present = (k) => (process.env[k] ? 'set' : 'MISSING');
  out.secrets = Object.fromEntries(['ALPACA_KEY_ID', 'ALPACA_SECRET_KEY', 'MAIL_USER', 'MAIL_APP_PASSWORD', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY'].map((k) => [k, present(k)]));
  let broker = null;
  try {
    broker = createAlpaca();
    const [acct, clock] = await Promise.all([broker.getAccount(), broker.getClock()]);
    out.broker = { ok: true, status: acct.status, equity: acct.equity, cash: acct.cash, market_open: clock.is_open, next_open: clock.next_open };
  } catch (e) { out.broker = { ok: false, error: String(e.message).slice(0, 200) }; }
  try {
    const stub = broker || { getNews: async () => { throw new Error('broker keys missing'); } };
    const { items, status } = await collectNews({ broker: stub, cfg, since: new Date(Date.now() - 6 * 3600e3).toISOString() });
    out.news = status;
    out.news_sample = items.slice(0, 5).map((i) => `${i.source} | ${i.symbols.join(',')} | ${i.headline.slice(0, 80)}`);
  } catch (e) { out.news = { ok: false, error: String(e.message) }; }
  try {
    const mailer = await createMailer();
    if (!mailer.enabled) out.mail = { ok: false, error: 'MAIL_USER / MAIL_APP_PASSWORD not set' };
    else { await mailer.verify(); out.mail = { ok: true }; }
  } catch (e) { out.mail = { ok: false, error: String(e.message).slice(0, 200) }; }
  try {
    const state = loadState(cfg);
    const llm = createLLM(cfg, state);
    if (!llm.enabled) out.llm = { ok: false, error: 'No ANTHROPIC_API_KEY or GEMINI_API_KEY set (the keyword rulebook will be used)' };
    else { const r = await llm.json({ system: 'Reply with JSON only.', user: 'Return {"ok":true}', maxTokens: 20 }); out.llm = { ok: Boolean(r?.ok), provider: llm.name, model: state.health.model, note: r?.ok ? undefined : state.health.warnings.slice(-1)[0] }; }
  } catch (e) { out.llm = { ok: false, error: String(e.message).slice(0, 200) }; }
  console.log(JSON.stringify(out, null, 2));
}

const cmd = process.argv[2];
if (import.meta.url === `file://${process.argv[1]}`) {
  if (cmd === 'tick') tick().catch((e) => { console.error('tick failed:', e); process.exit(1); });
  else if (cmd === 'selftest') selftest().catch((e) => { console.error(e); process.exit(1); });
  else { console.log('usage: node engine/main.js tick | selftest'); process.exit(cmd ? 1 : 0); }
}
