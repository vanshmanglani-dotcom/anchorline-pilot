// The daily email to Karthik, sent each evening before the US market opens.
import fs from 'node:fs';
import path from 'node:path';
import { escapeHtml as h, fmtIST, iso, money, num, pct, round } from './util.js';
import { dataDir } from './state.js';

const longDate = (d) => /final/.test(d) ? 'end of pilot' : new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(`${d}T12:00:00-05:00`));

function quietReason(state, since) {
  const dates = Object.keys(state.days).filter((d) => d >= since.slice(0, 10)).sort();
  const skipped = {};
  let read = 0;
  for (const d of dates) {
    read += state.days[d].news_read || 0;
    for (const [k, v] of Object.entries(state.days[d].skipped || {})) skipped[k] = (skipped[k] || 0) + v;
  }
  const c = state.conditions;
  const parts = [];
  if (c.trading_halted) parts.push('New buying is paused under the current pilot conditions.');
  if (!state.health.broker_ok) parts.push('The system could not reach the paper-trading account, so it did not trade.');
  if (!state.reports.length && read === 0) parts.push(`This is the system's first report. It went live at ${fmtIST(state.created_at)} and no market session has run under it yet, so there is nothing to buy or sell so far.`);
  else if (read === 0) parts.push('No market session has run since the last report, or no news arrived from the sources the system follows.');
  else {
    const top = Object.entries(skipped).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => `${v} ${k}`);
    parts.push(`The system read ${read} news items and none met the bar for a trade${top.length ? ` (${top.join(', ')})` : ''}. A trade without a good reason is worse than no trade.`);
  }
  return parts.join(' ');
}

export function buildReport(state, { forDate, final = false }) {
  const last = state.reports[state.reports.length - 1];
  const since = last?.sent_at || state.created_at;
  const a = state.account;
  const start = state.pilot.start_equity;
  const equity = num(a.equity, start);
  const closed = state.trades.filter((t) => t.status === 'closed');
  const open = state.trades.filter((t) => ['open', 'closing'].includes(t.status));
  const boughtSince = state.trades.filter((t) => t.entry_time && t.entry_time > since && t.status !== 'void');
  const soldSince = closed.filter((t) => t.exit_time > since);
  const earlierOpen = open.filter((t) => !(t.entry_time > since));
  const quiet = boughtSince.length === 0 && soldSince.length === 0;
  const wins = closed.filter((t) => t.pnl > 0).length;
  const realized = closed.reduce((s, t) => s + num(t.pnl), 0);
  const changes = state.conditions.history.filter((x) => x.t > since);
  const today = Object.keys(state.costs).sort().slice(-1)[0];
  const cost = today ? state.costs[today] : null;
  const totalCost = Object.values(state.costs).reduce((s, c) => s + num(c.llm_usd) + num(c.infra_usd), 0);

  const subject = `${final ? 'Final report' : 'Daily report'} | Anchorline news-driven pilot | ${longDate(forDate)}${quiet && !final ? ' | no trades' : ''}`;

  const T = [];
  const H = [];
  const sec = (title) => { T.push('', title.toUpperCase()); H.push(`<h3 style="margin:22px 0 6px;font:600 15px Arial,sans-serif;color:#1c2b33">${h(title)}</h3>`); };
  const p = (text) => { T.push(text); H.push(`<p style="margin:6px 0;font:14px/1.5 Arial,sans-serif;color:#222">${h(text)}</p>`); };
  const item = (text, links = []) => {
    T.push(`- ${text}${links.map((l) => `\n  ${l.label}: ${l.url}`).join('')}`);
    H.push(`<p style="margin:8px 0 8px 12px;font:14px/1.5 Arial,sans-serif;color:#222">&bull; ${h(text)}${links.map((l) => ` <a href="${h(l.url)}">${h(l.label)}</a>`).join('')}</p>`);
  };

  p('Karthik,');
  p(final
    ? `The pilot window has closed. This is the final report from the automated system.`
    : `This is the automated report ahead of the US market open on ${longDate(forDate)}. It covers everything since ${fmtIST(since)}.`);

  sec('Portfolio');
  p(`Value ${money(equity)} (${pct(((equity / start) - 1) * 100)} since the $${start.toLocaleString('en-US')} start). Cash ${money(a.cash)}. ${open.length} open position${open.length === 1 ? '' : 's'}.`);
  p(`Completed trades: ${closed.length} of the ${state.pilot.target_completed_trades} the committee needs (${wins} gained, ${closed.length - wins} lost; realised result ${money(realized)}).`);

  if (quiet) {
    sec('Nothing was bought or sold');
    p(quietReason(state, since));
  }
  if (boughtSince.length) {
    sec(`Bought (${boughtSince.length})`);
    for (const t of boughtSince) item(`${t.symbol}: ${t.reason}`, [{ label: 'news link', url: t.news.url }, ...(t.corroboration || []).map((c) => ({ label: 'supporting link', url: c.url }))]);
  }
  if (soldSince.length) {
    sec(`Sold (${soldSince.length})`);
    for (const t of soldSince) item(`${t.symbol}: sold ${t.qty_bought || t.qty} shares, the last at ${money(t.exit_price)} (bought at ${money(t.entry_price)}). Result ${money(t.pnl)} (${pct(t.pnl_pct)}). Reason for selling: ${t.exit_reason}. ${t.exit_detail || ''} Original reason for buying: "${t.news.headline}".`, [{ label: 'news link', url: t.news.url }, ...(t.exit_news ? [{ label: 'exit news link', url: t.exit_news.url }] : [])]);
  }
  sec('What happened to earlier trades');
  if (!earlierOpen.length && !closed.filter((t) => !(t.exit_time > since)).length) p('There are no earlier trades yet.');
  for (const t of earlierOpen) item(`${t.symbol} (still held, trading day ${t.sessions_held || 1}): bought at ${money(t.entry_price)}, now ${money(t.last_price)}, ${pct(t.unrealized_pct)} (${money(t.unrealized)}). Bought on: "${t.news.headline}".`, [{ label: 'news link', url: t.news.url }]);
  const older = closed.filter((t) => !(t.exit_time > since));
  if (older.length) p(`${older.length} trade${older.length === 1 ? '' : 's'} closed before the last report: ${older.filter((t) => t.pnl > 0).length} gained and ${older.filter((t) => t.pnl <= 0).length} lost, for ${money(older.reduce((s, t) => s + num(t.pnl), 0))} in total. Every one is listed with its reason on the dashboard.`);

  sec('What the system has learned about its sources');
  const used = Object.values(state.sources).filter((s) => s.trades > 0);
  if (!used.length) p('No trade has closed yet, so source trust is unchanged from its starting values.');
  for (const s of used) item(`${s.label}: trust ${s.initial_trust} at the start, ${s.trust} now, after ${s.trades} closed trade${s.trades === 1 ? '' : 's'} (${s.wins} gained, ${s.losses} lost).${s.muted ? ' This source is now muted: its news no longer triggers trades.' : ''}`);

  sec('Pilot conditions in force');
  const c = state.conditions;
  p(`No single stock above ${c.max_position_pct}% of the portfolio. Sell within ${c.max_hold_days} trading days. Keep at least ${c.min_cash_pct}% in cash. At most ${c.max_new_positions_per_day} new positions a day.${c.trading_halted ? ' New buying is currently PAUSED.' : ''}${(c.banned_symbols || []).length ? ` Not trading: ${c.banned_symbols.join(', ')}.` : ''}`);
  for (const s of c.standing_instructions || []) item(`Standing instruction since ${fmtIST(s.since)}: ${s.text}`);
  if (changes.length) for (const ch of changes) item(`Change received by email ("${ch.email_subject}"): ${ch.summary}`);
  else p('No change to the conditions was received since the last report.');

  sec('Running cost');
  p(cost ? `Latest day: $${round(num(cost.llm_usd) + num(cost.infra_usd), 4)} (${cost.llm_calls} AI calls, ${cost.runs} system runs). Total so far: $${round(totalCost, 4)}. Hosting and scheduling run on free tiers.` : 'No running cost has been incurred yet.');
  if ((state.health.warnings || []).length) { sec('System notes'); for (const w of state.health.warnings) item(w); }

  T.push('', 'Sent automatically by the Anchorline pilot system. Paper trading only; no real money is involved.');
  H.push('<p style="margin:22px 0 0;font:12px Arial,sans-serif;color:#667">Sent automatically by the Anchorline pilot system. Paper trading only; no real money is involved.</p>');

  return { subject, text: T.join('\n'), html: `<div style="max-width:680px">${H.join('\n')}</div>`, quiet };
}

export function saveReport(forDate, report) {
  const dir = path.join(dataDir(), 'reports');
  fs.mkdirSync(dir, { recursive: true });
  const file = `reports/${forDate}.txt`;
  fs.writeFileSync(path.join(dataDir(), file), `Subject: ${report.subject}\nSaved: ${iso()}\n\n${report.text}\n`);
  return file;
}
