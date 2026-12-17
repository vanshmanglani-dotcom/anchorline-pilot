/* Anchorline pilot dashboard. Reads the system's saved records and renders three views.
   Every value taken from the records is escaped before it reaches the page. */
(() => {
  const CFG = window.ANCHORLINE || {};
  const qs = new URLSearchParams(location.search);
  const override = qs.get('data'); // local preview only (same origin)
  const BASE = override && !/^[a-z]+:|^\/\//i.test(override) ? override : CFG.dataBase;
  const $ = (id) => document.getElementById(id);
  const app = $('app'); const tip = $('tip');
  $('repoLink').href = CFG.repoUrl || '#';
  $('dataLink').href = `${CFG.repoUrl || ''}/tree/data`;

  let S = null; let EQ = [];
  let role = (location.hash || '#karthik').slice(1).split('/')[0];
  if (!['karthik', 'family', 'anand'].includes(role)) role = 'karthik';
  let tab = 'all'; let search = ''; let familyId = null; let showAll = false;

  // ---------- formatting ----------
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const url = (u) => (/^https?:\/\//i.test(String(u || '')) ? esc(u) : '#');
  const n = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
  const money = (x, d = 2) => `${n(x) < 0 ? '-' : ''}$${Math.abs(n(x)).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`;
  const signed = (x, d = 2) => `${n(x) > 0 ? '+' : n(x) < 0 ? '-' : ''}$${Math.abs(n(x)).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`;
  const pct = (x, d = 2) => `${Math.abs(n(x)).toFixed(d)}%`;
  const dir = (x) => (n(x) > 0.00001 ? 'up' : n(x) < -0.00001 ? 'down' : 'flat');
  const pill = (x, text) => `<span class="pill ${dir(x)}"><i aria-hidden="true">${dir(x) === 'up' ? '↑' : dir(x) === 'down' ? '↓' : '•'}</i>${esc(text)}</span>`;
  const IST = (t, opts = {}) => (t ? new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true, ...opts }).format(new Date(t)) : '');
  const when = (t) => (t ? `${IST(t)} IST` : '');
  const dayLabel = (d) => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(`${String(d).slice(0, 10)}T12:00:00Z`));
  const ago = (t) => { if (!t) return ''; const m = Math.round((Date.now() - new Date(t)) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`; };
  const reasonText = (t) => String(t.reason || '').replace('{{FILL}}', `${t.qty} ${t.symbol} shares (order awaiting fill)`);
  const judged = (j) => (!j || j === 'rules' ? 'the keyword rulebook' : j === 'claude' ? 'Claude' : j);

  async function getJson(file) {
    const r = await fetch(`${BASE}/${file}?t=${Math.floor(Date.now() / 60000)}`, { cache: 'no-store' });
    if (!r.ok) throw new Error(String(r.status));
    return r.json();
  }
  async function load() {
    try {
      const [s, e] = await Promise.all([getJson('state.json'), getJson('equity.json').catch(() => [])]);
      if (S && s.updated_at === S.updated_at) return; // nothing new: keep open rows open
      S = s; EQ = Array.isArray(e) ? e : [];
    } catch { if (S) return; }
    render();
  }

  // ---------- numbers ----------
  function derive() {
    const start = n(S.pilot?.start_equity) || 100000;
    const equity = n(S.account?.equity) || start;
    const trades = (S.trades || []).filter((t) => t.status !== 'void');
    const closed = trades.filter((t) => t.status === 'closed');
    const open = trades.filter((t) => ['open', 'closing', 'pending_entry'].includes(t.status));
    const wins = closed.filter((t) => n(t.pnl) > 0);
    const realized = closed.reduce((a, t) => a + n(t.pnl), 0);
    const unrealized = open.reduce((a, t) => a + n(t.unrealized), 0);
    const costs = Object.entries(S.costs || {}).sort();
    const costOf = (c) => n(c.llm_usd) + n(c.infra_usd);
    const totalCost = costs.reduce((a, [, c]) => a + costOf(c), 0);
    const lastEq = n(S.account?.last_equity);
    return {
      start, equity, trades, closed, open, wins, realized, unrealized, costs, costOf, totalCost,
      dayChange: lastEq ? equity - lastEq : 0, ret: (equity / start - 1) * 100, gain: equity - start,
      cash: n(S.account?.cash), target: n(S.pilot?.target_completed_trades) || 20,
    };
  }
  function dailyPnl(points) {
    const byDay = new Map();
    for (const p of points) {
      const d = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(p.t));
      if (!byDay.has(d)) byDay.set(d, { first: n(p.v), last: n(p.v) });
      byDay.get(d).last = n(p.v);
    }
    const out = []; let prev = null;
    for (const [d, v] of byDay) { const base = prev ?? v.first; out.push({ d, v: v.last - base }); prev = v.last; }
    return out;
  }

  // ---------- area chart ----------
  function areaChart(points, start, id, label) {
    if (points.length < 2) return '<p class="empty">The chart appears once the system has recorded two or more checks.</p>';
    const W = 960; const H = 300; const L = 52; const R = 12; const T = 16; const B = 40;
    const ys = points.map((p) => n(p.v));
    let lo = Math.min(...ys, start); let hi = Math.max(...ys, start);
    const pad = Math.max((hi - lo) * 0.25, start * 0.002); lo -= pad; hi += pad;
    const X = (i) => L + (i / (points.length - 1)) * (W - L - R); // by observation, so nights do not flatten the line
    const Y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
    const step = (hi - lo) / 4; const kd = step < 10 ? 3 : step < 100 ? 2 : step < 1000 ? 1 : 0;
    const fmtK = (v) => (Math.abs(v) >= 1000 ? `${(v / 1000).toFixed(kd)}k` : v.toFixed(step < 1 ? 2 : 0));
    let grid = '';
    for (let i = 0; i <= 4; i++) { const v = lo + ((hi - lo) * i) / 4; grid += `<line class="gl" x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}"/><text class="ax" x="${L - 10}" y="${Y(v) + 4}" text-anchor="end">${esc(fmtK(v))}</text>`; }
    let xl = ''; let lastDay = ''; let lastX = -99;
    points.forEach((p, i) => {
      const d = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', day: 'numeric', month: 'short' }).format(new Date(p.t));
      if (d !== lastDay && X(i) - lastX > 70) { lastDay = d; lastX = X(i); xl += `<text class="ax" x="${X(i)}" y="${H - 12}" text-anchor="middle">${esc(d)}</text>`; }
    });
    const line = points.map((p, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)},${Y(n(p.v)).toFixed(1)}`).join('');
    const area = `${line}L${X(points.length - 1).toFixed(1)},${H - B}L${L},${H - B}Z`;
    const data = points.map((p, i) => [Math.round(X(i) * 10) / 10, Math.round(Y(n(p.v)) * 10) / 10, p.t, n(p.v)]);
    return `<div class="chart" id="${id}" data-label="${esc(label)}" data-points='${esc(JSON.stringify(data))}'>
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)} over time, against the ${esc(money(start, 0))} starting value">
        <defs><linearGradient id="${id}-g" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#ffffff" stop-opacity=".22"/><stop offset="1" stop-color="#ffffff" stop-opacity="0"/></linearGradient></defs>
        ${grid}${xl}
        <path d="${area}" fill="url(#${id}-g)"/>
        <line class="base" x1="${L}" x2="${W - R}" y1="${Y(start)}" y2="${Y(start)}"/>
        <text class="ax" x="${W - R}" y="${Y(start) - 7}" text-anchor="end">Start ${esc(money(start, 0))}</text>
        <path class="ln" d="${line}"/>
        <line class="cross" x1="0" x2="0" y1="${T}" y2="${H - B}" visibility="hidden"/>
        <circle class="dot" r="5" visibility="hidden"/>
        <g class="xpill" visibility="hidden"><rect x="-38" y="${H - 31}" width="76" height="26" rx="13"/><text x="0" y="${H - 13}" text-anchor="middle"></text></g>
        <rect x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}" fill="transparent"/>
      </svg></div>`;
  }
  function wireChart(id) {
    const el = $(id); if (!el) return;
    const pts = JSON.parse(el.dataset.points); const label = el.dataset.label;
    const svg = el.querySelector('svg'); const cross = el.querySelector('.cross'); const dot = el.querySelector('.dot');
    const xp = el.querySelector('.xpill'); const xpt = xp.querySelector('text');
    const show = (ev) => {
      const box = svg.getBoundingClientRect(); const px = ((ev.clientX - box.left) / box.width) * 960;
      let best = pts[0]; for (const p of pts) if (Math.abs(p[0] - px) < Math.abs(best[0] - px)) best = p;
      for (const a of ['x1', 'x2']) cross.setAttribute(a, best[0]);
      dot.setAttribute('cx', best[0]); dot.setAttribute('cy', best[1]);
      xp.setAttribute('transform', `translate(${Math.min(Math.max(best[0], 90), 910)},0)`);
      xpt.textContent = IST(best[2], { hour: undefined, minute: undefined });
      [cross, dot, xp].forEach((e) => e.setAttribute('visibility', 'visible'));
      tip.hidden = false;
      tip.innerHTML = `<div class="t">${esc(when(best[2]))}</div><div class="r"><span class="sw"></span>${esc(label)}<b>${esc(money(best[3]))}</b></div>`;
      tip.style.left = `${Math.min(ev.clientX + 16, innerWidth - 240)}px`; tip.style.top = `${ev.clientY - 64}px`;
    };
    const hide = () => { tip.hidden = true; [cross, dot, xp].forEach((e) => e.setAttribute('visibility', 'hidden')); };
    svg.addEventListener('pointermove', show); svg.addEventListener('pointerdown', show); svg.addEventListener('pointerleave', hide);
  }

  // ---------- shared pieces ----------
  const kpi = (label, value, foot = '', right = '') => `<div class="card kpi"><div class="top"><span>${esc(label)}</span>${right}</div><div class="val"><strong>${value}</strong>${foot ? `<span>${foot}</span>` : ''}</div></div>`;
  const statusTag = (t) => (t.status === 'closed' ? (n(t.pnl) > 0 ? '<span class="tag up">Gained</span>' : '<span class="tag down">Lost</span>')
    : t.status === 'pending_entry' ? '<span class="tag warn">Order pending</span>' : t.status === 'closing' ? '<span class="tag warn">Selling</span>' : '<span class="tag">Open</span>');
  function rulesList(c) {
    const rows = [
      ['Largest share of the portfolio in one stock', `${c.max_position_pct}%`], ['Every position sold within', `${c.max_hold_days} trading days`],
      ['Cash always kept back', `${c.min_cash_pct}%`], ['New positions per day', `at most ${c.max_new_positions_per_day}`],
      ['Stop-loss / take-profit', `-${c.stop_loss_pct}% / +${c.take_profit_pct}%`], ['New buying', c.trading_halted ? 'Paused' : 'Active'],
    ];
    if ((c.banned_symbols || []).length) rows.push(['Not trading', c.banned_symbols.join(', ')]);
    if (c.allowed_symbols) rows.push(['Only trading', c.allowed_symbols.join(', ')]);
    return `<ul class="kv">${rows.map(([a, b]) => `<li><span>${esc(a)}</span><strong>${esc(b)}</strong></li>`).join('')}</ul>`;
  }
  function statusCard() {
    const open = S?.clock?.is_open; const d = S ? derive() : null;
    $('statusCard').innerHTML = S ? `
      <div class="title"><span class="dot ${open ? 'live' : ''}"></span>US market ${open ? 'open' : 'closed'}</div>
      <div class="row"><span>${open ? 'Closes' : 'Opens'}</span><b>${esc(when(open ? S.clock.next_close : S.clock?.next_open))}</b></div>
      <div class="row"><span>Last check</span><b>${esc(ago(S.health?.last_tick))}</b></div>
      <div class="row"><span>Pilot</span><b>14 to 18 Dec</b></div>
      <div class="row"><span>Completed trades</span><b>${d.closed.length} of ${d.target}</b></div>
      <div class="progress" aria-hidden="true"><i style="width:${Math.min(100, (d.closed.length / d.target) * 100)}%"></i></div>` : '<div class="title"><span class="dot"></span>Waiting for data</div>';
  }
  function sectionsNav() {
    const items = role === 'karthik'
      ? [['overview', 'Overview'], ['trades', 'Trades and reasons'], ['conditions', 'Pilot conditions'], ['sources', 'Source trust'], ['costs', 'Running cost'], ['emails', 'Emails'], ['passed', 'News passed on'], ['health', 'System health']]
      : role === 'family' ? [['overview', 'Your share'], ['holdings', 'Holdings'], ['protect', 'Safeguards'], ['recent', 'Completed trades']]
        : [['overview', 'Summary'], ['daily', 'Day by day'], ['bestworst', 'Best and worst']];
    $('sections').innerHTML = `<p class="nav-label">On this page</p><nav class="nav" aria-label="Sections">${items.map(([id, l]) => `<a href="#${role}/${id}" data-jump="${id}">${esc(l)}</a>`).join('')}</nav>`;
    $('sections').querySelectorAll('[data-jump]').forEach((a) => a.addEventListener('click', (e) => {
      e.preventDefault(); const t = $(`s-${a.dataset.jump}`); if (t) t.scrollIntoView({ behavior: 'smooth', block: 'start' });
      $('side').classList.remove('open'); $('menuBtn').setAttribute('aria-expanded', 'false');
    }));
  }

  // ---------- Karthik ----------
  function tradeRows(list, c) {
    return list.map((t) => {
      const res = t.status === 'closed' ? t.pnl : t.unrealized; const resPct = t.status === 'closed' ? t.pnl_pct : t.unrealized_pct;
      return `<tr>
        <td><div class="sym">${esc(t.symbol)}</div><div style="margin-top:6px">${statusTag(t)}</div></td>
        <td style="min-width:300px"><a class="headline" href="${url(t.news?.url)}" target="_blank" rel="noopener noreferrer">${esc(t.news?.headline)}</a>
          <div class="sm">${esc(t.news?.source_label)} · published ${esc(when(t.news?.published_at))}</div>
          <details><summary>Written reason and checks</summary><div class="why">
            <p>${esc(reasonText(t))}</p>
            ${(t.corroboration || []).map((x) => `<p class="sm">Supporting: <a class="headline" href="${url(x.url)}" target="_blank" rel="noopener noreferrer">${esc(x.headline)}</a> (${esc(x.source_label)})</p>`).join('')}
            ${(t.trims || []).filter((x) => x.filled).map((x) => `<p class="sm">Trimmed ${esc(x.qty)} shares at ${esc(money(x.price))}: ${esc(x.why)}</p>`).join('')}
            ${t.exit_reason ? `<p><b>Why it was sold (${esc(t.exit_reason)}):</b> ${esc(t.exit_detail || '')} ${t.exit_news ? `<a class="headline" href="${url(t.exit_news.url)}" target="_blank" rel="noopener noreferrer">Exit news</a>` : ''}</p>` : ''}
            <p class="sm">Judged by ${esc(judged(t.judged_by))} · event strength ${esc(t.conviction)} · source trust at entry ${esc(t.trust_at_entry)} · score ${esc(t.score)}</p>
          </div></details></td>
        <td class="num">${esc(t.qty_bought || t.qty)}<div class="sm">${t.entry_price ? esc(money(t.entry_price)) : 'pending'}</div></td>
        <td class="num">${esc(IST(t.entry_time || t.entry_submitted_at))}<div class="sm">${t.exit_time ? `sold ${esc(IST(t.exit_time))}` : `day ${esc(t.sessions_held || 1)} of ${esc(c.max_hold_days)}`}</div></td>
        <td class="num ${dir(res)}">${t.entry_price ? `${esc(signed(res))}<div class="sm ${dir(res)}">${n(resPct) >= 0 ? '+' : '-'}${esc(pct(resPct))}${t.status === 'closed' ? '' : ' so far'}</div>` : '–'}</td>
      </tr>`;
    }).join('');
  }
  function viewKarthik() {
    const d = derive(); const c = S.conditions || {};
    const q = search.toUpperCase();
    const list = d.trades.filter((t) => (tab === 'all' || (tab === 'open' ? t.status !== 'closed' : t.status === 'closed')) && (!q || t.symbol.includes(q))).slice().reverse();
    const lost = d.closed.length - d.wins.length;
    const segs = [[d.open.length, '#8b8b90'], [d.wins.length, 'var(--up)'], [lost, 'var(--down)']].filter(([v]) => v > 0);
    const costRows = d.costs.slice().reverse();
    const today = costRows[0];
    const sources = Object.values(S.sources || {}).filter((s) => s.trades > 0 || s.kind !== 'publisher')
      .sort((a, b) => b.trades - a.trades || b.trust - a.trust).slice(0, 12);
    const seen = Object.values(S.sources || {}).filter((s) => s.kind === 'publisher' && !s.trades).length;
    const skips = (S.decisions || []).filter((x) => x.action === 'skip').slice(-30).reverse();
    const skipCounts = {};
    for (const day of Object.values(S.days || {})) for (const [k, v] of Object.entries(day.skipped || {})) skipCounts[k] = (skipCounts[k] || 0) + v;
    const read = Object.values(S.days || {}).reduce((a, x) => a + n(x.news_read), 0);
    const warnings = S.health?.warnings || [];

    app.innerHTML = `
      <div class="page-head" id="s-overview"><div><h1>Dashboard</h1><p>Every trade the system has made, the news behind it, the reason written at the time, and what the system costs to run each day.</p></div>
        <span class="tag">Paper account · no real money</span></div>
      ${warnings.length ? `<div class="note"><b>System notes:</b> ${warnings.map(esc).join(' · ')}</div>` : ''}
      <div class="grid g-kpi">
        ${kpi('Portfolio value', esc(money(d.equity, 0)), `${esc(signed(d.gain, 0))} since start`, pill(d.ret, pct(d.ret)))}
        ${kpi('Completed trades', `${d.closed.length}`, `of ${d.target} needed · ${d.wins.length} gained · ${lost} lost`)}
        ${kpi('Cash kept back', `${d.equity ? ((d.cash / d.equity) * 100).toFixed(0) : 100}%`, `${esc(money(d.cash, 0))} · floor ${esc(c.min_cash_pct)}%`)}
        ${kpi('Running cost today', esc(`$${today ? d.costOf(today[1]).toFixed(2) : '0.00'}`), `$${esc(d.totalCost.toFixed(2))} in total`)}
      </div>

      <div class="card stack">
        <div class="card-head"><div><h2>Portfolio value over time</h2><p class="big">${esc(money(d.equity))}</p></div>${pill(d.ret, `${pct(d.ret)} since start`)}</div>
        ${areaChart(EQ.map((p) => ({ t: p.t, v: p.equity })), d.start, 'eqK', 'Portfolio value')}
      </div>

      <div class="stack">
        <div class="card" id="s-trades">
          <div class="card-head"><h2>Trades and their reasons</h2><span class="sub">${list.length} shown</span></div>
          <div class="tabs" role="tablist">${[['all', 'All'], ['open', 'Open'], ['closed', 'Completed']].map(([k, l]) => `<button type="button" role="tab" data-tab="${k}" aria-selected="${tab === k}">${l}</button>`).join('')}</div>
          <div class="seg" aria-hidden="true">${segs.map(([v, col]) => `<i style="flex:${v};background:${col}"></i>`).join('') || '<i style="flex:1;background:var(--card-2)"></i>'}</div>
          <div class="tiles">
            <div class="tile"><div class="bar" style="background:#8b8b90"></div><div class="lbl">Open</div><div class="num">${d.open.length}<span>positions</span></div></div>
            <div class="tile"><div class="bar" style="background:var(--up)"></div><div class="lbl">Completed, gained</div><div class="num">${d.wins.length}<span>trades</span></div></div>
            <div class="tile"><div class="bar" style="background:var(--down)"></div><div class="lbl">Completed, lost</div><div class="num">${lost}<span>trades</span></div></div>
          </div>
          ${list.length ? `<div class="tablewrap"><table><thead><tr><th>Stock</th><th>News event and reason</th><th class="num">Shares</th><th class="num">Bought (IST)</th><th class="num">Result</th></tr></thead><tbody>${tradeRows(showAll || search ? list : list.slice(0, 12), c)}</tbody></table></div>
              ${list.length > 12 && !search ? `<button type="button" class="more" id="moreBtn">${showAll ? 'Show fewer' : `Show all ${list.length} trades`}</button>` : ''}`
            : `<p class="empty">${search ? `No trade in ${esc(q)}.` : 'No trades here yet. The system only buys on a specific news event.'}</p>`}
        </div>
      </div>
      <div class="grid g-2 stack">
          <div class="card" id="s-conditions"><div class="card-head"><h2>Pilot conditions in force</h2>${c.trading_halted ? '<span class="tag warn">Buying paused</span>' : '<span class="tag up">Active</span>'}</div>
            ${rulesList(c)}
            ${(c.standing_instructions || []).map((s) => `<p class="sm" style="margin:12px 0 0"><span class="tag warn">Standing instruction</span> ${esc(s.text)} · since ${esc(when(s.since))}</p>`).join('')}
            <h2 style="margin:20px 0 6px">Changes received from Karthik</h2>
            ${(c.history || []).length ? `<div class="feed">${c.history.slice().reverse().map((x) => `<div class="it"><span class="tag up">Applied</span><div><div>${esc(x.email_subject)}</div><div class="sm">${esc(when(x.t))}</div>${(x.changes || []).map((y) => `<div class="sm">${y.key === 'standing_instruction' ? `From now on: ${esc(y.to)}` : `${esc(y.label)}: ${esc(y.from)} → ${esc(y.to)}`}</div>`).join('')}${(x.notes || []).map((y) => `<div class="sm">${esc(y)}</div>`).join('')}</div></div>`).join('')}</div>`
              : '<p class="sm">None yet. The pilot is running on its original conditions.</p>'}
          </div>
          <div class="card" id="s-sources"><div class="card-head"><h2>How far each source is trusted</h2></div>
            <p class="sm" style="margin:-6px 0 8px">Trust moves after every completed trade: up when the trade gains, down when it loses. Below 0.20 a source is muted. The tick marks the starting value.</p>
            ${sources.map((s) => `<div class="trust"><div class="name" title="${esc(s.label)}">${esc(s.label)}<div class="sm">${s.trades ? `${esc(s.wins)} gained · ${esc(s.losses)} lost` : 'no completed trades yet'}${s.muted ? ' · muted' : ''}</div></div><div class="meter"><i class="${n(s.trust) < 0.2 ? 'low' : ''}" style="width:${Math.round(n(s.trust) * 100)}%"></i><u style="left:${Math.round(n(s.initial_trust) * 100)}%"></u></div><div class="num">${esc(n(s.trust).toFixed(2))}</div></div>`).join('')}
            ${seen ? `<p class="sm" style="margin:10px 0 0">${seen} other publishers have been read; each gets its own trust score once a trade comes from it.</p>` : ''}
          </div>
      </div>

      <div class="grid g-2 stack">
        <div class="card" id="s-costs"><div class="card-head"><h2>Cost of running the system, by day</h2><span class="sub">New York trading days</span></div>
          ${costRows.length ? `<div class="tablewrap"><table><thead><tr><th>Day</th><th class="num">Checks</th><th class="num">AI calls</th><th class="num">AI tokens</th><th class="num">Cost</th></tr></thead><tbody>
            ${costRows.map(([date, x]) => `<tr><td>${esc(dayLabel(date))}</td><td class="num">${esc(x.runs)}</td><td class="num">${esc(x.llm_calls)}</td><td class="num">${esc((n(x.input_tokens) + n(x.output_tokens)).toLocaleString('en-US'))}</td><td class="num"><b>$${esc(d.costOf(x).toFixed(4))}</b></td></tr>`).join('')}
          </tbody></table></div>` : '<p class="empty">No runs recorded yet.</p>'}
          <h2 style="margin:18px 0 4px">What makes up the cost</h2>
          <ul class="kv"><li><span>AI model (${esc(S.health?.model || S.health?.llm || 'none')}), priced at the paid list rate</span><strong>shown above</strong></li>
            ${(S.infra_costs || []).map((x) => `<li><span>${esc(x.item)}</span><strong>$${esc(n(x.usd_per_day).toFixed(2))} / day</strong></li>`).join('')}</ul>
        </div>
        <div class="card" id="s-emails"><div class="card-head"><h2>Emails</h2></div>
          <h2 style="font-size:13px;color:var(--muted);margin-bottom:4px">Daily reports sent to Karthik</h2>
          ${(S.reports || []).length ? `<div class="feed">${S.reports.slice().reverse().map((r) => `<div class="it"><span class="tag ${r.final ? 'up' : ''}">${r.final ? 'Final' : r.quiet ? 'Quiet day' : 'Report'}</span><div><a class="headline" href="${url(`${CFG.repoUrl}/blob/data/${r.file}`)}" target="_blank" rel="noopener noreferrer">${esc(r.subject)}</a><div class="sm">Sent ${esc(when(r.sent_at))}${r.late ? ' · after the open (system went live during the session)' : ''}</div></div></div>`).join('')}</div>` : '<p class="sm">None yet.</p>'}
          ${S.unsent_report ? `<p class="sm"><span class="tag down">Not sent</span> ${esc(S.unsent_report.error)}</p>` : ''}
          <h2 style="font-size:13px;color:var(--muted);margin:18px 0 4px">Received from Karthik</h2>
          ${(S.emails || []).length ? `<div class="feed">${S.emails.slice().reverse().map((e) => `<div class="it"><span class="tag ${e.verdict === 'applied' ? 'up' : ['rejected', 'refused'].includes(e.verdict) ? 'down' : e.verdict === 'paused' ? 'warn' : ''}">${esc(e.verdict)}</span><div>${esc(e.subject || '(no subject)')}<div class="sm">${esc(when(e.received_at || e.t))} · ${esc(e.summary)}${e.replied ? ' · acknowledged by reply' : ''}</div></div></div>`).join('')}</div>` : '<p class="sm">Nothing yet.</p>'}
          <p class="sm" style="margin-top:12px">${n(S.email_counts?.ignored)} other emails reached the mailbox from senders who may not change the pilot. They were not opened or acted on.</p>
        </div>
      </div>

      <div class="grid g-21 stack">
        <div class="card" id="s-passed"><div class="card-head"><h2>News considered and passed on</h2><span class="sub">${read.toLocaleString('en-US')} items read</span></div>
          <p class="sm" style="margin:-6px 0 10px">A trade without a good reason is worse than no trade. These are the latest items looked at closely and not traded.</p>
          ${skips.length ? `<div class="tablewrap"><table><thead><tr><th>Time (IST)</th><th>Stock</th><th>Headline</th><th>Why not</th></tr></thead><tbody>${skips.map((x) => `<tr><td class="num">${esc(IST(x.t))}</td><td class="sym">${esc(x.symbol)}</td><td><a class="headline" href="${url(x.url)}" target="_blank" rel="noopener noreferrer">${esc(x.headline)}</a></td><td><span class="tag">${esc(x.bucket)}</span><div class="sm">${esc(x.reason)}</div></td></tr>`).join('')}</tbody></table></div>` : '<p class="empty">Nothing yet.</p>'}
        </div>
        <div>
          <div class="card"><div class="card-head"><h2>Why news was passed on</h2></div>
            <ul class="kv">${Object.entries(skipCounts).sort((a, b) => b[1] - a[1]).slice(0, 9).map(([k, v]) => `<li><span>${esc(k)}</span><strong>${esc(v)}</strong></li>`).join('') || '<li><span>No items yet</span><strong></strong></li>'}</ul>
          </div>
          <div class="card stack" id="s-health"><div class="card-head"><h2>System health</h2></div>
            <ul class="kv">
              <li><span>Last check</span><strong>${esc(when(S.health?.last_tick))}</strong></li>
              <li><span>Paper-trading account</span><strong>${esc(S.health?.broker || 'unknown')}</strong></li>
              <li><span>Mailbox</span><strong>${esc(S.health?.mail || 'unknown')}</strong></li>
              <li><span>News judged by</span><strong>${esc(S.health?.llm || 'unknown')}</strong></li>
              ${Object.entries(S.feeds || {}).map(([k, v]) => `<li><span>Feed: ${esc(k)}</span><strong>${v.ok ? '<span class="up">answering</span>' : '<span class="down">down</span>'}</strong></li>`).join('')}
            </ul>
          </div>
        </div>
      </div>`;
    wireChart('eqK');
    app.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => { tab = b.dataset.tab; render(); }));
    const more = $('moreBtn'); if (more) more.addEventListener('click', () => { showAll = !showAll; render(); });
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
    const held = d.open.filter((t) => t.entry_price);
    const recent = d.closed.slice(-10).reverse();
    app.innerHTML = `
      <div class="page-head" id="s-overview"><div><h1>${esc(f.name)}'s share</h1><p>A practice portfolio of pretend money trading at real US prices, 14 to 18 December 2026. This page shows only this family's slice.</p></div>
        <select id="fam" aria-label="Choose a family">${list.map((x) => `<option value="${esc(x.id)}" ${x.id === f.id ? 'selected' : ''}>${esc(x.name)}${x.id === fam.representative ? ' (representative)' : ''}</option>`).join('')}</select></div>
      <div class="grid g-kpi">
        ${kpi('Your share is worth', esc(money(value)), `on ${esc(money(f.contribution, 0))} put in`, pill(d.ret, pct(d.ret)))}
        ${kpi('Gain or loss so far', `<span class="${dir(gain)}">${esc(signed(gain))}</span>`, 'since the start')}
        ${kpi('Your slice of the portfolio', `${(share * 100).toFixed(1)}%`, `of ${esc(money(d.equity, 0))}`)}
        ${kpi('Held as cash', esc(money(d.cash * share, 0)), `${d.equity ? ((d.cash / d.equity) * 100).toFixed(0) : 100}% kept uninvested`)}
      </div>
      <div class="card stack"><div class="card-head"><div><h2>Value of your share</h2><p class="big">${esc(money(value))}</p></div>${pill(d.ret, `${pct(d.ret)} since start`)}</div>
        ${areaChart(EQ.map((p) => ({ t: p.t, v: n(p.equity) * share })), d.start * share, 'eqF', 'Your share')}</div>
      <div class="grid g-21 stack">
        <div class="card" id="s-holdings"><div class="card-head"><h2>What your share holds today</h2><span class="sub">${held.length} stocks</span></div>
          ${held.length ? `<div class="tablewrap"><table><thead><tr><th>Stock</th><th>Why it was bought</th><th class="num">Your part</th><th class="num">So far</th></tr></thead><tbody>${held.map((t) => `<tr><td class="sym">${esc(t.symbol)}</td><td><a class="headline" href="${url(t.news?.url)}" target="_blank" rel="noopener noreferrer">${esc(t.news?.headline)}</a><div class="sm">${esc(t.thesis || '')}</div></td><td class="num">${esc(money(n(t.last_price || t.entry_price) * n(t.qty) * share))}</td><td class="num ${dir(t.unrealized)}">${esc(signed(n(t.unrealized) * share))}</td></tr>`).join('')}</tbody></table></div>` : '<p class="empty">Nothing is held right now; your share is all in cash.</p>'}
        </div>
        <div class="card" id="s-protect"><div class="card-head"><h2>How your money is protected</h2></div>
          <ul class="kv">
            <li><span>Most in any one stock</span><strong>${esc(S.conditions.max_position_pct)}% of the portfolio</strong></li>
            <li><span>Every stock sold within</span><strong>${esc(S.conditions.max_hold_days)} trading days</strong></li>
            <li><span>Cash always kept back</span><strong>${esc(S.conditions.min_cash_pct)}%</strong></li>
            <li><span>Every trade has</span><strong>a written reason and news link</strong></li>
            <li><span>Real money at risk</span><strong>None, practice account</strong></li>
          </ul>
          <p class="sm" style="margin:12px 0 0">${esc(fam.note || '')}</p>
        </div>
      </div>
      <div class="card stack" id="s-recent"><div class="card-head"><h2>Recently completed trades</h2><span class="sub">${d.closed.length} completed · ${d.wins.length} gained</span></div>
        ${recent.length ? `<div class="tablewrap"><table><thead><tr><th>Stock</th><th>Bought because</th><th>Sold</th><th class="num">Effect on your share</th></tr></thead><tbody>${recent.map((t) => `<tr><td class="sym">${esc(t.symbol)}</td><td><a class="headline" href="${url(t.news?.url)}" target="_blank" rel="noopener noreferrer">${esc(t.news?.headline)}</a></td><td>${esc(when(t.exit_time))}<div class="sm">${esc(t.exit_reason)}</div></td><td class="num ${dir(t.pnl)}">${esc(signed(n(t.pnl) * share))}</td></tr>`).join('')}</tbody></table></div>` : '<p class="empty">No trade has been completed yet.</p>'}
      </div>`;
    wireChart('eqF');
    $('fam').addEventListener('change', (e) => { familyId = e.target.value; render(); });
  }

  // ---------- Mr Anand ----------
  function viewAnand() {
    const d = derive();
    const sorted = d.closed.slice().sort((a, b) => n(b.pnl) - n(a.pnl));
    const best = sorted[0]; const worst = sorted[sorted.length - 1];
    const invested = d.equity - d.cash;
    const days = dailyPnl(EQ.map((p) => ({ t: p.t, v: p.equity })));
    const maxAbs = Math.max(1, ...days.map((x) => Math.abs(x.v)));
    const largest = Math.max(0, ...d.open.map((t) => n(t.pct_of_portfolio)));
    const line = d.closed.length || d.open.length
      ? `${d.closed.length} trades completed (${d.wins.length} gained, ${d.closed.length - d.wins.length} lost) and ${d.open.length} stocks held now. The portfolio is ${d.ret >= 0 ? 'up' : 'down'} ${pct(d.ret)} on the $${d.start.toLocaleString('en-US')} it started with.`
      : 'The system is live and waiting for a specific news event before it buys.';
    app.innerHTML = `
      <div class="page-head" id="s-overview"><div><h1>How the portfolio is doing</h1><p>${esc(line)}</p></div></div>
      <div class="grid g-kpi">
        ${kpi('Portfolio value', esc(money(d.equity, 0)), `${esc(signed(d.gain, 0))} since start`, pill(d.ret, pct(d.ret)))}
        ${kpi('Since the last close', `<span class="${dir(d.dayChange)}">${esc(signed(d.dayChange, 0))}</span>`, 'change in value')}
        ${kpi('Invested', `${d.equity ? ((invested / d.equity) * 100).toFixed(0) : 0}%`, `${esc(money(invested, 0))} in ${d.open.length} stocks`)}
        ${kpi('Trades completed', `${d.closed.length}`, `of ${d.target} · ${d.closed.length ? Math.round((d.wins.length / d.closed.length) * 100) : 0}% gained`)}
      </div>
      <div class="card stack"><div class="card-head"><div><h2>Portfolio value over time</h2><p class="big">${esc(money(d.equity))}</p></div>${pill(d.ret, `${pct(d.ret)} since start`)}</div>
        ${areaChart(EQ.map((p) => ({ t: p.t, v: p.equity })), d.start, 'eqA', 'Portfolio value')}</div>
      <div class="grid g-3 stack">
        <div class="card" id="s-daily"><div class="card-head"><h2>Gain or loss by day</h2></div>
          ${days.length ? `<div class="bars" role="img" aria-label="Gain or loss for each trading day">${days.map((x) => `<div class="b"><b class="${dir(x.v)}">${esc(signed(x.v, 0))}</b><div class="col ${x.v < 0 ? 'neg' : ''}" style="height:${Math.max(3, (Math.abs(x.v) / maxAbs) * 100)}px"></div><small>${esc(dayLabel(x.d))}</small></div>`).join('')}</div>` : '<p class="empty">No trading days yet.</p>'}
        </div>
        <div class="card" id="s-bestworst"><div class="card-head"><h2>Best and worst trades</h2></div>
          ${best && sorted.length === 1 ? `<ul class="kv"><li><span><b>${esc(best.symbol)}</b> (the only completed trade so far)<div class="sm">${esc(best.news?.headline)}</div></span><strong class="${dir(best.pnl)}">${esc(signed(best.pnl))}</strong></li></ul>` : best ? `<ul class="kv"><li><span><b>${esc(best.symbol)}</b><div class="sm">${esc(best.news?.headline)}</div></span><strong class="${dir(best.pnl)}">${esc(signed(best.pnl))}</strong></li><li><span><b>${esc(worst.symbol)}</b><div class="sm">${esc(worst.news?.headline)}</div></span><strong class="${dir(worst.pnl)}">${esc(signed(worst.pnl))}</strong></li><li><span>All completed trades</span><strong class="${dir(d.realized)}">${esc(signed(d.realized))}</strong></li></ul>` : '<p class="empty">No trade has been completed yet.</p>'}
        </div>
        <div class="card"><div class="card-head"><h2>Why it does not go all-in</h2></div>
          <ul class="kv"><li><span>Most allowed in one stock</span><strong>${esc(S.conditions.max_position_pct)}%</strong></li><li><span>Largest holding now</span><strong>${esc(largest.toFixed(1))}%</strong></li><li><span>Cost to run so far</span><strong>$${esc(d.totalCost.toFixed(2))}</strong></li></ul>
          <p class="sm" style="margin:12px 0 0">The committee's rule: no single bad decision may wipe out the portfolio.</p>
        </div>
      </div>`;
    wireChart('eqA');
  }

  function render() {
    document.querySelectorAll('.nav [data-role]').forEach((b) => b.setAttribute('aria-current', String(b.dataset.role === role)));
    sectionsNav(); statusCard(); tip.hidden = true;
    if (!S) {
      app.innerHTML = '<div class="card"><h2>Waiting for the first run</h2><p class="sm">This page fills in as soon as the trading system saves a check, and refreshes every minute.</p></div>';
      return;
    }
    ({ karthik: viewKarthik, family: viewFamily, anand: viewAnand })[role]();
  }

  document.querySelectorAll('.nav [data-role]').forEach((b) => b.addEventListener('click', () => {
    role = b.dataset.role; history.replaceState(null, '', `#${role}`); render(); scrollTo(0, 0);
    $('side').classList.remove('open'); $('menuBtn').setAttribute('aria-expanded', 'false');
  }));
  $('menuBtn').addEventListener('click', () => { const o = $('side').classList.toggle('open'); $('menuBtn').setAttribute('aria-expanded', String(o)); });
  $('q').addEventListener('input', (e) => { search = e.target.value.trim(); if (role !== 'karthik') { role = 'karthik'; history.replaceState(null, '', '#karthik'); } tab = 'all'; render(); });
  $('q').addEventListener('keydown', (e) => { if (e.key === 'Enter') { const t = $('s-trades'); if (t) t.scrollIntoView({ behavior: 'smooth' }); } });
  addEventListener('keydown', (e) => { if (e.key === '/' && document.activeElement.tagName !== 'INPUT' && document.activeElement.tagName !== 'SELECT') { e.preventDefault(); $('q').focus(); } });
  load();
  setInterval(() => { if (document.activeElement !== $('q')) load(); }, 60000);
})();
