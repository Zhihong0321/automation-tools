// Every lead's mail, read straight from our own mailboxes (the Zapmail Google Workspace
// boxes saved on /workers). Smartlead is no longer used: nothing here asks it anything.
// Every two minutes each saved mailbox's INBOX is read over IMAP (core mailbox, nothing
// marked read); a mail whose sender is a lead, or shares a lead's company domain, or
// writes from the website domain of a company we sent a contact form to
// (form-autopilot.ts), is kept in email_marketing_inbox. Mail from anyone else is not
// kept. A contact-form answer has no campaign; our form message is kept beside it as
// the first message of that thread.
//
// A kept mail joins the sender's conversation at once, the telemarketer's log notes it,
// and a draft is written. Approve & send answers it from the mailbox it came to, over
// SMTP, in its own thread (email-replies.ts send()).
import * as db from './reportdb.ts';
import { mailbox, secrets } from './core/index.ts';
import * as templates from './email-templates.ts';
import { htmlToText, stripQuoted, textToHtml } from './email-marketing.ts';

export interface InboxRow {
  id: string; mailbox: string; message_id: string; inbound: boolean; email: string; email_name: string | null;
  lead_email: string | null; campaign_id: string; campaign_name: string | null; company_id: string | null; matched_by: string;
  subject: string | null; body_text: string | null; body_html: string | null; in_reply_to: string | null; refs: string[] | null;
  received_at: string; handled_at: string | null; direct: boolean | null; company?: string | null;
}

async function migrate(): Promise<void> {
  await db.migrate();
  await db.sql(`
    create table if not exists email_marketing_inbox (
      id            bigserial primary key,
      mailbox       text not null,
      message_id    text not null,
      inbound       boolean not null default true,
      email         text not null,
      email_name    text,
      lead_email    text,
      campaign_id   bigint not null default 0,
      campaign_name text,
      company_id    bigint,
      matched_by    text not null,
      subject       text,
      body_text     text,
      body_html     text,
      in_reply_to   text,
      refs          text[],
      received_at   timestamptz not null,
      handled_at    timestamptz,
      direct        boolean,
      created_at    timestamptz not null default now(),
      unique (mailbox, message_id)
    );
    -- Smartlead is gone: mail once left to its thread is shown from the mailbox like any other.
    update email_marketing_inbox set direct = true where direct is distinct from true and handled_at is not null;
    comment on table email_marketing_inbox is 'email-inbox.ts: mail a lead sent our mailboxes (inbound), and our SMTP answers (outbound). email is the other side''s address';
    create index if not exists email_marketing_inbox_email_idx on email_marketing_inbox (email);
    create table if not exists email_marketing_inbox_cursor (
      mailbox      text primary key,
      uid_validity text,
      last_uid     bigint not null default 0,
      checked_at   timestamptz,
      kept         integer not null default 0,
      error        text
    );
    delete from email_marketing_inbox where email ~* '(\\.wm@eternalgy\\.me|^warmup\\.[a-z]+@eternalgy\\.me)$';
  `);
}
let migrated: Promise<void> | null = null;
export const ready = () => (migrated ??= migrate().catch((err) => { migrated = null; throw err; }));

/** First read of a mailbox goes this far back. */
const FIRST_READ_DAYS = 14;
/** Only mail this fresh gets a draft and a pause; older mail found on a first read is listed, not acted on. */
const ACT_WITHIN_MS = 3 * 24 * 3600_000;

const FREE_MAIL = /^(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|icloud|me|aol|msn|proton|protonmail|qq|163|126|zoho)\./i;
const WARMUP_SENDER = /(\.wm@eternalgy\.me|^warmup\.[a-z]+@eternalgy\.me)$/i;
const OWN_DOMAIN = /^(eternalgy\.(me|com|asia|digital|org)|atap\.solar)$/i;
const SYSTEM_SENDER =/^(mailer-daemon|postmaster|no-?reply|do-?not-?reply|notifications?|bounce[s]?)[@+]/i;

export const normId = (id: string | null | undefined) => String(id ?? '').trim().replace(/^<|>$/g, '').toLowerCase();

interface Match { lead_email: string; campaign_id: number; campaign_name: string | null; company_id: number | null; matched_by: 'lead' | 'domain' | 'form' }

/** A sender's mail domain belongs to a website: the same host, or one inside the other (mail.acme.my and acme.my). */
export function sameSite(domain: string, host: string): boolean {
  const d = domain.toLowerCase().replace(/^www\./, '');
  const h = host.toLowerCase().replace(/^www\./, '');
  return Boolean(d && h) && (d === h || d.endsWith('.' + h) || h.endsWith('.' + d));
}

/** Companies sent our message through their contact form (form-autopilot.ts), read at most every two minutes. */
let formSent: { at: number; rows: Array<{ company_id: string; website: string; subject: string | null; message: string | null; sent_at: string }> } | null = null;
async function formSends() {
  if (formSent && Date.now() - formSent.at < 120_000) return formSent.rows;
  const rows = (await db.sql<{ company_id: string; website: string; subject: string | null; message: string | null; sent_at: string }>(
    `select company_id::text, website, subject, message, sent_at from contact_form_send where sent_at is not null`).catch(() => ({ rows: [] }))).rows;
  formSent = { at: Date.now(), rows };
  return rows;
}
const hostOf = (website: string) => { try { return new URL(/^https?:\/\//i.test(website) ? website : 'http://' + website).hostname; } catch { return ''; } };

/** The lead a sender belongs to: themself, else (not on a free-mail domain) a lead at their company's domain. */
export async function matchSender(email: string): Promise<Match | null> {
  // Inbox warm-up mail (warmup.ts) is ours, never a lead: the .wm partners and the first build's warmup.* senders.
  if (WARMUP_SENDER.test(email)) return null;
  const own = await db.sql<{ email: string; campaign_id: string; campaign_name: string | null; company_id: string | null }>(
    `select email, campaign_id::text, campaign_name, company_id::text from email_marketing_lead where lower(email) = $1 order by pushed_at desc limit 1`, [email]);
  const row = own.rows[0];
  if (row) return { lead_email: row.email.toLowerCase(), campaign_id: Number(row.campaign_id), campaign_name: row.campaign_name, company_id: row.company_id ? Number(row.company_id) : null, matched_by: 'lead' };
  const domain = email.split('@')[1] ?? '';
  // Our own domains are no lead's company, even when a test lead uses one.
  if (!domain || FREE_MAIL.test(domain) || OWN_DOMAIN.test(domain)) return null;
  const peer = await db.sql<{ email: string; campaign_id: string; campaign_name: string | null; company_id: string | null }>(
    `select email, campaign_id::text, campaign_name, company_id::text from email_marketing_lead where split_part(lower(email), '@', 2) = $1 order by pushed_at desc limit 1`, [domain]);
  const p = peer.rows[0];
  if (p) return { lead_email: p.email.toLowerCase(), campaign_id: Number(p.campaign_id), campaign_name: p.campaign_name, company_id: p.company_id ? Number(p.company_id) : null, matched_by: 'domain' };
  // A company we wrote to through its contact form: no campaign, the sender's domain is its website's.
  const form = (await formSends()).find((f) => sameSite(domain, hostOf(f.website)));
  return form ? { lead_email: email, campaign_id: 0, campaign_name: 'Contact form', company_id: Number(form.company_id), matched_by: 'form' } : null;
}

/**
 * Our contact-form message, as the first message of the sender's thread, so the conversation
 * and the reply draft show what they are answering. Kept once per sender, dated when it was sent.
 */
async function keepFormMessage(mailboxEmail: string, from: string, companyId: number | null): Promise<void> {
  const sent = (await formSends()).find((f) => Number(f.company_id) === companyId);
  if (!sent?.message) return;
  await db.sql(
    `insert into email_marketing_inbox (mailbox, message_id, inbound, email, lead_email, campaign_id, campaign_name, company_id, matched_by, subject, body_text, received_at, handled_at, direct)
     values ($1, $2, false, $3, $3, 0, 'Contact form', $4, 'form-sent', $5, $6, $7::timestamptz, now(), true) on conflict (mailbox, message_id) do nothing`,
    [mailboxEmail, `contact-form-${companyId}-${from}`, from, companyId, sent.subject, sent.message, sent.sent_at]);
}

export interface MailboxState { email: string; ok: boolean | null; error: string | null; checked_at: string | null; kept: number }
export const state = { running: false, last_poll: null as string | null, mailboxes: [] as MailboxState[] };

/** Reads every saved mailbox once and keeps the leads' mail; then settles what is old enough. */
export async function poll(): Promise<typeof state> {
  if (state.running || !db.configured()) return state;
  state.running = true;
  try {
    await Promise.all([ready(), secrets.load()]);
    const list = mailbox.logins();
    const ours = new Set(list.map((l) => l.email));
    const ourDomains = new Set(list.map((l) => l.email.split('@')[1]));
    const next: MailboxState[] = [];
    for (const login of list) {
      const cur = (await db.sql<{ uid_validity: string | null; last_uid: string; kept: number }>(
        `select uid_validity, last_uid::text, kept from email_marketing_inbox_cursor where mailbox = $1`, [login.email])).rows[0];
      try {
        const got = await mailbox.fetchNew(login, { uid_validity: cur?.uid_validity ?? null, last_uid: Number(cur?.last_uid ?? 0) }, new Date(Date.now() - FIRST_READ_DAYS * 86400_000));
        let kept = 0;
        for (const m of got.mails) {
          const from = m.from ?? '';
          if (!from || ours.has(from) || ourDomains.has(from.split('@')[1]) || SYSTEM_SENDER.test(from) || !m.message_id) continue;
          const match = await matchSender(from);
          if (!match) continue;
          const saved = await db.sql(
            `insert into email_marketing_inbox (mailbox, message_id, inbound, email, email_name, lead_email, campaign_id, campaign_name, company_id, matched_by, subject, body_text, body_html, in_reply_to, refs, received_at)
             values ($1, $2, true, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::timestamptz) on conflict (mailbox, message_id) do nothing`,
            [login.email, m.message_id, from, m.from_name, match.lead_email, match.campaign_id, match.campaign_name, match.company_id, match.matched_by,
              m.subject, m.text || htmlToText(m.html), m.html || null, m.in_reply_to, m.references, m.received_at]);
          kept += saved.rowCount ?? 0;
          if (saved.rowCount && match.matched_by === 'form') await keepFormMessage(login.email, from, match.company_id);
        }
        await db.sql(
          `insert into email_marketing_inbox_cursor (mailbox, uid_validity, last_uid, checked_at, kept, error) values ($1, $2, $3, now(), $4, null)
           on conflict (mailbox) do update set uid_validity = excluded.uid_validity, last_uid = excluded.last_uid, checked_at = now(), kept = email_marketing_inbox_cursor.kept + excluded.kept, error = null`,
          [login.email, got.uid_validity, got.last_uid, kept]);
        next.push({ email: login.email, ok: true, error: null, checked_at: new Date().toISOString(), kept: (cur?.kept ?? 0) + kept });
      } catch (err) {
        const error = (err as { responseText?: string }).responseText || (err as Error).message;
        await db.sql(
          `insert into email_marketing_inbox_cursor (mailbox, checked_at, error) values ($1, now(), $2)
           on conflict (mailbox) do update set checked_at = now(), error = excluded.error`, [login.email, error]).catch(() => {});
        next.push({ email: login.email, ok: false, error, checked_at: new Date().toISOString(), kept: cur?.kept ?? 0 });
      }
    }
    state.mailboxes = next;
    state.last_poll = new Date().toISOString();
    await settle();
  } finally {
    state.running = false;
  }
  return state;
}

/** New inbound mail: marked handled, and a fresh one is acted on. */
async function settle(): Promise<void> {
  const due = await db.sql<InboxRow>(`select * from email_marketing_inbox where inbound and handled_at is null order by received_at`);
  for (const row of due.rows) {
    await db.sql(`update email_marketing_inbox set handled_at = now(), direct = true where id = $1`, [row.id]);
    if (Date.now() - new Date(row.received_at).getTime() > ACT_WITHIN_MS) continue;
    await act(row).catch((err: Error) => console.warn(`[email-inbox] ${row.email}: ${err.message}`));
  }
}

/** A lead wrote to us: tell the telemarketer, draft the answer. */
async function act(row: InboxRow): Promise<void> {
  const campaignId = Number(row.campaign_id);
  if (row.company_id) {
    const who = row.matched_by === 'domain' ? `${row.email} (same company as ${row.lead_email})` : row.email;
    const where = row.matched_by === 'form' ? 'answering our contact-form message' : 'about our email';
    await db.sql(
      `insert into lead_activity_log (company_id, action, previous_status, new_status, notes, is_mock, created_at)
       select c.id, 'email_event', coalesce(c.lead_status, 'unassigned'), 'email_replied', $2, false, now() from company_data c where c.id = $1`,
      [row.company_id, `Email from ${who} to ${row.mailbox}, ${where}: ${stripQuoted(row.body_text ?? '').slice(0, 600) || row.subject || '(no text)'}`]).catch(() => {});
  }
  const replies = await import('./email-replies.ts');
  replies.draftSoon(row.email, campaignId || null);
}

/** Every kept mail to show: theirs and our answers. */
export async function rows(email?: string): Promise<InboxRow[]> {
  if (!db.configured()) return [];
  await ready();
  const out = await db.sql<InboxRow>(
    `select id::text, mailbox, message_id, inbound, email, email_name, lead_email, campaign_id::text, campaign_name, company_id::text, matched_by,
            subject, body_text, body_html, in_reply_to, refs, received_at, handled_at, direct,
            (select c.name from company_data c where c.id = i.company_id) as company
       from email_marketing_inbox i
      where ($1::text is null or email = $1)
      order by received_at`, [email ?? null]);
  return out.rows;
}

/** The latest mail this address sent any of our mailboxes. */
export const latestFrom = async (email: string): Promise<InboxRow | null> => {
  await ready();
  return (await db.sql<InboxRow>(`select * from email_marketing_inbox where inbound and lower(email) = lower($1) order by received_at desc limit 1`, [email])).rows[0] ?? null;
};

export const byMessageId = async (messageId: string): Promise<InboxRow | null> => {
  await ready();
  return (await db.sql<InboxRow>(`select * from email_marketing_inbox where message_id = $1 order by inbound desc limit 1`, [messageId])).rows[0] ?? null;
};

/** One kept row as a thread message (email-replies.ts Message), with the mailbox it came to. */
export function asMessage(r: InboxRow) {
  const text = r.body_text ?? htmlToText(r.body_html ?? '');
  return {
    inbound: r.inbound, stats_id: null, message_id: r.message_id, time: new Date(r.received_at).toISOString(),
    from: r.inbound ? r.email : r.mailbox, to: r.inbound ? r.mailbox : r.email, subject: r.subject,
    body_html: r.body_html ?? textToHtml(text), body: r.inbound ? stripQuoted(text) : text, seq: null, mailbox: r.mailbox,
  };
}

/**
 * Answers a mail from the mailbox it came to, in its own thread, under the sender
 * profile's name. The sign-off is already in the text (email-replies.ts). The answer is
 * kept as an outbound row so the thread shows it.
 */
export async function answer(to: InboxRow, text: string): Promise<string> {
  const login = mailbox.logins().find((l) => l.email === to.mailbox);
  if (!login) throw Object.assign(new Error(`no login saved for ${to.mailbox} on /workers, so the answer cannot be sent from it`), { status: 503 });
  const sender = await templates.getSender().catch(() => templates.DEFAULT_SENDER);
  const subject = /^re:/i.test(to.subject ?? '') ? String(to.subject) : 'Re: ' + (to.subject || 'your email');
  const when = new Date(to.received_at).toUTCString();
  const theirs = to.body_text ?? htmlToText(to.body_html ?? '');
  const html = textToHtml(text) +
    `<br><div>On ${when}, ${to.email_name ? to.email_name + ' &lt;' + to.email + '&gt;' : to.email} wrote:</div>` +
    `<blockquote style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">${to.body_html || textToHtml(theirs)}</blockquote>`;
  const plain = text + `\n\nOn ${when}, ${to.email} wrote:\n` + theirs.split('\n').map((l) => '> ' + l).join('\n');
  const refs = [...(to.refs ?? []), to.message_id].filter(Boolean);
  const messageId = await mailbox.send(login, {
    to: to.email, from_name: sender.sender_name || null, bcc: null,
    subject, text: plain, html, in_reply_to: to.message_id, references: refs,
  });
  await db.sql(
    `insert into email_marketing_inbox (mailbox, message_id, inbound, email, lead_email, campaign_id, campaign_name, company_id, matched_by, subject, body_text, in_reply_to, refs, received_at, handled_at, direct)
     values ($1, $2, false, $3, $4, $5, $6, $7, 'sent', $8, $9, $10, $11, now(), now(), true) on conflict (mailbox, message_id) do nothing`,
    [login.email, messageId, to.email, to.lead_email, to.campaign_id, to.campaign_name, to.company_id, subject, text, to.message_id, refs]);
  return messageId;
}

/** What /api/email-marketing/inbox shows: each saved mailbox, its last read and what it kept. */
export async function status() {
  const list = mailbox.logins();
  if (!db.configured()) return { configured: list.length > 0, mailboxes: [] };
  await ready();
  const cur = await db.sql<{ mailbox: string; checked_at: string | null; kept: number; error: string | null; last_uid: string }>(
    `select mailbox, checked_at, kept, error, last_uid::text from email_marketing_inbox_cursor`);
  const counts = await db.sql<{ mailbox: string; direct: string; settling: string }>(
    `select mailbox, count(*)::text as direct,
            count(*) filter (where handled_at is null)::text as settling
       from email_marketing_inbox where inbound group by mailbox`);
  return {
    configured: list.length > 0, running: state.running, last_poll: state.last_poll, every_minutes: 2,
    mailboxes: list.map((l) => {
      const c = cur.rows.find((r) => r.mailbox === l.email);
      const n = counts.rows.find((r) => r.mailbox === l.email);
      return {
        email: l.email, ok: c ? !c.error : null, error: c?.error ?? null, checked_at: c?.checked_at ?? null, last_uid: Number(c?.last_uid ?? 0),
        kept: c?.kept ?? 0, direct: Number(n?.direct ?? 0), settling: Number(n?.settling ?? 0),
      };
    }),
  };
}

export function start(): void {
  const tick = () => void (async () => {
    await secrets.load();
    if (mailbox.configured()) await poll();
  })().catch((err: Error) => console.warn('[email-inbox] ' + err.message));
  setTimeout(tick, 30_000);
  setInterval(tick, 2 * 60_000);
}
