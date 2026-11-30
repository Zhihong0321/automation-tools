// Mailboxes the hub reads and sends from itself, over IMAP and SMTP: the Smartlead
// sending mailbox and any other saved here. Smartlead sees only replies in its own
// threads; a lead who writes a new email instead reaches the hub through this
// (email-inbox.ts).
//
// Logins: on /workers under "Other API keys" (secrets kind `mailboxes`), one per line:
//   email password [imap=host:port] [smtp=host:port]
// A Google mailbox (Workspace or Gmail) takes an app password, not its sign-in one;
// Google shows it in four groups ("abcd efgh ijkl mnop"), pasted as shown is fine.
// Hosts default from the address's mail provider. MAILBOX_LOGINS serves a hub with
// none saved.
//
// Reading never changes the mailbox: messages are fetched with BODY.PEEK, so nothing
// is marked read, moved or deleted.
import dns from 'node:dns/promises';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import * as secrets from './secrets.ts';

export interface Host { host: string; port: number }
export interface Login { email: string; pass: string; imap: Host | null; smtp: Host | null }

function hostPort(value: string, port: number): Host {
  const m = value.match(/^([^:]+)(?::(\d+))?$/);
  return { host: (m?.[1] ?? value).toLowerCase(), port: m?.[2] ? Number(m[2]) : port };
}

/** The saved logins: one per line, `#` lines and lines without an address skipped. */
export function parseLogins(text: string): Login[] {
  const out: Login[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const words = line.split(/\s+/);
    const email = words.shift()!.toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) continue;
    let imap: Host | null = null, smtp: Host | null = null;
    while (words.length && /^(imap|smtp)=/i.test(words[words.length - 1])) {
      const [key, value] = words.pop()!.split('=');
      if (key.toLowerCase() === 'imap') imap = hostPort(value, 993); else smtp = hostPort(value, 465);
    }
    let pass = words.join(' ');
    if (/^[a-z]{4}( [a-z]{4}){3}$/i.test(pass)) pass = pass.replace(/ /g, '');
    if (pass) out.push({ email, pass, imap, smtp });
  }
  return out;
}

export function logins(): Login[] {
  return parseLogins(secrets.get('mailboxes'));
}

export function configured(): boolean {
  return logins().length > 0;
}

/** The address's IMAP and SMTP servers: what the login names, else its mail provider's. */
export async function servers(l: Login): Promise<{ imap: Host; smtp: Host }> {
  if (l.imap && l.smtp) return { imap: l.imap, smtp: l.smtp };
  const domain = l.email.split('@')[1];
  let mx = '';
  if (/^(gmail|googlemail)\.com$/.test(domain)) mx = 'google.com';
  else mx = (await dns.resolveMx(domain).catch(() => [])).sort((a, b) => a.priority - b.priority).map((r) => r.exchange.toLowerCase()).join(' ');
  const known: Array<[RegExp, Host, Host]> = [
    [/google\.com|googlemail\.com/, { host: 'imap.gmail.com', port: 993 }, { host: 'smtp.gmail.com', port: 465 }],
    [/outlook\.com|office365|microsoft/, { host: 'outlook.office365.com', port: 993 }, { host: 'smtp.office365.com', port: 587 }],
    [/hostinger/, { host: 'imap.hostinger.com', port: 993 }, { host: 'smtp.hostinger.com', port: 465 }],
    [/zoho/, { host: 'imap.zoho.com', port: 993 }, { host: 'smtp.zoho.com', port: 465 }],
  ];
  const hit = known.find(([re]) => re.test(mx));
  return {
    imap: l.imap ?? hit?.[1] ?? { host: 'imap.' + domain, port: 993 },
    smtp: l.smtp ?? hit?.[2] ?? { host: 'smtp.' + domain, port: 465 },
  };
}

export interface Mail {
  uid: number;
  message_id: string | null;
  in_reply_to: string | null;
  references: string[];
  from: string | null;
  from_name: string | null;
  to: string[];
  cc: string[];
  subject: string | null;
  text: string;
  html: string;
  /** When the mailbox received it (IMAP INTERNALDATE), else the Date header. */
  received_at: string;
}

const addresses = (field: any): Array<{ address: string; name: string }> =>
  (Array.isArray(field) ? field : field ? [field] : []).flatMap((f: any) => f.value ?? [])
    .filter((a: any) => a.address).map((a: any) => ({ address: String(a.address).toLowerCase(), name: String(a.name ?? '') }));

async function connect(l: Login): Promise<ImapFlow> {
  const { imap } = await servers(l);
  const client = new ImapFlow({ host: imap.host, port: imap.port, secure: imap.port === 993, auth: { user: l.email, pass: l.pass }, logger: false });
  // A dropped connection rejects the call in flight; without a listener it would also crash the process.
  client.on('error', () => {});
  await client.connect();
  return client;
}

/** Signs in and out, to say whether a saved login works. */
export async function check(l: Login): Promise<void> {
  const client = await connect(l);
  await client.logout();
}

/**
 * INBOX mail newer than the cursor: every uid above last_uid while the mailbox's
 * uidValidity is unchanged, else (first read, or the mailbox was rebuilt) everything
 * received since `since`.
 */
export async function fetchNew(l: Login, cursor: { uid_validity: string | null; last_uid: number }, since: Date): Promise<{ uid_validity: string; last_uid: number; mails: Mail[] }> {
  const client = await connect(l);
  try {
    const lock = await client.getMailboxLock('INBOX');
    try {
      const box = client.mailbox;
      const validity = String(box ? box.uidValidity : '');
      const same = cursor.uid_validity === validity;
      const found = same
        ? await client.search({ uid: `${cursor.last_uid + 1}:*` }, { uid: true })
        : await client.search({ since }, { uid: true });
      // "n:*" always answers the newest message, even one at or below n.
      const uids = (found || []).filter((u) => !same || u > cursor.last_uid).sort((a, b) => a - b);
      const mails: Mail[] = [];
      if (uids.length) {
        for await (const m of client.fetch(uids.join(','), { uid: true, source: true, internalDate: true }, { uid: true })) {
          if (!m.source) continue;
          const p = await simpleParser(m.source);
          const from = addresses(p.from)[0];
          const refs = Array.isArray(p.references) ? p.references : p.references ? [p.references] : [];
          const when = m.internalDate ? new Date(m.internalDate) : p.date ?? new Date();
          mails.push({
            uid: m.uid,
            message_id: p.messageId ?? null,
            in_reply_to: p.inReplyTo ?? null,
            references: refs,
            from: from?.address ?? null,
            from_name: from?.name || null,
            to: addresses(p.to).map((a) => a.address),
            cc: addresses(p.cc).map((a) => a.address),
            subject: p.subject ?? null,
            text: p.text ?? '',
            html: typeof p.html === 'string' ? p.html : '',
            received_at: when.toISOString(),
          });
        }
      }
      const top = uids.length ? uids[uids.length - 1] : 0;
      return { uid_validity: validity, last_uid: Math.max(top, same ? cursor.last_uid : 0), mails };
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
}

export interface Outgoing {
  to: string;
  from_name?: string | null;
  bcc?: string | null;
  subject: string;
  text: string;
  html: string;
  in_reply_to?: string | null;
  references?: string[];
}

/** Sends one email from this mailbox; answers its Message-ID. Google keeps a copy in Sent itself. */
export async function send(l: Login, m: Outgoing): Promise<string> {
  const { smtp } = await servers(l);
  const transport = nodemailer.createTransport({ host: smtp.host, port: smtp.port, secure: smtp.port === 465, auth: { user: l.email, pass: l.pass } });
  try {
    const info = await transport.sendMail({
      from: m.from_name ? { name: m.from_name, address: l.email } : l.email,
      to: m.to,
      bcc: m.bcc || undefined,
      subject: m.subject,
      text: m.text,
      html: m.html,
      inReplyTo: m.in_reply_to || undefined,
      references: m.references?.length ? m.references : undefined,
    });
    return String(info.messageId);
  } finally {
    transport.close();
  }
}

export interface Found { message_id: string | null; text: string; folder: 'Inbox' | 'Spam, moved to Inbox' }

/**
 * Warm-up: the newest mail from `from` with this subject since `since`, looked for in INBOX
 * and then in Spam. Found in Spam, it is moved to INBOX (the mailbox learns the sender is
 * fine). Either way it is marked read, as a person who opened it would. Null when in neither.
 */
export async function findMail(l: Login, q: { from: string; subject: string; since: Date }): Promise<Found | null> {
  const client = await connect(l);
  try {
    const boxes = await client.list();
    const spam = boxes.find((b: any) => b.specialUse === '\\Junk')?.path;
    for (const [path, folder] of [['INBOX', 'Inbox'], [spam, 'Spam, moved to Inbox']] as Array<[string | undefined, Found['folder']]>) {
      if (!path) continue;
      const lock = await client.getMailboxLock(path);
      try {
        const uids = ((await client.search({ from: q.from, since: q.since }, { uid: true })) || []).sort((a, b) => b - a);
        for (const uid of uids) {
          const m = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
          if (!m || !m.source) continue;
          const p = await simpleParser(m.source);
          if ((p.subject ?? '').trim() !== q.subject.trim()) continue;
          await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
          if (path !== 'INBOX') await client.messageMove(String(uid), 'INBOX', { uid: true });
          return { message_id: p.messageId ?? null, text: p.text ?? '', folder };
        }
      } finally {
        lock.release();
      }
    }
    return null;
  } finally {
    await client.logout().catch(() => {});
  }
}


// ---- reading the whole mailbox (the hub's All mail view) ------------------------------

export interface Header {
  mailbox: string;
  folder: 'Inbox' | 'Spam';
  uid: number;
  from: string | null;
  from_name: string | null;
  subject: string | null;
  received_at: string;
  unread: boolean;
}

/** The folders All mail shows: INBOX and, when the mailbox has one, its Spam folder. */
async function readFolders(client: ImapFlow): Promise<Array<[string, Header['folder']]>> {
  const boxes = await client.list().catch(() => []);
  const spam = boxes.find((b: any) => b.specialUse === '\Junk')?.path;
  return spam ? [['INBOX', 'Inbox'], [spam, 'Spam']] : [['INBOX', 'Inbox']];
}

/**
 * The newest `limit` mails of each folder, headers only (sender, subject, date, read or not).
 * Read-only: nothing is marked read, moved or deleted.
 */
export async function listMail(l: Login, limit = 50): Promise<Header[]> {
  const client = await connect(l);
  const out: Header[] = [];
  try {
    for (const [path, folder] of await readFolders(client)) {
      const lock = await client.getMailboxLock(path);
      try {
        const total = client.mailbox ? client.mailbox.exists : 0;
        if (!total) continue;
        const from = Math.max(1, total - limit + 1);
        for await (const m of client.fetch(`${from}:*`, { uid: true, envelope: true, flags: true, internalDate: true })) {
          const sender = m.envelope?.from?.[0];
          const when = m.internalDate ? new Date(m.internalDate) : m.envelope?.date ? new Date(m.envelope.date) : null;
          out.push({
            mailbox: l.email, folder, uid: m.uid,
            from: sender?.address ? String(sender.address).toLowerCase() : null,
            from_name: sender?.name || null,
            subject: m.envelope?.subject ?? null,
            received_at: when && !isNaN(when.getTime()) ? when.toISOString() : new Date(0).toISOString(),
            unread: !(m.flags && m.flags.has('\Seen')),
          });
        }
      } finally {
        lock.release();
      }
    }
  } finally {
    await client.logout().catch(() => {});
  }
  return out;
}

export interface FullMail extends Mail {
  mailbox: string;
  folder: Header['folder'];
  from_full: string | null;
  to_full: string | null;
  cc_full: string | null;
  attachments: Array<{ name: string; size: number; type: string }>;
}

/** One mail in full, by folder and uid. Read with BODY.PEEK, so it stays unread in Gmail. Null when gone. */
export async function readMail(l: Login, folder: Header['folder'], uid: number): Promise<FullMail | null> {
  const client = await connect(l);
  try {
    const path = (await readFolders(client)).find(([, f]) => f === folder)?.[0];
    if (!path) return null;
    const lock = await client.getMailboxLock(path);
    try {
      const m = await client.fetchOne(String(uid), { uid: true, source: true, internalDate: true }, { uid: true });
      if (!m || !m.source) return null;
      const p = await simpleParser(m.source);
      const from = addresses(p.from)[0];
      const refs = Array.isArray(p.references) ? p.references : p.references ? [p.references] : [];
      const when = m.internalDate ? new Date(m.internalDate) : p.date ?? new Date();
      const textOf = (f: any) => (Array.isArray(f) ? f.map((x: any) => x?.text ?? '').join(', ') : f?.text ?? '') || null;
      return {
        mailbox: l.email, folder, uid,
        message_id: p.messageId ?? null, in_reply_to: p.inReplyTo ?? null, references: refs,
        from: from?.address ?? null, from_name: from?.name || null,
        to: addresses(p.to).map((a) => a.address), cc: addresses(p.cc).map((a) => a.address),
        from_full: textOf(p.from), to_full: textOf(p.to), cc_full: textOf(p.cc),
        subject: p.subject ?? null, text: p.text ?? '', html: typeof p.html === 'string' ? p.html : '',
        received_at: when.toISOString(),
        attachments: (p.attachments ?? []).map((a) => ({ name: a.filename || '(no name)', size: a.size ?? 0, type: a.contentType || '' })),
      };
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
}

// ---- bounces (the hub's own sender, email-sender.ts) ------------------------------------

export interface Bounce { message_id: string | null; failed: string[]; at: string }

/** Addresses a delivery-failure mail names as not delivered: its X-Failed-Recipients and Final-Recipient lines. */
export function failedRecipients(raw: string): string[] {
  const out = new Set<string>();
  const add = (s: string) => { const m = s.trim().toLowerCase().match(/[^\s<>;,"']+@[^\s<>;,"']+\.[a-z]{2,}/); if (m) out.add(m[0]); };
  for (const m of raw.matchAll(/^X-Failed-Recipients:\s*(.+)$/gim)) m[1].split(',').forEach(add);
  for (const m of raw.matchAll(/^(?:Final|Original)-Recipient:\s*rfc822;\s*(\S+)/gim)) add(m[1]);
  return [...out];
}

/** Delivery-failure mails (from mailer-daemon or postmaster) in INBOX since `since`, with who they name. Read-only. */
export async function bounces(l: Login, since: Date): Promise<Bounce[]> {
  const client = await connect(l);
  try {
    const lock = await client.getMailboxLock('INBOX');
    try {
      const uids = ((await client.search({ since, or: [{ from: 'mailer-daemon' }, { from: 'postmaster' }] }, { uid: true })) || []);
      const out: Bounce[] = [];
      if (!uids.length) return out;
      for await (const m of client.fetch(uids.join(','), { uid: true, source: true, internalDate: true, envelope: true }, { uid: true })) {
        if (!m.source) continue;
        out.push({
          message_id: m.envelope?.messageId ?? null,
          failed: failedRecipients(m.source.toString('utf8')),
          at: (m.internalDate ? new Date(m.internalDate) : new Date()).toISOString(),
        });
      }
      return out;
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
}
