// All mail: every mail in our own mailboxes (the Zapmail Google Workspace boxes saved
// on /workers), read live over IMAP, so the operator can read everything that came in,
// not only the leads' replies the Inbox keeps. Read-only: nothing is marked read,
// moved or deleted.
//
//   GET /api/email-marketing/mail            newest mails of every mailbox, Inbox and Spam, headers only
//   GET /api/email-marketing/mail/message    one mail in full (?mailbox=&folder=&uid=)
//
// A mailbox that cannot be read is listed with its error; the rest still show.
import type http from 'node:http';
import * as db from './reportdb.ts';
import { mailbox, secrets } from './core/index.ts';

type Ctx = { json: (res: http.ServerResponse, status: number, body: unknown) => void };

/** Mail the warm-up sends between our mailboxes and its partners (warmup.ts). */
export const isWarmup = (from: string | null, ours: Set<string>) =>
  Boolean(from) && (/(\.wm@eternalgy\.me|^warmup\.[a-z]+@eternalgy\.me)$/i.test(from!) || ours.has(from!));

/** Per mailbox: headers read from each folder (headers only, so this stays light). */
const PER_FOLDER = 400;
/** Warm-up mail is most of every mailbox; only this many of the newest per mailbox are kept, so real mail is not pushed out. */
const WARMUP_KEEP = 30;

async function leadSenders(): Promise<Map<string, { campaign_id: string }>> {
  if (!db.configured()) return new Map();
  const out = await db.sql<{ email: string; campaign_id: string }>(
    `select distinct on (lower(email)) lower(email) as email, campaign_id::text from email_marketing_inbox where inbound order by lower(email), received_at desc`)
    .catch(() => ({ rows: [] as Array<{ email: string; campaign_id: string }> }));
  return new Map(out.rows.map((r) => [r.email, { campaign_id: r.campaign_id }]));
}

export async function list() {
  await secrets.load();
  const logins = mailbox.logins();
  const ours = new Set(logins.map((l) => l.email));
  const [results, leads] = await Promise.all([
    Promise.all(logins.map(async (l) => {
      try {
        return { email: l.email, ok: true, error: null as string | null, rows: await mailbox.listMail(l, PER_FOLDER) };
      } catch (err) {
        return { email: l.email, ok: false, error: (err as { responseText?: string }).responseText || (err as Error).message || String(err), rows: [] as mailbox.Header[] };
      }
    })),
    leadSenders(),
  ]);
  const rows = results.flatMap((r) => {
    const marked = r.rows.map((h) => {
      const lead = h.from ? leads.get(h.from) : undefined;
      return { ...h, warmup: isWarmup(h.from, ours), lead: Boolean(lead), campaign_id: lead ? Number(lead.campaign_id) : null };
    }).sort((a, b) => b.received_at.localeCompare(a.received_at));
    let warm = 0;
    return marked.filter((m) => !m.warmup || ++warm <= WARMUP_KEEP);
  }).sort((a, b) => b.received_at.localeCompare(a.received_at));
  return {
    read_at: new Date().toISOString(),
    mailboxes: results.map((r) => ({ email: r.email, ok: r.ok, error: r.error, count: r.rows.length })),
    rows,
  };
}

export async function handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: Ctx): Promise<boolean> {
  const p = url.pathname;
  if (p !== '/api/email-marketing/mail' && p !== '/api/email-marketing/mail/message') return false;
  const send = (status: number, body: unknown) => { ctx.json(res, status, body); return true; };
  if ((req.method ?? 'GET') !== 'GET') return send(405, { error: 'GET only' });
  try {
    if (p === '/api/email-marketing/mail') {
      // A minute's cache keeps tab switches quick; ?fresh=1 reads the mailboxes now.
      if (url.searchParams.get('fresh') === '1') db.invalidateSwr('emailMail:list');
      return send(200, await db.swr('emailMail:list', 60_000, list));
    }
    await secrets.load();
    const box = String(url.searchParams.get('mailbox') ?? '').trim().toLowerCase();
    const folder = url.searchParams.get('folder') === 'Spam' ? 'Spam' : 'Inbox';
    const uid = Number(url.searchParams.get('uid'));
    const login = mailbox.logins().find((l) => l.email === box);
    if (!login) return send(404, { error: `${box || 'that mailbox'} is not saved on /workers` });
    if (!Number.isInteger(uid) || uid <= 0) return send(400, { error: 'uid is required' });
    const mail = await mailbox.readMail(login, folder, uid);
    if (!mail) return send(404, { error: 'that mail is no longer in the mailbox' });
    const ours = new Set(mailbox.logins().map((l) => l.email));
    const lead = mail.from ? (await leadSenders()).get(mail.from) : undefined;
    return send(200, { mail: { ...mail, warmup: isWarmup(mail.from, ours), lead: Boolean(lead), campaign_id: lead ? Number(lead.campaign_id) : null } });
  } catch (err) {
    return send(502, { error: (err as { responseText?: string }).responseText || (err as Error).message || String(err) });
  }
}
