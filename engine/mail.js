// Mailbox access: the system sends from and reads one mailbox.
// Defaults suit Gmail with an app password; hosts can be overridden for other providers.
import { log } from './util.js';

export async function createMailer(env = process.env) {
  const user = (env.MAIL_USER || '').trim();
  const pass = (env.MAIL_APP_PASSWORD || '').replace(/\s+/g, '');
  if (!user || !pass) return { enabled: false, address: user || null };

  const { default: nodemailer } = await import('nodemailer');
  const { ImapFlow } = await import('imapflow');
  const { simpleParser } = await import('mailparser');

  const smtp = nodemailer.createTransport({
    host: env.SMTP_HOST || 'smtp.gmail.com', port: Number(env.SMTP_PORT || 465), secure: true,
    auth: { user, pass },
  });

  async function withImap(fn) {
    const client = new ImapFlow({
      host: env.IMAP_HOST || 'imap.gmail.com', port: Number(env.IMAP_PORT || 993), secure: true,
      auth: { user, pass }, logger: false,
    });
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    try { return await fn(client); } finally { lock.release(); await client.logout().catch(() => {}); }
  }

  return {
    enabled: true,
    address: user,

    async verify() {
      await smtp.verify();
      await withImap(async () => true);
      return true;
    },

    async send({ to, subject, text, html, inReplyTo }) {
      const info = await smtp.sendMail({
        from: `"Anchorline Pilot System" <${user}>`, to, subject, text, html,
        ...(inReplyTo ? { inReplyTo, references: inReplyTo } : {}),
      });
      return { messageId: info.messageId };
    },

    // Reads only message headers for everyone; downloads the body only for the authorised sender.
    async fetchNew({ lastUid, authorised, lookbackDays = 4 }) {
      return withImap(async (client) => {
        const uidNext = client.mailbox.uidNext || 1;
        let uids;
        if (lastUid) uids = await client.search({ uid: `${lastUid + 1}:*` }, { uid: true });
        else uids = await client.search({ since: new Date(Date.now() - lookbackDays * 86400e3), from: authorised }, { uid: true });
        uids = (uids || []).filter((u) => !lastUid || u > lastUid).slice(-40);
        const messages = [];
        for (const uid of uids) {
          try {
            const head = await client.fetchOne(String(uid), { envelope: true, headers: ['authentication-results', 'auto-submitted'] }, { uid: true });
            const from = (head.envelope?.from?.[0]?.address || '').toLowerCase();
            const headers = head.headers ? head.headers.toString() : '';
            const auth = {
              spf: (headers.match(/spf=(\w+)/i) || [])[1] || null,
              dkim: (headers.match(/dkim=(\w+)/i) || [])[1] || null,
              dmarc: (headers.match(/dmarc=(\w+)/i) || [])[1] || null,
            };
            const msg = {
              uid, from, subject: head.envelope?.subject || '', date: head.envelope?.date || null,
              messageId: head.envelope?.messageId || null, auth,
              auto: /auto-submitted:\s*(?!no)/i.test(headers), text: null,
            };
            if (from === String(authorised).toLowerCase()) {
              const full = await client.fetchOne(String(uid), { source: true }, { uid: true });
              const parsed = await simpleParser(full.source);
              msg.text = (parsed.text || '').trim();
            }
            messages.push(msg);
          } catch (e) {
            log(`mail: could not read message ${uid}: ${e.message}`);
          }
        }
        const maxUid = Math.max(lastUid || 0, uidNext - 1, ...uids);
        return { messages, lastUid: maxUid };
      });
    },
  };
}
