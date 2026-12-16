// Handling of inbound email: who may change the pilot's conditions, and how a change is applied.
import { interpretEmail } from './brain.js';
import { iso, maskEmail, fmtIST, log, clamp, now } from './util.js';
import { warn } from './state.js';

const BOUNDS = {
  max_position_pct: [0.5, 20], min_cash_pct: [0, 90], max_hold_days: [1, 5], max_new_positions_per_day: [0, 20],
  max_open_positions: [1, 30], stop_loss_pct: [0.3, 15], take_profit_pct: [0.3, 30], min_price: [0, 1000], max_price: [1, 100000],
};
const LABEL = {
  max_position_pct: 'Largest share of the portfolio in one stock', min_cash_pct: 'Cash kept back', max_hold_days: 'Sell within (trading days)',
  max_new_positions_per_day: 'New positions per day', max_open_positions: 'Open positions at once', stop_loss_pct: 'Stop-loss',
  take_profit_pct: 'Take-profit', min_price: 'Lowest share price traded', max_price: 'Highest share price traded',
  trading_halted: 'New buying paused', liquidate_all: 'Sell everything', banned_symbols: 'Stocks not to trade', allowed_symbols: 'Only these stocks',
};

export function applyChanges(conditions, changes = {}) {
  const applied = [];
  const notes = [];
  for (const [key, [lo, hi]] of Object.entries(BOUNDS)) {
    if (changes[key] === undefined || changes[key] === null) continue;
    const want = Number(changes[key]);
    if (!Number.isFinite(want)) continue;
    const val = clamp(want, lo, hi);
    if (val !== want) notes.push(`${LABEL[key]}: asked for ${want}, applied ${val} (the system's safety range is ${lo} to ${hi}).`);
    if (conditions[key] !== val) applied.push({ key, label: LABEL[key], from: conditions[key], to: val });
    conditions[key] = val;
  }
  for (const key of ['trading_halted', 'liquidate_all']) {
    if (typeof changes[key] !== 'boolean') continue;
    if (conditions[key] !== changes[key]) applied.push({ key, label: LABEL[key], from: conditions[key], to: changes[key] });
    conditions[key] = changes[key];
  }
  const tickers = (list) => (Array.isArray(list) ? list : []).map((s) => String(s).toUpperCase().trim()).filter((s) => /^[A-Z.]{1,6}$/.test(s));
  const add = tickers(changes.add_banned_symbols);
  const remove = tickers(changes.remove_banned_symbols);
  if (add.length || remove.length) {
    const before = [...(conditions.banned_symbols || [])];
    const set = new Set(before);
    add.forEach((s) => set.add(s));
    remove.forEach((s) => set.delete(s));
    conditions.banned_symbols = [...set];
    applied.push({ key: 'banned_symbols', label: LABEL.banned_symbols, from: before.join(', ') || 'none', to: conditions.banned_symbols.join(', ') || 'none' });
  }
  if (changes.allowed_symbols !== undefined) {
    const before = conditions.allowed_symbols;
    const list = changes.allowed_symbols === null ? null : tickers(changes.allowed_symbols);
    conditions.allowed_symbols = list && list.length ? list : null;
    applied.push({ key: 'allowed_symbols', label: LABEL.allowed_symbols, from: before ? before.join(', ') : 'any', to: conditions.allowed_symbols ? conditions.allowed_symbols.join(', ') : 'any' });
  }
  return { applied, notes };
}

function authVerdict(msg) {
  const { spf, dkim, dmarc } = msg.auth || {};
  if (dmarc === 'fail') return { ok: false, why: 'the message failed sender authentication (DMARC)' };
  if (spf === 'fail' && dkim !== 'pass') return { ok: false, why: 'the message failed sender authentication (SPF)' };
  if (!spf && !dkim && !dmarc) return { ok: true, verified: false };
  return { ok: true, verified: dkim === 'pass' || spf === 'pass' || dmarc === 'pass' };
}

export async function processInbox({ mailer, llm, cfg, state }) {
  if (!mailer.enabled) return;
  const authorised = cfg.people.authorised_sender.toLowerCase();
  let batch;
  try {
    batch = await mailer.fetchNew({ lastUid: state.cursors.mail_last_uid, authorised });
  } catch (e) {
    warn(state, `Could not read the mailbox: ${String(e.message).slice(0, 120)}`);
    state.health.mail = 'error';
    return;
  }
  const firstRun = !state.cursors.mail_last_uid;
  state.cursors.mail_last_uid = batch.lastUid;
  state.health.mail = 'ok';

  for (const msg of batch.messages) {
    if (msg.from === (mailer.address || '').toLowerCase()) continue;
    if (state.emails.some((e) => e.message_id && e.message_id === msg.messageId)) continue;
    const base = { t: iso(), received_at: msg.date ? iso(msg.date) : iso(), message_id: msg.messageId };

    if (msg.from !== authorised) {
      // On the very first run, older unrelated mail in the box is ignored silently.
      if (firstRun) continue;
      state.emails.push({ ...base, from: maskEmail(msg.from), subject: null, verdict: 'ignored', summary: 'Sender is not authorised to change the pilot, so the message was not read or acted on.' });
      continue;
    }
    const auth = authVerdict(msg);
    if (!auth.ok) {
      state.emails.push({ ...base, from: msg.from, subject: msg.subject, verdict: 'rejected', summary: `Claims to be from the investment head but ${auth.why}. Not acted on.` });
      continue;
    }
    if (msg.auto) {
      state.emails.push({ ...base, from: msg.from, subject: msg.subject, verdict: 'ignored', summary: 'Automatic reply; nothing to act on.' });
      continue;
    }

    const read = await interpretEmail(llm, { subject: msg.subject, text: msg.text }, state.conditions);
    const record = { ...base, from: msg.from, subject: msg.subject, verified_sender: auth.verified !== false, judged_by: read.judged_by, summary: read.summary, excerpt: (msg.text || '').slice(0, 700) };
    let replyText = read.reply;

    if (read.type === 'refused') {
      record.verdict = 'refused';
      replyText ||= 'I cannot act on this request. The pilot runs only on the paper account, keeps its keys private and records a written reason for every trade.';
    } else if (read.type === 'condition_change' || Object.keys(read.changes || {}).length || (read.standing_instruction && read.judged_by === 'claude')) {
      const { applied, notes } = applyChanges(state.conditions, read.changes);
      if (read.standing_instruction && read.judged_by === 'claude') {
        state.conditions.standing_instructions.push({ text: String(read.standing_instruction).slice(0, 400), since: iso(), email_subject: msg.subject });
        applied.push({ key: 'standing_instruction', label: 'Standing instruction', from: '', to: read.standing_instruction });
      }
      record.verdict = 'applied';
      record.changes = applied;
      record.notes = notes;
      state.conditions.history.push({ t: iso(), email_subject: msg.subject, summary: read.summary, changes: applied, notes });
      const lines = applied.map((a) => (a.key === 'standing_instruction' ? `- From now on: ${a.to}` : `- ${a.label}: ${a.from} -> ${a.to}`));
      replyText = [
        'Karthik,',
        '',
        replyText || 'Your change to the pilot conditions has been applied.',
        '',
        `In force from ${fmtIST(now())}:`,
        ...(lines.length ? lines : ['- (no setting needed to change; the conditions already matched)']),
        ...(notes.length ? ['', ...notes] : []),
        '',
        'Existing positions that no longer fit are sold or trimmed at the next market check. The dashboard shows the conditions in force.',
        '',
        'Anchorline pilot system (automated)',
      ].join('\n');
    } else if (read.judged_by === 'rules' && /\b(must|should|from now|do not|don't|no more|limit|only|stop|avoid|change|condition|rule|effective|henceforth|going forward|until further)\b/i.test(msg.text || '')) {
      // No language model available and the keyword rulebook could not pin the instruction down:
      // the safe reading is to pause new buying rather than risk breaking a condition.
      state.conditions.trading_halted = true;
      state.conditions.standing_instructions.push({ text: (msg.text || '').slice(0, 400), since: iso(), email_subject: msg.subject, unparsed: true });
      record.verdict = 'paused';
      record.summary = 'Looks like an instruction but could not be read with certainty, so new buying is paused until it is confirmed.';
      state.conditions.history.push({ t: iso(), email_subject: msg.subject, summary: record.summary, changes: [{ key: 'trading_halted', label: LABEL.trading_halted, from: false, to: true }], notes: [] });
      replyText = 'Karthik,\n\nI received your message but could not read the instruction with certainty. To avoid breaking a condition I have paused new buying. Existing positions will still be sold on schedule. Please resend the change as a single line, for example "No single stock above 5%" or "Resume trading".\n\nAnchorline pilot system (automated)';
    } else {
      record.verdict = read.type === 'question' ? 'answered' : 'noted';
      const a = state.account || {};
      replyText = [
        'Karthik,',
        '',
        replyText || 'Message received. No change to the pilot conditions was needed.',
        '',
        `Portfolio value: $${Number(a.equity || 0).toLocaleString('en-US', { maximumFractionDigits: 2 })}. Completed trades so far: ${state.trades.filter((t) => t.status === 'closed').length}. Open positions: ${state.trades.filter((t) => t.status === 'open').length}.`,
        '',
        'Anchorline pilot system (automated)',
      ].join('\n');
    }

    try {
      await mailer.send({ to: msg.from, subject: /^re:/i.test(msg.subject) ? msg.subject : `Re: ${msg.subject}`, text: replyText, inReplyTo: msg.messageId });
      record.replied = true;
    } catch (e) {
      record.replied = false;
      warn(state, `Could not send the acknowledgement email: ${String(e.message).slice(0, 100)}`);
    }
    state.emails.push(record);
    log(`mail: ${record.verdict} — ${msg.subject}`);
  }
}
