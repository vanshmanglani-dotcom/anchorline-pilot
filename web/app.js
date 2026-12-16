/* Anchorline pilot dashboard. Reads the system's saved records and renders three views.
   All text from the records is escaped before it reaches the page. */
(() => {
  const CFG = window.ANCHORLINE || {};
  const qs = new URLSearchParams(location.search);
  // ?data=relative/path lets the page be previewed against local files (same origin only).
  const override = qs.get('data');
  const BASE = override && !/^[a-z]+:|^\/\//i.test(override) ? override : CFG.dataBase;
  const app = document.getElementById('app');
  const statusEl = document.getElementById('status');
  const tip = document.getElementById('tip');
  document.getElementById('repoData').href = `${CFG.repoUrl || '#'}/tree/data`;

  let S = null; let EQ = []; let role = (location.hash || '#karthik').slice(1); let filter = 'all'; let search = ''; let familyId = null;
  if (!['karthik', 'family', 'anand'].includes(role)) role = 'karthik';

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const url = (u) => (/^https?:\/\//i.test(String(u || '')) ? esc(u) : '#');
  const n = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
  const money = (x, d = 2) => `${n(x) < 0 ? '-' : ''}$${Math.abs(n(x)).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`;
  const pct = (x, d = 2) => `${n(x) > 0 ? '+' : ''}${n(x).toFixed(d)}%`;
  const signed = (x) => `${n(x) > 0 ? '+' : ''}${money(x)}`;
  const cls = (x) => (n(x) > 0 ? 'pos' : n(x) < 0 ? 'neg' : '');
  const arrow = (x) => (n(x) > 0 ? '▲ ' : n(x) < 0 ? '▼ ' : '');
  const when = (t) => (t ? new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(t)) + ' IST' : '');
  const dayLabel = (d) => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' }).format(new Date(`${d}T12:00:00Z`));
  const ago = (t) => { const m = Math.round((Date.now() - new Date(t)) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`; };
  const reasonText = (t) => String(t.reason || '').replace('{{FILL}}', `${t.qty} ${t.symbol} shares (order awaiting fill)`);

  async function getJson(file) {
    const r = await fetch(`${BASE}/${file}?t=${Math.floor(Date.now() / 60000)}`, { cache: 'no-store' });
    if (!r.ok) throw new Error(`${r.status}`);
    return r.json();
  }
  async function load() {
    try {
      const [s, e] = await Promise.all([getJson('state.json'), getJson('equity.json').catch(() => [])]);
      // Re-draw only when the records changed, so an open row stays open while reading.
      if (S && s.updated_at === S.updated_at) return;
      S = s; EQ = Array.isArray(e) ? e : [];
    } catch (err) { if (S) return; }
    render();
  }

  // ---------- derived numbers ----------
  function derive() {
    const start = n(S.pilot?.start_equity) || 100000;
    const equity = n(S.account?.equity) || start;
    const trades = (S.trades || []).filter((t) => t.status !== 'void');
    const closed = trades.filter((t) => t.status === 'closed');
    const open = trades.filter((t) => ['open', 'closing', 'pending_entry'].includes(t.status));
    const wins = closed.filter((t) => n(t.pnl) > 0);
    const realized = closed.reduce((a, t) => a + n(t.pnl), 0);
    const costs = Object.entries(S.costs || {}).sort();
    const totalCost = costs.reduce((a, [, c]) => a + n(c.llm_usd) + n(c.infra_usd), 0);
    const dayChange = n(S.account?.last_equity) ? equity - n(S.account.last_equity) : 0;
    return { start, equity, trades, closed, open, wins, realized, costs, totalCost, dayChange, ret: (equity / start - 1) * 100, cash: n(S.account?.cash), target: n(S.pilot?.target_completed_trades) || 20 };
  }

  // ---------- chart ----------
  function chart(points, start, id) {
    if (points.length < 2) return '<p class="empty">The value chart appears once the system has recorded at least two checks.</p>';
    const W = 920; const H = 260; const L = 64; const R = 16; const T = 14; const B = 30;
    const xs = points.map((p) => new Date(p.t).getTime()); const ys = points.map((p) => n(p.v));
    let lo = Math.min(...ys, start); let hi = Math.max(...ys, start);
    const pad = Math.max((hi - lo) * 0.15, start * 0.0015); lo -= pad; hi += pad;
    // Position by order of observation, so nights and weekends do not flatten the line.
    const X = (i) => L + (i / (points.length - 1)) * (W - L - R);
    const Y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
    const ticks = 4; let grid = '';
    for (let i = 0; i <= ticks; i++) { const v = lo + ((hi - lo) * i) / ticks; grid += `<line class="gridline" x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}"/><text class="axis" x="${L - 8}" y="${Y(v) + 4}" text-anchor="end">${esc(money(v, 0))}</text>`; }
    let xl = ''; let lastDay = '';
    points.forEach((p, i) => { const d = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', day: 'numeric', month: 'short' }).format(new Date(p.t)); if (d !== lastDay) { lastDay = d; if (X(i) < W - R - 30) xl += `<text class="axis" x="${X(i)}" y="${H - 8}">${esc(d)}</text>`; } });
    const path = points.map((p, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)},${Y(n(p.v)).toFixed(1)}`).join('');
    return `<div class="chart" id="${id}" data-points='${esc(JSON.stringify(points.map((p, i) => [X(i), Y(n(p.v)), xs[i], n(p.v)])))}'>
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Portfolio value over time, starting from ${esc(money(start, 0))}">
        ${grid}${xl}
        <line class="base" x1="${L}" x2="${W - R}" y1="${Y(start)}" y2="${Y(start)}"/><text class="axis" x="${W - R}" y="${Y(start) - 5}" text-anchor="end">Start ${esc(money(start, 0))}</text>
        <path class="line" d="${path}"/>
        <line class="cross" y1="${T}" y2="${H - B}" x1="0" x2="0" visibility="hidden"/><circle class="dot" r="4.5" visibility="hidden"/>
        <rect class="hit" x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}" fill="transparent"/>
      </svg></div>`;
  }
  function wireChart(id, label) {
    const el = document.getElementById(id); if (!el) return;
    const pts = JSON.parse(el.dataset.points); const svg = el.querySelector('svg'); const cross = el.querySelector('.cross'); const dot = el.querySelector('.dot');
    const move = (ev) => {
      const box = svg.getBoundingClientRect(); const px = ((ev.clientX - box.left) / box.width) * 920;
      let best = pts[0]; for (const p of pts) if (Math.abs(p[0] - px) < Math.abs(best[0] - px)) best = p;
      cross.setAttribute('x1', best[0]); cross.setAttribute('x2', best[0]); cross.setAttribute('visibility', 'visible');
      dot.setAttribute('cx', best[0]); dot.setAttribute('cy', best[1]); dot.setAttribute('visibility', 'visible');
      tip.hidden = false; tip.textContent = `${label}: ${money(best[3])} · ${when(best[2])}`;
      tip.style.left = `${Math.min(ev.clientX + 14, window.innerWidth - 270)}px`; tip.style.top = `${ev.clientY + 14}px`;
    };
    const leave = () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); };
    svg.addEventListener('pointermove', move); svg.addEventListener('pointerleave', leave);
  }

  // ---------- shared pieces ----------
  const kpi = (label, value, sub = '', c = '') => `<div class="card kpi"><div class="label">${esc(label)}</div><div class="value ${c}">${value}</div><div class="sub">${sub}</div></div>`;
  function outcome(t) {
    if (t.status === 'closed') return `<span class="pill ${n(t.pnl) > 0 ? 'good' : 'bad'}">${n(t.pnl) > 0 ? '▲ Gain' : '▼ Loss'}</span>`;
    if (t.status === 'pending_entry') return '<span class="pill warn">Order pending</span>';
    if (t.status === 'closing') return '<span class="pill warn">Selling</span>';
    return '<span class="pill">Open</span>';
  }
  function rules(c) {
    const rows = [
      ['Largest share of the portfolio in one stock', `${c.max_position_pct}%`], ['Every position sold within', `${c.max_hold_days} trading days`],
      ['Cash always kept back', `${c.min_cash_pct}% of the portfolio`], ['New positions per day, at most', c.max_new_positions_per_day],
      ['Automatic stop-loss / take-profit', `-${c.stop_loss_pct}% / +${c.take_profit_pct}%`],
      ['New buying', c.trading_halted ? 'PAUSED' : 'Active'],
    ];
    if ((c.banned_symbols || []).length) rows.push(['Stocks not to trade', c.banned_symbols.join(', ')]);
    if (c.allowed_symbols) rows.push(['Only these stocks', c.allowed_symbols.join(', ')]);
    return `<ul class="rules">${rows.map(([a, b]) => `<li><span>${esc(a)}</span><strong>${esc(b)}</strong></li>`).join('')}</ul>${(c.standing_instructions || []).map((s) => `<p class="small"><span class="pill warn">Standing instruction</span> ${esc(s.text)} <span class="muted">(since ${esc(when(s.since))})</span></p>`).join('')}`;
  }

  // ---------- Karthik ----------
  function viewKarthik() {
    const d = derive(); const c = S.conditions || {};
    const tradesShown = d.trades.filter((t) => (filter === 'all' || (filter === 'open' ? t.status !== 'closed' : t.status === 'closed')) && (!search || t.symbol.includes(search.toUpperCase()))).slice().reverse();
    const today = d.costs[d.costs.length - 1];
    const warnings = S.health?.warnings || [];
    const tradeRows = tradesShown.map((t) => `<tr>
        <td class="sym">${esc(t.symbol)}<div>${outcome(t)}</div></td>
        <td><div class="reason"><a href="${url(t.news?.url)}" target="_blank" rel="noopener noreferrer">${esc(t.news?.headline)}</a><div class="small muted">${esc(t.news?.source_label)} · published ${esc(when(t.news?.published_at))}</div>
          <details><summary>Written reason and checks</summary><p>${esc(reasonText(t))}</p>
          ${(t.corroboration || []).map((x) => `<p class="small">Supporting: <a href="${url(x.url)}" target="_blank" rel="noopener noreferrer">${esc(x.headline)}</a> <span class="muted">(${esc(x.source_label)})</span></p>`).join('')}
          ${(t.trims || []).filter((x) => x.filled).map((x) => `<p class="small">Trimmed ${esc(x.qty)} shares at ${esc(money(x.price))}: ${esc(x.why)}</p>`).join('')}
          ${t.exit_reason ? `<p><strong>Why it was sold (${esc(t.exit_reason)}):</strong> ${esc(t.exit_detail || '')} ${t.exit_news ? `<a href="${url(t.exit_news.url)}" target="_blank" rel="noopener noreferrer">exit news</a>` : ''}</p>` : ''}
          <p class="small muted">Judged by ${esc(!t.judged_by || t.judged_by === 'rules' ? 'the keyword rulebook' : t.judged_by === 'claude' ? 'Claude' : t.judged_by)} · event strength ${esc(t.conviction)} · source trust at entry ${esc(t.trust_at_entry)} · score ${esc(t.score)}</p></details></div></td>
        <td class="num">${esc(t.qty_bought || t.qty)}<div class="small muted">${t.entry_price ? esc(money(t.entry_price)) : 'pending'}</div></td>
        <td class="num">${esc(when(t.entry_time || t.entry_submitted_at))}<div class="small muted">${t.exit_time ? `sold ${esc(when(t.exit_time))}` : `day ${esc(t.sessions_held || 1)} of max ${esc(c.max_hold_days)}`}</div></td>
        <td class="num ${cls(t.status === 'closed' ? t.pnl : t.unrealized)}">${t.status === 'closed' ? `${arrow(t.pnl)}${esc(signed(t.pnl))}<div class="small">${esc(pct(t.pnl_pct))}</div>` : t.entry_price ? `${arrow(t.unrealized)}${esc(signed(t.unrealized))}<div class="small">${esc(pct(t.unrealized_pct))} so far</div>` : ''}</td>
      </tr>`).join('');
    const sources = Object.values(S.sources || {});
    const skips = (S.decisions || []).filter((x) => x.action === 'skip').slice(-40).reverse();

    app.innerHTML = `
      <h1>Full picture for the investment head</h1>
      <p class="lede">Every trade the system has made, the news behind it, the reason written at the time, and what the system costs to run.</p>
      ${warnings.length ? `<p class="note"><strong>System notes:</strong> ${warnings.map(esc).join(' · ')}</p>` : ''}
      <div class="grid kpis">
        ${kpi('Portfolio value', esc(money(d.equity)), `<span class="${cls(d.ret)}">${arrow(d.ret)}${esc(pct(d.ret))}</span> since the ${esc(money(d.start, 0))} start`)}
        ${kpi('Cash', esc(money(d.cash)), `${d.equity ? esc(((d.cash / d.equity) * 100).toFixed(1)) : 0}% of the portfolio (floor ${esc(c.min_cash_pct)}%)`)}
        ${kpi('Completed trades', `${d.closed.length} <span class="muted small">of ${d.target} needed</span>`, `${d.wins.length} gained · ${d.closed.length - d.wins.length} lost`)}
        ${kpi('Realised result', `<span class="${cls(d.realized)}">${arrow(d.realized)}${esc(signed(d.realized))}</span>`, 'from closed trades')}
        ${kpi('Open positions', d.open.length, `largest allowed ${esc(c.max_position_pct)}% each`)}
        ${kpi('Running cost', esc(`$${d.totalCost.toFixed(4)}`), today ? `latest day $${(n(today[1].llm_usd) + n(today[1].infra_usd)).toFixed(4)}` : 'no cost yet')}
      </div>
      <div class="card"><h2>Portfolio value</h2>${chart(EQ.map((p) => ({ t: p.t, v: p.equity })), d.start, 'eqK')}</div>

      <div class="card stack"><h2>Every trade, with its reason</h2>
        <div class="toolbar"><div class="seg" role="group" aria-label="Filter trades">${['all', 'open', 'closed'].map((f) => `<button type="button" data-filter="${f}" aria-pressed="${filter === f}">${f[0].toUpperCase() + f.slice(1)}</button>`).join('')}</div>
          <input type="search" id="q" placeholder="Search ticker" value="${esc(search)}" aria-label="Search by ticker"><span class="muted small">${tradesShown.length} shown</span></div>
        ${tradesShown.length ? `<div class="tablewrap"><table><thead><tr><th>Stock</th><th>News event and reason</th><th class="num">Shares / buy price</th><th class="num">Bought</th><th class="num">Result</th></tr></thead><tbody>${tradeRows}</tbody></table></div>` : '<p class="empty">No trades yet. The system only trades on a specific news event, so a quiet period shows nothing here.</p>'}
      </div>

      <div class="grid two stack">
        <div class="card"><h2>Pilot conditions in force</h2>${rules(c)}
          <h2 style="margin-top:16px">Changes received by email</h2>
          ${(c.history || []).length ? c.history.slice().reverse().map((x) => `<p class="small"><strong>${esc(when(x.t))}</strong> · "${esc(x.email_subject)}"<br>${(x.changes || []).map((y) => (y.key === 'standing_instruction' ? `From now on: ${esc(y.to)}` : `${esc(y.label)}: ${esc(y.from)} → ${esc(y.to)}`)).join('<br>')}${(x.notes || []).map((y) => `<br><span class="muted">${esc(y)}</span>`).join('')}</p>`).join('') : '<p class="empty">No change has been received yet. The pilot is running on its original conditions.</p>'}
        </div>
        <div class="card"><h2>How far each news source is trusted</h2>
          <p class="small muted">Trust rises when a trade from that source gains and falls when it loses. Below ${esc(0.2)} the source is muted. The tick mark shows the starting value.</p>
          <div class="tablewrap"><table><thead><tr><th>Source</th><th>Trust</th><th class="num">Now</th><th class="num">Trades</th><th class="num">Gained / lost</th></tr></thead><tbody>
          ${sources.map((s) => `<tr><td>${esc(s.label)} ${s.muted ? '<span class="pill bad">Muted</span>' : ''}</td><td><div class="bar"><i style="width:${Math.round(n(s.trust) * 100)}%"></i><u style="left:${Math.round(n(s.initial_trust) * 100)}%"></u></div></td><td class="num">${esc(n(s.trust).toFixed(2))}</td><td class="num">${esc(s.trades)}</td><td class="num">${esc(s.wins)} / ${esc(s.losses)}</td></tr>`).join('')}
          </tbody></table></div>
        </div>
      </div>

      <div class="grid two stack">
        <div class="card"><h2>Cost of running the system, by day</h2>
          ${d.costs.length ? `<div class="tablewrap"><table><thead><tr><th>Day (New York)</th><th class="num">System runs</th><th class="num">AI calls</th><th class="num">AI tokens in / out</th><th class="num">AI cost</th><th class="num">Hosting</th><th class="num">Total</th></tr></thead><tbody>
          ${d.costs.slice().reverse().map(([date, x]) => `<tr><td>${esc(dayLabel(date))}</td><td class="num">${esc(x.runs)}</td><td class="num">${esc(x.llm_calls)}</td><td class="num">${esc(n(x.input_tokens).toLocaleString())} / ${esc(n(x.output_tokens).toLocaleString())}</td><td class="num">$${esc(n(x.llm_usd).toFixed(4))}</td><td class="num">$${esc(n(x.infra_usd).toFixed(2))}</td><td class="num"><strong>$${esc((n(x.llm_usd) + n(x.infra_usd)).toFixed(4))}</strong></td></tr>`).join('')}
          </tbody></table></div><p class="small muted">AI cost is token usage at the published price of the model in use. Scheduling, hosting, the paper account and the news feeds are on free tiers.</p>` : '<p class="empty">No runs recorded yet.</p>'}
        </div>
        <div class="card"><h2>Emails</h2>
          <p class="small"><strong>Daily reports sent:</strong> ${(S.reports || []).length ? S.reports.slice().reverse().map((r) => `<br>${esc(when(r.sent_at))} · <a href="${url(`${CFG.repoUrl}/blob/data/${r.file}`)}" target="_blank" rel="noopener noreferrer">${esc(r.subject)}</a>`).join('') : ' none yet.'}${S.unsent_report ? `<br><span class="pill warn">Not sent</span> ${esc(S.unsent_report.error)}` : ''}</p>
          <p class="small"><strong>Emails received:</strong></p>
          ${(S.emails || []).length ? S.emails.slice().reverse().map((e) => `<p class="small"><span class="pill ${e.verdict === 'applied' ? 'good' : ['rejected', 'refused'].includes(e.verdict) ? 'bad' : ''}">${esc(e.verdict)}</span> ${esc(when(e.received_at || e.t))} · from ${esc(e.from)}${e.subject ? ` · "${esc(e.subject)}"` : ''}<br><span class="muted">${esc(e.summary)}</span></p>`).join('') : '<p class="empty">No emails received yet.</p>'}
        </div>
      </div>

      <div class="card stack"><h2>News the system considered and passed on</h2>
        <p class="small muted">A trade without a good reason is worse than no trade. The latest 40 items that were looked at closely and not traded.</p>
        ${skips.length ? `<div class="tablewrap"><table><thead><tr><th>When</th><th>Stock</th><th>Headline</th><th>Why it was not traded</th></tr></thead><tbody>${skips.map((x) => `<tr><td class="num">${esc(when(x.t))}</td><td class="sym">${esc(x.symbol)}</td><td><a href="${url(x.url)}" target="_blank" rel="noopener noreferrer">${esc(x.headline)}</a></td><td><span class="pill">${esc(x.bucket)}</span> <span class="small">${esc(x.reason)}</span></td></tr>`).join('')}</tbody></table></div>` : '<p class="empty">Nothing yet.</p>'}
      </div>

      <div class="card stack"><h2>System health</h2>
        <ul class="rules">
          <li><span>Last check</span><strong>${esc(when(S.health?.last_tick))} (${esc(ago(S.health?.last_tick))})</strong></li>
          <li><span>Paper-trading account</span><strong>${esc(S.health?.broker || 'unknown')}</strong></li>
          <li><span>Mailbox</span><strong>${esc(S.health?.mail || 'unknown')}</strong></li>
          <li><span>News judged by</span><strong>${esc(S.health?.llm || 'unknown')}${S.health?.model ? ` (${esc(S.health.model)})` : ''}</strong></li>
          <li><span>News sources answering</span><strong>${esc(Object.entries(S.feeds || {}).map(([k, v]) => `${k}: ${v.ok ? 'ok' : 'down'}`).join(' · ') || 'not checked yet')}</strong></li>
        </ul>
      </div>`;
    wireChart('eqK', 'Portfolio value');
    app.querySelectorAll('[data-filter]').forEach((b) => b.addEventListener('click', () => { filter = b.dataset.filter; render(); }));
    const q = document.getElementById('q');
    if (q) q.addEventListener('input', () => { search = q.value.trim(); const pos = q.selectionStart; render(); const again = document.getElementById('q'); again.focus(); again.setSelectionRange(pos, pos); });
  }

  // ---------- Family ----------
  function viewFamily() {
    const d = derive(); const fam = S.families || {}; const list = fam.families || [];
    if (!list.length) { app.innerHTML = '<p class="empty">Family allocations are not configured.</p>'; return; }
    familyId ||= fam.representative || list[0].id;
    const f = list.find((x) => x.id === familyId) || list[0];
    const total = list.reduce((a, x) => a + n(x.contribution), 0);
    const share = n(f.contribution) / total;
    const value = d.equity * share; const gain = value - n(f.contribution);
    const scale = n(f.contribution) / d.start;
    const held = d.open.filter((t) => t.entry_price);
    const recent = d.closed.slice(-8).reverse();
    app.innerHTML = `
      <h1>Your family's share of the pilot</h1>
      <p class="lede">A practice portfolio of pretend money, trading at real US market prices from 14 to 18 December 2026. This page shows only ${esc(f.name)}'s share.</p>
      <div class="toolbar"><label for="fam" class="small muted">Family</label><select id="fam">${list.map((x) => `<option value="${esc(x.id)}" ${x.id === f.id ? 'selected' : ''}>${esc(x.name)}${x.id === fam.representative ? ' (representative view)' : ''}</option>`).join('')}</select></div>
      <div class="grid kpis">
        <div class="card kpi hero" style="grid-column: span 2"><div class="label">Your share is worth</div><div class="value">${esc(money(value))}</div><div class="sub"><span class="${cls(gain)}">${arrow(gain)}${esc(signed(gain))} (${esc(pct(d.ret))})</span> on ${esc(money(f.contribution, 0))} put in</div></div>
        ${kpi('Your slice of the portfolio', `${esc((share * 100).toFixed(1))}%`, `of ${esc(money(d.equity, 0))} in total`)}
        ${kpi('Held as cash', esc(money(d.cash * share)), `${d.equity ? esc(((d.cash / d.equity) * 100).toFixed(0)) : 0}% is kept uninvested`)}
        ${kpi('Stocks held right now', held.length, 'each bought on a specific news event')}
      </div>
      <div class="card"><h2>Value of your share</h2>${chart(EQ.map((p) => ({ t: p.t, v: n(p.equity) * share })), d.start * scale, 'eqF')}</div>
      <div class="grid two stack">
        <div class="card"><h2>What your share holds today</h2>
          ${held.length ? `<div class="tablewrap"><table><thead><tr><th>Stock</th><th>Why it was bought</th><th class="num">Your share</th><th class="num">So far</th></tr></thead><tbody>${held.map((t) => `<tr><td class="sym">${esc(t.symbol)}</td><td><a href="${url(t.news?.url)}" target="_blank" rel="noopener noreferrer">${esc(t.news?.headline)}</a><div class="small muted">${esc(t.thesis || '')}</div></td><td class="num">${esc(money(n(t.last_price || t.entry_price) * n(t.qty) * share))}</td><td class="num ${cls(t.unrealized)}">${arrow(t.unrealized)}${esc(signed(n(t.unrealized) * share))}</td></tr>`).join('')}</tbody></table></div>` : '<p class="empty">Nothing is held at the moment; your share is all in cash.</p>'}
        </div>
        <div class="card"><h2>How your money is protected</h2>
          <ul class="rules">
            <li><span>No single stock can be more than</span><strong>${esc(S.conditions.max_position_pct)}% of the portfolio</strong></li>
            <li><span>Every stock is sold within</span><strong>${esc(S.conditions.max_hold_days)} trading days</strong></li>
            <li><span>Cash always kept back</span><strong>${esc(S.conditions.min_cash_pct)}%</strong></li>
            <li><span>Every trade has</span><strong>a written reason and a news link</strong></li>
            <li><span>Money at risk</span><strong>None. This is a practice account.</strong></li>
          </ul>
          <p class="small muted">${esc(fam.note || '')}</p>
        </div>
      </div>
      <div class="card stack"><h2>Recently completed trades</h2>
        ${recent.length ? `<div class="tablewrap"><table><thead><tr><th>Stock</th><th>Bought because</th><th>Sold</th><th class="num">Effect on your share</th></tr></thead><tbody>${recent.map((t) => `<tr><td class="sym">${esc(t.symbol)}</td><td><a href="${url(t.news?.url)}" target="_blank" rel="noopener noreferrer">${esc(t.news?.headline)}</a></td><td>${esc(when(t.exit_time))}<div class="small muted">${esc(t.exit_reason)}</div></td><td class="num ${cls(t.pnl)}">${arrow(t.pnl)}${esc(signed(n(t.pnl) * share))}</td></tr>`).join('')}</tbody></table></div><p class="small muted">${d.closed.length} trades completed so far: ${d.wins.length} gained and ${d.closed.length - d.wins.length} lost.</p>` : '<p class="empty">No trade has been completed yet.</p>'}
      </div>`;
    wireChart('eqF', 'Your share');
    document.getElementById('fam').addEventListener('change', (e) => { familyId = e.target.value; render(); });
  }

  // ---------- Mr Anand ----------
  function viewAnand() {
    const d = derive();
    const best = d.closed.slice().sort((a, b) => n(b.pnl) - n(a.pnl))[0]; const worst = d.closed.slice().sort((a, b) => n(a.pnl) - n(b.pnl))[0];
    const invested = d.equity - d.cash;
    const line = d.closed.length || d.open.length
      ? `The system has completed ${d.closed.length} trade${d.closed.length === 1 ? '' : 's'} (${d.wins.length} gained, ${d.closed.length - d.wins.length} lost) and holds ${d.open.length} stock${d.open.length === 1 ? '' : 's'} now. The portfolio is ${d.ret >= 0 ? 'up' : 'down'} ${Math.abs(d.ret).toFixed(2)}% on the $${d.start.toLocaleString('en-US')} it started with.`
      : 'The system is live and has not traded yet. It only buys on a specific news event, so it waits rather than trade without a reason.';
    app.innerHTML = `
      <h1>How the portfolio is doing</h1>
      <p class="lede">${esc(line)}</p>
      <div class="grid kpis">
        <div class="card kpi hero" style="grid-column: span 2"><div class="label">Portfolio value</div><div class="value">${esc(money(d.equity))}</div><div class="sub"><span class="${cls(d.ret)}">${arrow(d.ret)}${esc(signed(d.equity - d.start))} (${esc(pct(d.ret))})</span> since the start</div></div>
        ${kpi('Since the last close', `<span class="${cls(d.dayChange)}">${arrow(d.dayChange)}${esc(signed(d.dayChange))}</span>`, 'change in value')}
        ${kpi('Invested / cash', `${d.equity ? esc(((invested / d.equity) * 100).toFixed(0)) : 0}% / ${d.equity ? esc(((d.cash / d.equity) * 100).toFixed(0)) : 100}%`, `${esc(money(invested, 0))} in ${d.open.length} stocks`)}
        ${kpi('Trades completed', `${d.closed.length} <span class="muted small">of ${d.target}</span>`, `${d.closed.length ? Math.round((d.wins.length / d.closed.length) * 100) : 0}% gained`)}
      </div>
      <div class="card"><h2>Portfolio value</h2>${chart(EQ.map((p) => ({ t: p.t, v: p.equity })), d.start, 'eqA')}</div>
      <div class="grid two stack">
        <div class="card"><h2>Best and worst so far</h2>
          ${best ? `<ul class="rules"><li><span>Best trade: <strong>${esc(best.symbol)}</strong> · ${esc(best.news?.headline)}</span><strong class="${cls(best.pnl)}">${arrow(best.pnl)}${esc(signed(best.pnl))}</strong></li><li><span>Worst trade: <strong>${esc(worst.symbol)}</strong> · ${esc(worst.news?.headline)}</span><strong class="${cls(worst.pnl)}">${arrow(worst.pnl)}${esc(signed(worst.pnl))}</strong></li><li><span>Result from all completed trades</span><strong class="${cls(d.realized)}">${arrow(d.realized)}${esc(signed(d.realized))}</strong></li></ul>` : '<p class="empty">No trade has been completed yet.</p>'}
        </div>
        <div class="card"><h2>Why it does not go all-in</h2>
          <ul class="rules">
            <li><span>Most it can put in one stock</span><strong>${esc(S.conditions.max_position_pct)}%</strong></li>
            <li><span>Largest single holding right now</span><strong>${esc(Math.max(0, ...d.open.map((t) => n(t.pct_of_portfolio))).toFixed(1))}%</strong></li>
            <li><span>Cost of running the system so far</span><strong>$${esc(d.totalCost.toFixed(2))}</strong></li>
          </ul>
          <p class="small muted">The committee's rule: no single bad decision should be able to wipe out the portfolio.</p>
        </div>
      </div>`;
    wireChart('eqA', 'Portfolio value');
  }

  function render() {
    document.querySelectorAll('.roles button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.role === role)));
    tip.hidden = true;
    if (!S) {
      statusEl.textContent = 'Waiting for the first run';
      app.innerHTML = '<div class="card"><h2>The system has not saved its first run yet</h2><p class="muted">This page fills in on its own as soon as the trading system completes a check. It refreshes every minute.</p></div>';
      return;
    }
    const open = S.clock?.is_open;
    statusEl.innerHTML = `<span>US market: <b>${open ? 'open' : 'closed'}</b>${S.clock?.next_open && !open ? ` · opens ${esc(when(S.clock.next_open))}` : ''}${open && S.clock?.next_close ? ` · closes ${esc(when(S.clock.next_close))}` : ''}</span><span>Last system check: <b>${esc(when(S.health?.last_tick))}</b> (${esc(ago(S.health?.last_tick))})</span><span>Pilot window: <b>${esc(dayLabel(S.pilot.start_date))} to ${esc(dayLabel(S.pilot.end_date))} 2026</b></span>`;
    ({ karthik: viewKarthik, family: viewFamily, anand: viewAnand })[role]();
  }

  document.querySelectorAll('.roles button').forEach((b) => b.addEventListener('click', () => { role = b.dataset.role; history.replaceState(null, '', `#${role}`); render(); window.scrollTo(0, 0); }));
  load();
  setInterval(() => { if (!document.activeElement || document.activeElement.id !== 'q') load(); }, 60000);
})();
