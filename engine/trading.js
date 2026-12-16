// Order handling, exits, entries and learning. The broker is the source of truth for fills.
import { clamp, fmtIST, iso, log, money, now, num, nyDate, round, sleep, uid } from './util.js';
import { day, decide, hostOf, warn } from './state.js';
import { isNoise } from './news.js';

const DEAD = ['canceled', 'expired', 'rejected', 'done_for_day', 'suspended'];
const EXCHANGES = ['NASDAQ', 'NYSE', 'ARCA', 'AMEX', 'BATS', 'NYSEARCA'];
const family = (source) => source;

export function sessionIndex(state, date) {
  const i = state.calendar.indexOf(date);
  if (i >= 0) return i;
  // Date not in the cached calendar: count weekdays as a fallback.
  return state.calendar.filter((d) => d <= date).length;
}

// ---------- Learning: a source that keeps leading us wrong counts for less ----------
export function learnFromTrade(state, cfg, trade) {
  if (trade.learned) return;
  const r = num(trade.pnl_pct);
  const signal = Math.tanh(r / 2);
  const done = new Set();
  const apply = (key, weight) => {
    const s = state.sources[key];
    if (!s || done.has(key)) return;
    done.add(key);
    const before = s.trust;
    s.trust = round(clamp(s.trust + cfg.learning.rate * weight * signal, cfg.learning.min_trust, cfg.learning.max_trust), 3);
    s.trades += 1;
    if (r > 0) s.wins += 1; else s.losses += 1;
    s.pnl = round(s.pnl + num(trade.pnl) * weight, 2);
    s.muted = s.trust < cfg.screen.mute_source_below_trust;
    s.history.push({ t: iso(), trade_id: trade.id, symbol: trade.symbol, pnl_pct: r, before, after: s.trust, role: weight === 1 ? 'lead' : 'corroborating' });
    s.history = s.history.slice(-80);
  };
  apply(trade.news.source, 1);
  for (const c of trade.corroboration || []) apply(c.source, cfg.learning.corroborator_weight);
  trade.learned = true;
}

function finalizeClose(state, cfg, trade, price, time) {
  const partial = (trade.trims || []).reduce((a, t) => a + num(t.realized), 0);
  const soldQty = (trade.trims || []).reduce((a, t) => a + (t.filled ? num(t.qty) : 0), 0);
  trade.exit_price = round(price, 4);
  trade.exit_time = time || iso();
  trade.pnl = round((price - trade.entry_price) * trade.qty + partial, 2);
  const cost = trade.entry_price * (trade.qty + soldQty);
  trade.pnl_pct = cost > 0 ? round((trade.pnl / cost) * 100, 3) : 0;
  trade.status = 'closed';
  trade.held_sessions = sessionIndex(state, nyDate(trade.exit_time)) - sessionIndex(state, trade.entry_date) + 1;
  day(state, nyDate(trade.exit_time)).exited += 1;
  learnFromTrade(state, cfg, trade);
  log(`closed ${trade.symbol}: ${trade.exit_reason}, P&L ${money(trade.pnl)} (${trade.pnl_pct}%)`);
}

// ---------- Reconcile our records with the broker ----------
export async function reconcile({ broker, cfg, state }) {
  for (const trade of state.trades) {
    try {
      if (trade.status === 'pending_entry') {
        const o = await broker.getOrder(trade.entry_order_id);
        const filled = num(o.filled_qty);
        if (o.status === 'filled' || (DEAD.includes(o.status) && filled > 0)) {
          trade.status = 'open';
          trade.qty = filled;
          trade.entry_price = round(num(o.filled_avg_price), 4);
          trade.entry_time = o.filled_at || iso();
          trade.entry_date = nyDate(trade.entry_time);
          trade.cost = round(trade.qty * trade.entry_price, 2);
          trade.reason = trade.reason.replace('{{FILL}}', `${trade.qty} ${trade.symbol} shares at ${money(trade.entry_price)}`);
          trade.qty_bought = trade.qty;
        } else if (DEAD.includes(o.status)) {
          trade.status = 'void';
          trade.void_note = `Buy order ended as "${o.status}" with nothing filled; no position was opened.`;
        }
      }
      for (const trim of trade.trims || []) {
        if (trim.filled || trim.dead) continue;
        const o = await broker.getOrder(trim.order_id);
        if (o.status === 'filled') {
          trim.filled = true;
          trim.price = round(num(o.filled_avg_price), 4);
          trim.realized = round((trim.price - trade.entry_price) * num(o.filled_qty), 2);
          trade.qty = round(trade.qty - num(o.filled_qty), 6);
        } else if (DEAD.includes(o.status)) trim.dead = true;
      }
      if (trade.status === 'closing') {
        const o = await broker.getOrder(trade.exit_order_id);
        if (o.status === 'filled') finalizeClose(state, cfg, trade, num(o.filled_avg_price), o.filled_at);
        else if (DEAD.includes(o.status)) { trade.status = 'open'; trade.exit_order_id = null; }
      }
    } catch (e) {
      warn(state, `Could not check order for ${trade.symbol}: ${String(e.message).slice(0, 100)}`);
    }
  }
}

export function syncPositions({ cfg, state, positions, account }) {
  const equity = num(account.equity);
  const bySymbol = Object.fromEntries(positions.map((p) => [p.symbol, p]));
  const today = nyDate();
  for (const trade of state.trades) {
    if (trade.status !== 'open') continue;
    const p = bySymbol[trade.symbol];
    if (!p) {
      // Position vanished without our sell order: record it honestly.
      trade.exit_reason = 'closed outside the system';
      trade.exit_detail = 'The broker no longer shows this position and the system did not sell it.';
      finalizeClose(state, cfg, trade, num(trade.last_price, trade.entry_price), iso());
      warn(state, `${trade.symbol} was closed outside the system.`);
      continue;
    }
    trade.last_price = num(p.current_price);
    trade.unrealized = round((trade.last_price - trade.entry_price) * trade.qty, 2);
    trade.unrealized_pct = round((trade.last_price / trade.entry_price - 1) * 100, 3);
    trade.pct_of_portfolio = equity > 0 ? round((num(p.market_value) / equity) * 100, 2) : 0;
    trade.sessions_held = sessionIndex(state, today) - sessionIndex(state, trade.entry_date) + 1;
  }
  const known = new Set(state.trades.filter((t) => ['open', 'closing', 'pending_entry'].includes(t.status)).map((t) => t.symbol));
  for (const p of positions) if (!known.has(p.symbol)) warn(state, `The paper account holds ${p.symbol}, which this system did not open.`);
  state.positions = positions.map((p) => ({
    symbol: p.symbol, qty: num(p.qty), avg_entry: num(p.avg_entry_price), price: num(p.current_price), value: num(p.market_value),
    pnl: num(p.unrealized_pl), pnl_pct: round(num(p.unrealized_plpc) * 100, 2), pct_of_portfolio: equity > 0 ? round((num(p.market_value) / equity) * 100, 2) : 0,
  }));
}

// ---------- Exits ----------
async function sellAll(ctx, trade, reason, detail, exitNews) {
  const { broker, state, cfg } = ctx;
  try {
    const o = await broker.closePosition(trade.symbol);
    trade.status = 'closing';
    trade.exit_order_id = o.id;
    trade.exit_submitted_at = iso();
    trade.exit_reason = reason;
    trade.exit_detail = detail;
    if (exitNews) trade.exit_news = exitNews;
    await sleep(ctx.fast ? 0 : 2000);
    const chk = await broker.getOrder(o.id);
    if (chk.status === 'filled') finalizeClose(state, cfg, trade, num(chk.filled_avg_price), chk.filled_at);
  } catch (e) {
    warn(state, `Sell order for ${trade.symbol} failed: ${String(e.message).slice(0, 120)}`);
  }
}

export async function runExits(ctx, sess, negatives) {
  const { broker, cfg, state, account } = ctx;
  const c = state.conditions;
  const equity = num(account.equity);
  const today = sess.date;
  const maxHold = Math.max(1, num(c.max_hold_days, 3));
  const targetHold = Math.min(maxHold, Math.max(1, num(c.target_hold_days, 2)));
  for (const trade of state.trades) {
    if (trade.status !== 'open') continue;
    const price = num(trade.last_price, trade.entry_price);
    const pnlPct = (price / trade.entry_price - 1) * 100;
    const dayNo = sessionIndex(state, today) - sessionIndex(state, trade.entry_date) + 1; // entry day = day 1
    const nearClose = sess.minutesToClose <= cfg.screen.hold_exit_before_close_min;
    const banned = (c.banned_symbols || []).includes(trade.symbol) || (c.allowed_symbols && !c.allowed_symbols.includes(trade.symbol));
    const neg = negatives.get(trade.symbol);
    let reason = null; let detail = ''; let exitNews = null;

    if (c.liquidate_all) { reason = 'condition change'; detail = 'The investment head instructed the system to sell every position.'; }
    else if (banned) { reason = 'condition change'; detail = `${trade.symbol} is no longer allowed under the current pilot conditions.`; }
    else if (sess.pilotOver) { reason = 'pilot ended'; detail = 'The pilot window has closed, so the position was sold.'; }
    else if (sess.isFinalDay && sess.minutesToClose <= cfg.screen.flatten_before_close_min) { reason = 'pilot end'; detail = 'Last session of the pilot: all positions are sold before the close so every trade is complete.'; }
    else if (dayNo > maxHold) { reason = 'holding limit'; detail = `Held into trading day ${dayNo}, past the ${maxHold}-day limit, so it was sold at once.`; }
    else if (dayNo >= maxHold) { reason = 'holding limit'; detail = `Trading day ${dayNo} of the ${maxHold}-day limit, so it was sold at the first check of the day rather than risk running over.`; }
    else if (ctx.instructionBreaches?.has(trade.symbol)) { reason = 'condition change'; detail = `No longer fits the investment head's instruction: ${ctx.instructionBreaches.get(trade.symbol)}`; }
    else if (dayNo >= targetHold && nearClose) { reason = 'planned exit'; detail = `News effects fade quickly, so the plan was to sell by the close of trading day ${targetHold}. Result at exit: ${round(pnlPct, 2)}%.`; }
    else if (pnlPct <= -num(c.stop_loss_pct)) { reason = 'stop-loss'; detail = `Down ${round(pnlPct, 2)}% from the purchase price, beyond the ${c.stop_loss_pct}% stop-loss. The news did not play out, so the loss was cut.`; }
    else if (pnlPct >= num(c.take_profit_pct)) { reason = 'take-profit'; detail = `Up ${round(pnlPct, 2)}%, past the ${c.take_profit_pct}% target, so the gain was banked.`; }
    else if (neg) { reason = 'negative news'; detail = `New negative news on ${trade.symbol}: "${neg.item.headline}" (${state.sources[neg.item.source]?.label || neg.item.source}).`; exitNews = { headline: neg.item.headline, url: neg.item.url, source: neg.item.source }; }

    if (reason) { await sellAll(ctx, trade, reason, detail, exitNews); continue; }

    // Keep every holding under the single-stock cap, including after a condition change.
    const cap = num(c.max_position_pct, 10);
    const value = price * trade.qty;
    if (equity > 0 && (value / equity) * 100 > cap && !(trade.trims || []).some((t) => !t.filled && !t.dead)) {
      const keep = Math.floor((equity * Math.max(cap - 1, cap * 0.8)) / 100 / price);
      const sellQty = Math.floor(trade.qty - keep);
      if (keep <= 0) { await sellAll(ctx, trade, 'condition change', `Position was above the ${cap}% single-stock cap and could not be trimmed to fit.`); continue; }
      if (sellQty >= 1) {
        try {
          const o = await broker.submitOrder({ symbol: trade.symbol, qty: sellQty, side: 'sell', clientOrderId: uid('trim') });
          (trade.trims ||= []).push({ t: iso(), order_id: o.id, qty: sellQty, why: `Trimmed to stay under the ${cap}% single-stock cap.` });
        } catch (e) { warn(state, `Trim order for ${trade.symbol} failed: ${String(e.message).slice(0, 100)}`); }
      }
    }
  }
}

// ---------- Entries ----------
export function buildCandidates({ cfg, state, items, verdicts, sess }) {
  const c = state.conditions;
  const out = [];
  const negatives = new Map();
  const held = new Set(state.trades.filter((t) => ['open', 'closing', 'pending_entry'].includes(t.status)).map((t) => t.symbol));
  const tradedToday = new Set(state.trades.filter((t) => t.entry_date === sess.date || nyDate(t.entry_submitted_at || 0) === sess.date).map((t) => t.symbol));

  for (const it of items) {
    if (it.macro || it.filing || it.symbols.length === 0) continue;
    if (isNoise(it.headline)) { decide(state, { action: 'skip', quiet: true, bucket: 'not a company event' }); continue; }
    if (it.symbols.length > 2) { decide(state, { action: 'skip', quiet: true, bucket: 'roundup, not a specific event' }); continue; }
    const host = hostOf(it.url);
    if ((cfg.publishers.links_that_may_not_open || []).some((d) => host === d || host.endsWith(`.${d}`))) { decide(state, { action: 'skip', quiet: true, bucket: 'news link may not open for readers' }); continue; }
    const v = verdicts.get(it.id);
    if (!v) { decide(state, { action: 'skip', quiet: true, bucket: 'not screened this check' }); continue; }
    const symbol = v.symbol || it.symbols[0];
    const base = { symbol, headline: it.headline, source: it.source, url: it.url, published_at: it.published_at };
    const src = state.sources[it.source];

    if (v.direction === 'negative' && held.has(symbol) && v.conviction >= 0.6) {
      if (!negatives.has(symbol)) negatives.set(symbol, { item: it, verdict: v });
      continue;
    }
    if (v.direction === 'neutral' && v.judged_by === 'rules') { decide(state, { action: 'skip', quiet: true, bucket: 'no clear catalyst' }); continue; }
    if (v.direction !== 'positive') { decide(state, { ...base, action: 'skip', bucket: v.direction === 'negative' ? 'negative news (long-only pilot)' : 'no clear catalyst', reason: v.thesis || 'No clear positive catalyst.' }); continue; }
    if (!v.allowed) { decide(state, { ...base, action: 'skip', bucket: 'blocked by pilot conditions', reason: v.blocked_reason || 'Blocked by a condition set by the investment head.' }); continue; }
    if ((c.banned_symbols || []).includes(symbol) || (c.allowed_symbols && !c.allowed_symbols.includes(symbol))) { decide(state, { ...base, action: 'skip', bucket: 'blocked by pilot conditions', reason: `${symbol} is not allowed under the current pilot conditions.` }); continue; }
    if (!src || src.muted) { decide(state, { ...base, action: 'skip', bucket: 'source no longer trusted', reason: `${src?.label || it.source} has led to losing trades and is currently muted (trust ${src?.trust}).` }); continue; }
    if (held.has(symbol)) { decide(state, { ...base, action: 'skip', bucket: 'already held', reason: `${symbol} is already in the portfolio.` }); continue; }
    if (tradedToday.has(symbol)) { decide(state, { ...base, action: 'skip', bucket: 'already traded today', reason: `${symbol} was already traded today.` }); continue; }

    const age = (now().getTime() - new Date(it.published_at).getTime()) / 60000;
    const fresh = age <= cfg.screen.max_news_age_min || (sess.minutesSinceOpen <= cfg.screen.open_grace_min && age <= 18 * 60);
    if (!fresh) { decide(state, { ...base, action: 'skip', bucket: 'stale news', reason: `Published ${Math.round(age)} minutes ago; the market has had time to price it in.` }); continue; }

    const corro = (state.recent[symbol] || []).filter((r) => family(r.source) !== family(it.source) && r.url !== it.url).slice(-2);
    const trust = src.trust;
    const score = round(v.conviction * (0.5 + trust) + (corro.length ? 0.08 : 0), 3);
    if (score < cfg.screen.min_score) { decide(state, { ...base, action: 'skip', bucket: 'conviction too low', score, reason: `Score ${score} is below the bar of ${cfg.screen.min_score} (event strength ${v.conviction}, source trust ${trust}). ${v.thesis}` }); continue; }
    out.push({ item: it, verdict: v, symbol, trust, score, corroboration: corro });
  }
  // One candidate per symbol: the strongest.
  const best = new Map();
  for (const cand of out) if (!best.has(cand.symbol) || best.get(cand.symbol).score < cand.score) best.set(cand.symbol, cand);
  return { candidates: [...best.values()].sort((a, b) => b.score - a.score), negatives };
}

export async function runEntries(ctx, sess, candidates) {
  const { broker, cfg, state, account } = ctx;
  const c = state.conditions;
  const d = day(state, sess.date);
  const skipAll = (bucket, reason) => candidates.forEach((cand) => decide(state, { symbol: cand.symbol, headline: cand.item.headline, source: cand.item.source, url: cand.item.url, action: 'skip', bucket, score: cand.score, reason }));

  if (!candidates.length) return;
  if (sess.pilotOver) return skipAll('pilot ended', 'The pilot window has closed.');
  if (c.trading_halted || c.liquidate_all) return skipAll('buying paused', 'New buying is paused under the current pilot conditions.');
  if (sess.minutesSinceOpen < cfg.screen.no_entry_first_min) return skipAll('too close to the open', 'Prices are erratic in the first minutes; the item is reconsidered at the next check.');
  const lastMin = sess.isFinalDay ? cfg.screen.no_entry_last_min_final_day : cfg.screen.no_entry_last_min;
  if (sess.minutesToClose < lastMin) return skipAll('too close to the close', sess.isFinalDay ? 'Final session of the pilot: no new positions this close to the end.' : 'Too close to the close to open a new position.');

  const equity = num(account.equity);
  const openCount = state.trades.filter((t) => ['open', 'closing', 'pending_entry'].includes(t.status)).length;
  const enteredToday = state.trades.filter((t) => t.status !== 'void' && nyDate(t.entry_submitted_at) === sess.date).length;
  let slots = Math.min(num(c.max_new_positions_per_day) - enteredToday, num(c.max_open_positions) - openCount);
  const reserved = state.trades.filter((t) => t.status === 'pending_entry').reduce((a, t) => a + num(t.est_cost), 0);
  let cash = num(account.cash) - reserved;
  const minCash = (equity * num(c.min_cash_pct)) / 100;

  const top = candidates.slice(0, 15);
  for (const cand of candidates.slice(15)) decide(state, { symbol: cand.symbol, headline: cand.item.headline, source: cand.item.source, url: cand.item.url, action: 'skip', bucket: 'stronger candidates available', score: cand.score, reason: 'Fifteen stronger candidates were ahead of this one at this check.' });
  let snaps = {};
  try { snaps = await broker.getSnapshots(top.map((x) => x.symbol)); } catch (e) { warn(state, `Price check failed: ${String(e.message).slice(0, 100)}`); return; }

  for (const cand of top) {
    const { item, verdict, symbol, trust, score } = cand;
    const base = { symbol, headline: item.headline, source: item.source, url: item.url, score };
    const skip = (bucket, reason) => decide(state, { ...base, action: 'skip', bucket, reason });
    if (slots <= 0) { skip('daily or portfolio limit reached', `Limit reached (${c.max_new_positions_per_day} new positions a day, ${c.max_open_positions} open at once).`); continue; }

    const s = snaps[symbol];
    const price = num(s?.latestTrade?.p) || num(s?.minuteBar?.c) || num(s?.dailyBar?.c);
    const prevClose = num(s?.prevDailyBar?.c);
    if (!price || !prevClose) { skip('no reliable price', 'No recent price available for this stock.'); continue; }
    if (price < num(c.min_price) || price > num(c.max_price)) { skip('price outside range', `Share price ${money(price)} is outside the ${money(c.min_price)} to ${money(c.max_price)} range.`); continue; }
    const dollarVol = num(s?.prevDailyBar?.v) * prevClose;
    if (dollarVol < cfg.screen.min_prev_iex_dollar_volume) { skip('too thinly traded', 'Too little trading volume to get in and out at a fair price.'); continue; }
    const ask = num(s?.latestQuote?.ap); const bid = num(s?.latestQuote?.bp);
    const spread = ask > 0 && bid > 0 ? ((ask - bid) / ((ask + bid) / 2)) * 100 : null;
    if (spread !== null && spread > cfg.screen.max_spread_pct && spread < 20) { skip('spread too wide', `Bid-ask spread of ${round(spread, 2)}% is too wide.`); continue; }
    const dayChange = (price / prevClose - 1) * 100;
    if (dayChange < cfg.screen.min_day_change_pct) { skip('market disagrees', `The stock is ${round(dayChange, 2)}% on the day despite the news, so the market is not confirming it.`); continue; }
    if (dayChange > cfg.screen.max_day_change_pct) { skip('move already happened', `The stock is already up ${round(dayChange, 2)}% today; buying now would be chasing.`); continue; }

    let asset;
    try { asset = await broker.getAsset(symbol); } catch { asset = null; }
    if (!asset || !asset.tradable || asset.status !== 'active' || !EXCHANGES.includes(asset.exchange)) { skip('not tradable', 'Not an actively tradable exchange-listed stock at the broker.'); continue; }

    const cap = num(c.max_position_pct, 10);
    const upper = cap * 0.8; // leave headroom so a rising price does not breach the cap
    const want = num(c.base_position_pct, 4) * (0.6 + 0.8 * verdict.conviction) * (0.5 + trust);
    const sizePct = clamp(want, Math.min(1.5, upper), upper);
    const qty = Math.floor((equity * sizePct) / 100 / price);
    if (qty < 1) { skip('position too small', 'One share would be larger than the planned position size.'); continue; }
    const cost = qty * price;
    if (cash - cost * 1.01 < minCash) { skip('cash floor', `Buying would take cash below the ${c.min_cash_pct}% floor (cash available ${money(cash)}).`); continue; }

    const src = state.sources[item.source];
    const actualPct = round((cost / equity) * 100, 2);
    const planDay = Math.min(num(c.max_hold_days, 3), num(c.target_hold_days, 2));
    const reason = [
      `Bought {{FILL}} (about ${actualPct}% of the portfolio).`,
      `News event: "${item.headline}" from ${src.label}, published ${fmtIST(item.published_at)}.`,
      `Why: ${verdict.thesis}`,
      cand.corroboration.length ? `Also seen in: ${cand.corroboration.map((r) => state.sources[r.source]?.label || r.source).join('; ')}.` : null,
      `Checks passed: stock was ${dayChange >= 0 ? '+' : ''}${round(dayChange, 2)}% on the day, so the market was confirming the news without having run away; score ${score} against a bar of ${cfg.screen.min_score} (event strength ${verdict.conviction}, source trust ${trust}); position is under the ${cap}% single-stock cap; cash stays above the ${c.min_cash_pct}% floor.`,
      `Plan: sell by the close of trading day ${planDay}, or earlier at -${c.stop_loss_pct}% or +${c.take_profit_pct}%.`,
    ].filter(Boolean).join(' ');

    const trade = {
      id: uid('tr'), symbol, status: 'pending_entry',
      news: { id: item.id, source: item.source, source_label: src.label, headline: item.headline, summary: item.summary, url: item.url, published_at: item.published_at },
      corroboration: cand.corroboration.map((r) => ({ source: r.source, source_label: state.sources[r.source]?.label || r.source, headline: r.headline, url: r.url })),
      event_type: verdict.event_type, thesis: verdict.thesis, judged_by: verdict.judged_by, conviction: verdict.conviction, trust_at_entry: trust, score,
      checks: { day_change_pct: round(dayChange, 2), spread_pct: spread === null ? null : round(spread, 2), size_pct: actualPct, cap_pct: cap, cash_floor_pct: num(c.min_cash_pct) },
      reason, qty, est_cost: round(cost, 2), entry_submitted_at: iso(), trims: [],
    };
    try {
      const o = await broker.submitOrder({ symbol, qty, side: 'buy', clientOrderId: trade.id });
      trade.entry_order_id = o.id;
    } catch (e) {
      skip('order rejected', `The broker rejected the buy order: ${String(e.message).slice(0, 140)}`);
      continue;
    }
    state.trades.push(trade);
    decide(state, { ...base, action: 'enter', trade_id: trade.id, reason: verdict.thesis });
    d.entered += 1;
    slots -= 1;
    cash -= cost;
    log(`bought ${qty} ${symbol} on "${item.headline.slice(0, 70)}" (score ${score})`);
  }
  if (state.trades.some((t) => t.status === 'pending_entry')) {
    await sleep(ctx.fast ? 0 : 2500);
    await reconcile(ctx);
  }
}
