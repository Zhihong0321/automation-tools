// The reply side of /email-marketing: every lead reply gets a drafted answer from the
// contact model, the operator reads it, edits it if needed, and Approve & send answers
// it over SMTP from the mailbox it came to, in the same thread.
//
// Smartlead is no longer used. Threads are the mail our own mailboxes (Zapmail Google
// Workspace, saved on /workers) received and sent (email-inbox.ts). A reply known only
// from an old Smartlead webhook still shows, from the webhook's saved text.
import fs from 'node:fs';
import type http from 'node:http';
import * as db from './reportdb.ts';
import { llm } from './core/index.ts';
import * as inbox from './email-inbox.ts';
import * as templates from './email-templates.ts';
import { cachedCampaignRows, cachedMailboxes, campaignRow, leads, stripQuoted, textToHtml, webhookEvent } from './email-marketing.ts';

type Ctx = {
  json: (res: http.ServerResponse, status: number, body: unknown) => void;
  readJson: (req: http.IncomingMessage) => Promise<Record<string, unknown>>;
};

/** How to write for Eternalgy (email-skill.md): who is writing, the company's facts, the profile PDF and the voice. */
export const SKILL = fs.readFileSync(new URL('./email-skill.md', import.meta.url), 'utf8').trim();

/** mailbox: the one of our mailboxes the mail came to. */
export interface Message { inbound: boolean; stats_id: string | null; message_id: string | null; time: string | null; subject: string | null; body: string; body_html: string; mailbox?: string | null }

export interface Draft {
  id: string; campaign_id: string; email: string; company_id: string | null;
  reply_message_id: string; reply_stats_id: string | null; reply_time: string | null; reply_html: string | null; reply_text: string | null;
  draft: string | null; status: 'drafting' | 'ready' | 'failed' | 'sent' | 'dismissed'; error: string | null; model: string | null;
  instruction: string | null; created_at: string; updated_at: string; sent_at: string | null; sent_body: string | null;
}

async function migrate(): Promise<void> {
  await Promise.all([db.migrate(), inbox.ready()]);
  await db.sql(`
    create table if not exists email_marketing_draft (
      id               bigserial primary key,
      campaign_id      bigint not null,
      email            text not null,
      company_id       bigint,
      reply_message_id text not null,
      reply_stats_id   text,
      reply_time       text,
      reply_html       text,
      reply_text       text,
      draft            text,
      status           text not null default 'drafting',
      error            text,
      model            text,
      instruction      text,
      created_at       timestamptz not null default now(),
      updated_at       timestamptz not null default now(),
      sent_at          timestamptz,
      sent_body        text,
      unique (campaign_id, email, reply_message_id)
    );
    comment on table email_marketing_draft is 'email-replies.ts: the drafted answer to one lead reply, and whether it was sent';
    create index if not exists email_marketing_draft_email_idx on email_marketing_draft (email);
  `);
}
let migrated: Promise<void> | null = null;
const ready = () => (migrated ??= migrate().catch((err) => { migrated = null; throw err; }));

/** The message a draft answers: the lead's latest. */
export function latestInbound(messages: Message[]): Message | null {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].inbound) return messages[i];
  return null;
}

/** A message without an id is kept apart from the next by its time. */
export const messageKey = (m: Message) => String(m.message_id || m.stats_id || m.time || 'reply');

/** Every draft for one customer message, newest first: the first answer, then follow-ups keyed "<id>#1", "<id>#2". */
async function draftsFor(campaignId: number | string, email: string, base: string): Promise<Draft[]> {
  const like = base.replace(/[\\%_]/g, '\\$&') + '#%';
  return (await db.sql<Draft>(
    `select * from email_marketing_draft where campaign_id = $1 and email = $2 and (reply_message_id = $3 or reply_message_id like $4) order by created_at desc, id desc`,
    [campaignId, email, base, like])).rows;
}

export function buildPrompt(input: { company: string | null; category: string | null; campaign: string | null; messages: Message[]; instruction?: string | null; followUp?: boolean }): string {
  const thread = input.messages.map((m) =>
    `--- ${m.inbound ? 'THEM (the lead)' : 'US (Eternalgy)'}${m.time ? ' · ' + m.time : ''}${m.subject ? ' · subject: ' + m.subject : ''}\n${m.body.trim() || '(empty)'}`).join('\n\n');
  return [
    SKILL,
    '',
    '---',
    '',
    `The lead: ${input.company || 'unknown company'}${input.category ? ` (${input.category})` : ''}. Campaign: ${input.campaign || 'cold email'}.`,
    '',
    'The email thread, oldest first:',
    thread,
    '',
    input.followUp
      ? 'We have already answered their latest message (our answer is in the thread above). Write one more short email to them in the same thread, following the sender\'s extra instruction. Do not repeat what we already said.'
      : 'Write our reply to their latest message.',
    '- First detect the language of THEIR LATEST message (English, Malay, Chinese or any other) and write the whole reply in that language, even if earlier messages were in another. If it mixes languages, use the one most of it is in.',
    '- Short, simple, clear. Answer what they asked in the first sentence. Under 80 words (the link line does not count), 2 or 3 short paragraphs. No filler, no flowery thanks.',
    '- If they are interested or asking questions, end with one clear next step: send the TNB bill, a free site survey or a short call, and offer WhatsApp.',
    '- Never invent prices, savings figures, specifications, timelines or promises. State only facts from the skill above. If they ask for something you cannot know, say we will work it out from their roof and electricity bill.',
    '- If they are not interested or ask to stop, write one or two lines that close the conversation and say they will not be emailed again.',
    '- If it is an auto-reply or out-of-office, write a one-line note saying you will follow up later.',
    '- The only link you may write is the company profile PDF, by the rules in the skill above. No other links, booking pages or attachments.',
    '- Plain text only. No subject line, no "Dear [Name]" placeholders, no signature (it is added automatically), no markdown.',
    input.instruction ? `\nExtra instruction from the sender: ${input.instruction}` : '',
    '',
    'Output only the email body.',
  ].join('\n');
}

/** What the model returns, without fences, a subject line or a signature it added anyway. */
export function cleanDraft(answer: string): string {
  return answer
    .replace(/^```[a-z]*\s*|\s*```$/gi, '')
    .replace(/^subject:.*\n+/i, '')
    .replace(/\n+(best regards|regards|thank you|thanks|sincerely|warm regards|cheers),?\s*\n[\s\S]{0,200}$/i, (m) => (/gan zhi hong|eternalgy/i.test(m) ? '' : m))
    .trim();
}

async function companyFor(email: string, campaignId: number): Promise<{ id: string | null; name: string | null; category: string | null }> {
  const out = await db.sql<{ id: string | null; name: string | null; category: string | null }>(
    `select c.id::text, c.name, c.category
       from (select company_id, campaign_id, 0 as rank from email_marketing_lead where email = $1
             union all select company_id, campaign_id, 1 from email_marketing_inbox where email = $1 and company_id is not null) l
       left join company_data c on c.id = l.company_id
      order by (l.campaign_id = $2) desc, l.rank limit 1`, [email, campaignId]);
  return out.rows[0] ?? { id: null, name: null, category: null };
}

/**
 * The thread for this lead: every mail our mailboxes kept from or to them, oldest first,
 * for this campaign when it has some. A reply known only from an old webhook shows from
 * its saved text.
 */
async function loadThread(email: string, campaignId: number | null) {
  const [mail, known, hooks] = await Promise.all([
    inbox.rows(email).catch(() => [] as inbox.InboxRow[]),
    db.sql<{ campaign_id: string; campaign_name: string | null; company: string | null }>(
      `select l.campaign_id::text, l.campaign_name, c.name as company from email_marketing_lead l left join company_data c on c.id = l.company_id
        where lower(l.email) = $1 order by (l.campaign_id = $2) desc, l.pushed_at desc limit 1`, [email, campaignId ?? 0]).then((r) => r.rows[0] ?? null).catch(() => null),
    db.sql<{ id: string; campaign_id: string | null; payload: unknown; received_at: string }>(
      `select id::text, campaign_id::text, payload, received_at from email_marketing_event where event_type = 'EMAIL_REPLY' and lower(email) = $1 order by received_at`, [email])
      .then((r) => r.rows).catch(() => []),
  ]);
  const mine = mail.filter((r) => !campaignId || Number(r.campaign_id) === campaignId);
  const use = mine.length ? mine : mail;
  const first = use[0];
  if (!first && !known && !hooks.length) return { lead: null, thread: null };
  const messages: Message[] = use.map(inbox.asMessage);
  if (!messages.some((m) => m.inbound)) {
    for (const h of hooks) {
      const e = webhookEvent(h.payload);
      messages.push({ inbound: true, stats_id: null, message_id: 'webhook-' + h.id, time: e.at || new Date(h.received_at).toISOString(), subject: e.subject, body: e.text, body_html: textToHtml(e.text) });
    }
  }
  const cid = first ? Number(first.campaign_id) : campaignId ?? Number(known?.campaign_id ?? hooks[0]?.campaign_id ?? 0);
  return {
    lead: { id: null, email, first_name: first?.email_name ?? null, last_name: null, company_name: first?.company ?? known?.company ?? null, custom_fields: null, unsubscribed: false },
    thread: { campaign_id: cid, campaign_name: first?.campaign_name ?? known?.campaign_name ?? null, category_id: null, last_sent_at: null, last_reply_at: null, messages, error: null },
  };
}

const pending = new Map<string, Promise<Draft>>();

/**
 * Drafts the answer to the lead's latest message. One run per reply at a time: the
 * webhook and an opening page asking together share it. A failed model call is kept
 * as a failed draft with its reason; Rewrite tries again.
 */
export function generate(email: string, campaignId: number | null, instruction: string | null = null, followUp = false): Promise<Draft> {
  const key = email + '|' + (campaignId ?? '');
  const running = pending.get(key);
  if (running && !instruction && !followUp) return running;
  const job = (async () => {
    await ready();
    const { lead, thread } = await loadThread(email, campaignId);
    if (!lead || !thread) throw Object.assign(new Error(`no mail from ${email} in any of our mailboxes`), { status: 404 });
    const messages = thread.messages as Message[];
    const target = latestInbound(messages);
    if (!target) throw Object.assign(new Error(`${email} has not replied in "${thread.campaign_name}"`), { status: 404 });
    const company = await companyFor(email, thread.campaign_id);
    const base = messageKey(target);
    const have = await draftsFor(thread.campaign_id, email, base);
    // The latest draft for this customer message is the live one; once it is sent, "write another" opens the next "#n".
    const live = have[0]?.reply_message_id ?? base;
    const ident = [thread.campaign_id, email, have[0]?.status === 'sent' && followUp ? `${base}#${have.length}` : live];
    if (have[0]?.status === 'sent' && !followUp) return have[0];
    await db.sql(
      `insert into email_marketing_draft (campaign_id, email, company_id, reply_message_id, reply_stats_id, reply_time, reply_html, reply_text, status, instruction)
       values ($1, $2, $4, $3, $5, $6, $7, $8, 'drafting', $9)
       on conflict (campaign_id, email, reply_message_id) do update set status = 'drafting', error = null, instruction = excluded.instruction, updated_at = now()`,
      [...ident, company.id, target.stats_id, target.time, target.body_html, target.body, instruction]);
    let draft: string | null = null, error: string | null = null, model: string | null = null;
    try {
      // No cutoff of our own: the draft is worth waiting for, and the page shows it is writing.
      const out = await llm.ask(buildPrompt({ company: company.name ?? lead.company_name, category: company.category, campaign: thread.campaign_name, messages, instruction, followUp: ident[2] !== base }), { timeoutMs: 30 * 60_000, step: 'email reply' });
      draft = await signed(cleanDraft(out.answer));
      model = out.model;
    } catch (err) {
      error = (err as Error).message;
    }
    const saved = await db.sql<Draft>(
      // "No reply needed" tapped while the model was still writing stays: the finished draft is saved, the status is not put back to ready.
      `update email_marketing_draft set draft = coalesce($4, draft), status = case when status = 'dismissed' then 'dismissed' else $5 end, error = $6, model = coalesce($7, model), updated_at = now()
        where campaign_id = $1 and email = $2 and reply_message_id = $3 returning *`,
      [...ident, draft, draft ? 'ready' : 'failed', error, model]);
    db.invalidateSwr('emailReplies:conversations');
    return saved.rows[0];
  })().finally(() => pending.delete(key));
  pending.set(key, job);
  return job;
}

/** Draft in the background, never holding up the caller. */
export function draftSoon(email: string, campaignId: number | null): void {
  if (!llm.config()) return;
  void generate(email, campaignId).catch((err: Error) => console.warn(`[email-replies] no draft for ${email}: ${err.message}`));
}

/** The sender profile's sign-off on a reply; if the profile cannot be read the default one still goes on. */
async function signed(text: string): Promise<string> {
  const sender = await templates.getSender().catch(() => templates.DEFAULT_SENDER);
  return templates.withSignOff(text, sender);
}

export async function send(draftId: number, body: string): Promise<Draft> {
  await ready();
  const out = await db.sql<Draft>(`select * from email_marketing_draft where id = $1`, [draftId]);
  const d = out.rows[0];
  if (!d) throw Object.assign(new Error('no such draft'), { status: 404 });
  if (d.status === 'sent') throw Object.assign(new Error(`already sent ${d.sent_at}`), { status: 409 });
  // The answer goes out over SMTP from the mailbox their mail came to. A follow-up's key is
  // "<message id>#n"; the customer's real message id is the part before it.
  const messageId = d.reply_message_id.replace(/#\d+$/, '');
  const byId = await inbox.byMessageId(messageId);
  const direct = byId?.inbound ? byId : await inbox.latestFrom(d.email);
  if (!direct) throw Object.assign(new Error(`no mail from ${d.email} is in any of our mailboxes, so there is no thread to answer from`), { status: 422 });
  const typed = body.trim();
  if (!typed) throw Object.assign(new Error('the reply is empty'), { status: 400 });
  const text = await signed(typed);
  // Claim it first, so a double tap on a phone sends once.
  const claim = await db.sql(`update email_marketing_draft set status = 'sent', sent_at = now(), sent_body = $2, updated_at = now() where id = $1 and status <> 'sent' returning id`, [draftId, text]);
  if (!claim.rowCount) throw Object.assign(new Error('already sent'), { status: 409 });
  try {
    await inbox.answer(direct, text);
  } catch (err) {
    await db.sql(`update email_marketing_draft set status = 'ready', sent_at = null, error = $2, updated_at = now() where id = $1`, [draftId, (err as Error).message]);
    throw err;
  }
  if (d.company_id) {
    await db.sql(
      `insert into lead_activity_log (company_id, action, previous_status, new_status, notes, is_mock, created_at)
       select c.id, 'email_event', coalesce(c.lead_status, 'unassigned'), 'email_answered', $2, false, now() from company_data c where c.id = $1`,
      [d.company_id, `Email reply sent to ${d.email}: ${text.slice(0, 600)}`]).catch(() => {});
  }
  db.invalidateSwr('emailReplies:conversations');
  return (await db.sql<Draft>(`select * from email_marketing_draft where id = $1`, [draftId])).rows[0];
}

export interface Conversation {
  email: string; campaign_id: number; campaign_name: string | null; company: string | null; category: string | null;
  replied_at: string | null; preview: string; draft_status: Draft['status'] | null; answered_at: string | null; needs_reply: boolean;
}

/**
 * Every thread where the lead replied: the old webhook's record, then mail they sent our
 * mailboxes.
 */
export async function conversations(): Promise<Conversation[]> {
  await ready();
  return db.swr('emailReplies:conversations', 20_000, async () => {
    const [local, lastReply, drafts, inboxRows] = await Promise.all([
      db.sql<{ email: string; campaign_id: string; campaign_name: string | null; replied_at: string; company: string | null; category: string | null }>(`
        select l.email, l.campaign_id::text, l.campaign_name, l.replied_at, c.name as company, c.category
          from email_marketing_lead l left join company_data c on c.id = l.company_id
         where l.replied_at is not null`),
      db.sql<{ email: string; campaign_id: string; payload: unknown }>(`
        select distinct on (campaign_id, email) email, campaign_id::text, payload
          from email_marketing_event where event_type = 'EMAIL_REPLY' and email is not null
         order by campaign_id, email, received_at desc`),
      // sent_at is the latest send for the pair, so an unsent follow-up draft does not put an answered chat back in the waiting list.
      db.sql<{ email: string; campaign_id: string; status: Draft['status']; sent_at: string | null; updated_at: string }>(`
        select distinct on (campaign_id, email) email, campaign_id::text, status,
               max(sent_at) over (partition by campaign_id, email) as sent_at, updated_at
          from email_marketing_draft order by campaign_id, email, created_at desc`),
      inbox.rows().catch(() => []),
    ]);
    const key = (e: string, c: string | number) => c + '|' + e;
    const previews = new Map(lastReply.rows.map((r) => [key(r.email, r.campaign_id), webhookEvent(r.payload).text]));
    const draftOf = new Map(drafts.rows.map((r) => [key(r.email, r.campaign_id), r]));
    const byKey = new Map<string, Conversation>();
    const add = (c: Omit<Conversation, 'draft_status' | 'answered_at' | 'needs_reply'>) => {
      const k = key(c.email, c.campaign_id);
      const have = byKey.get(k);
      if (have) {
        if (!have.preview && c.preview) have.preview = c.preview;
        if (c.replied_at && (!have.replied_at || c.replied_at > have.replied_at)) {
          have.replied_at = c.replied_at;
          if (c.preview) have.preview = c.preview;
        }
        return;
      }
      const d = draftOf.get(k);
      // pg hands timestamptz back as a Date; compared with the ISO replied_at it is never later.
      const answered = d?.sent_at ? new Date(d.sent_at).toISOString() : null;
      byKey.set(k, { ...c, draft_status: d?.status ?? null, answered_at: answered, needs_reply: false });
    };
    for (const r of local.rows) {
      add({ email: r.email, campaign_id: Number(r.campaign_id), campaign_name: r.campaign_name, company: r.company, category: r.category,
        replied_at: new Date(r.replied_at).toISOString(), preview: previews.get(key(r.email, r.campaign_id)) ?? '' });
    }
    // Mail the lead sent our mailboxes.
    for (const r of inboxRows) {
      if (!r.inbound) continue;
      add({ email: r.email, campaign_id: Number(r.campaign_id), campaign_name: r.campaign_name, company: r.company ?? null, category: null,
        replied_at: new Date(r.received_at).toISOString(), preview: stripQuoted(r.body_text ?? '') || r.subject || '' });
    }
    const list = [...byKey.values()];
    for (const c of list) {
      c.preview = c.preview.slice(0, 240);
      c.needs_reply = c.draft_status !== 'dismissed' && !(c.answered_at && (!c.replied_at || c.answered_at >= c.replied_at));
    }
    return list.sort((a, b) => String(b.replied_at ?? '').localeCompare(String(a.replied_at ?? '')));
  });
}

/** The numbers the dashboard opens on. */
export async function dashboard() {
  const [leadSet, campaigns, mailboxes, convos, daily] = await Promise.all([
    db.configured() ? leads({}) : Promise.resolve({ all: [], shown: [] }),
    cachedCampaignRows().catch(() => [] as ReturnType<typeof campaignRow>[]),
    cachedMailboxes().catch(() => []),
    conversations().catch(() => []),
    db.sql<{ day: string; sent: string; opened: string; replied: string; bounced: string }>(`
      with days as (
        select generate_series(
          date_trunc('day', now() at time zone 'Asia/Kuala_Lumpur') - interval '13 days',
          date_trunc('day', now() at time zone 'Asia/Kuala_Lumpur'),
          interval '1 day'
        )::date as day
      ),
      agg as (
        select (e.at at time zone 'Asia/Kuala_Lumpur')::date as day,
               count(*) filter (where e.event_type = 'EMAIL_SENT')::text as sent,
               count(*) filter (where e.event_type = 'EMAIL_OPEN')::text as opened,
               count(*) filter (where e.event_type = 'EMAIL_REPLY')::text as replied,
               count(*) filter (where e.event_type = 'EMAIL_BOUNCE')::text as bounced
          from email_marketing_event e
         where e.at >= ((date_trunc('day', now() at time zone 'Asia/Kuala_Lumpur') - interval '13 days') at time zone 'Asia/Kuala_Lumpur')
         group by 1
      )
      select to_char(d.day, 'YYYY-MM-DD') as day,
             coalesce(a.sent, '0') as sent,
             coalesce(a.opened, '0') as opened,
             coalesce(a.replied, '0') as replied,
             coalesce(a.bounced, '0') as bounced
        from days d left join agg a on a.day = d.day
       order by d.day`).then((r) => r.rows).catch(() => []),
  ]);
  const all = leadSet.all;
  const sum = (k: keyof ReturnType<typeof campaignRow>) => campaigns.reduce((n, c) => n + (Number(c[k]) || 0), 0);
  const sent = sum('sent');
  return {
    leads: {
      emails: new Set(all.map((r) => r.email)).size,
      companies: new Set(all.map((r) => r.company_id)).size,
      // Unique addresses, like emails above: one address can belong to two companies.
      in_campaign: new Set(all.filter((r) => r.campaigns.length).map((r) => r.email)).size,
      not_yet: new Set(all.filter((r) => !r.campaigns.length).map((r) => r.email)).size,
    },
    sending: {
      campaigns: campaigns.length, active: campaigns.filter((c) => c.status === 'ACTIVE').length,
      leads: sum('leads'), sent, opened: sum('opened'), clicked: sum('clicked'), replied: sum('replied'),
      bounced: sum('bounced'), unsubscribed: sum('unsubscribed'), interested: sum('interested'),
      open_rate: sent ? sum('opened') / sent : null, reply_rate: sent ? sum('replied') / sent : null, bounce_rate: sent ? sum('bounced') / sent : null,
      sent_today: (mailboxes ?? []).reduce((n: number, m: any) => n + (Number(m.daily_sent_count) || 0), 0),
      daily_capacity: (mailboxes ?? []).reduce((n: number, m: any) => n + (Number(m.message_per_day) || 0), 0),
      mailboxes: (mailboxes ?? []).length,
    },
    replies: { total: convos.length, waiting: convos.filter((c) => c.needs_reply).length },
    daily: daily.map((d) => ({ day: d.day, sent: Number(d.sent), opened: Number(d.opened), replied: Number(d.replied), bounced: Number(d.bounced) })),
    campaigns: [...campaigns].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))),
    model: llm.config()?.model ?? null,
  };
}

/** /api/email-marketing/{dashboard,conversations,response,drafts}, behind the operator token. */
export async function handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: Ctx): Promise<boolean> {
  const p = url.pathname;
  const method = req.method ?? 'GET';
  const send_ = (status: number, body: unknown) => { ctx.json(res, status, body); return true; };
  const routes = ['/api/email-marketing/dashboard', '/api/email-marketing/conversations', '/api/email-marketing/response', '/api/email-marketing/drafts', '/api/email-marketing/inbox'];
  if (!routes.some((r) => p === r || p.startsWith(r + '/'))) return false;
  if (!db.configured()) return send_(503, { error: 'no report database configured' });
  try {
    if (method === 'GET' && p === '/api/email-marketing/dashboard') return send_(200, await dashboard());

    // The mailboxes read for direct mail: each one's last read, error and what it kept; POST .../poll reads them now.
    if (method === 'GET' && p === '/api/email-marketing/inbox') return send_(200, await inbox.status());
    if (method === 'POST' && p === '/api/email-marketing/inbox/poll') {
      await inbox.poll();
      db.invalidateSwr('emailReplies:conversations');
      return send_(200, await inbox.status());
    }

    if (method === 'GET' && p === '/api/email-marketing/conversations') {
      const list = await conversations();
      const filter = url.searchParams.get('filter') ?? 'all';
      return send_(200, { total: list.length, waiting: list.filter((c) => c.needs_reply).length, rows: filter === 'waiting' ? list.filter((c) => c.needs_reply) : list });
    }

    // One response, read on its own: the thread, the message being answered, and its draft.
    if (method === 'GET' && p === '/api/email-marketing/response') {
      await ready();
      const email = String(url.searchParams.get('email') ?? '').trim().toLowerCase();
      const campaignId = Number(url.searchParams.get('campaign_id')) || null;
      if (!email) return send_(400, { error: 'email is required' });
      const { lead, thread } = await loadThread(email, campaignId);
      if (!lead || !thread) return send_(404, { error: `no mail from ${email} in any of our mailboxes` });
      const target = latestInbound(thread.messages as Message[]);
      const company = await companyFor(email, thread.campaign_id);
      const draft = target ? (await draftsFor(thread.campaign_id, email, messageKey(target)))[0] ?? null : null;
      // Drafts written before the sign-off existed show it too, so what the operator reads is what goes out.
      if (draft?.draft && draft.status !== 'sent') draft.draft = await signed(draft.draft);
      return send_(200, { lead, company, thread, target, draft, drafting: pending.has(email + '|' + (campaignId ?? '')) || pending.has(email + '|' + thread.campaign_id), model: llm.config()?.model ?? null });
    }

    if (method === 'POST' && p === '/api/email-marketing/drafts') {
      if (!llm.config()) return send_(503, { error: 'no extract model lane is saved on /workers' });
      const body = await ctx.readJson(req);
      const email = String(body.email ?? '').trim().toLowerCase();
      if (!email) return send_(400, { error: 'email is required' });
      const instruction = String(body.instruction ?? '').trim() || null;
      return send_(200, { draft: await generate(email, Number(body.campaign_id) || null, instruction, body.follow_up === true) });
    }

    const one = p.match(/^\/api\/email-marketing\/drafts\/(\d+)\/(send|dismiss)$/);
    if (method === 'POST' && one) {
      const id = Number(one[1]);
      if (one[2] === 'send') return send_(200, { draft: await send(id, String((await ctx.readJson(req)).body ?? '')) });
      await ready();
      const out = await db.sql<Draft>(`update email_marketing_draft set status = 'dismissed', updated_at = now() where id = $1 and status <> 'sent' returning *`, [id]);
      if (out.rowCount) db.invalidateSwr('emailReplies:conversations');
      return send_(out.rowCount ? 200 : 409, out.rowCount ? { draft: out.rows[0] } : { error: 'already sent' });
    }
    return send_(404, { error: 'not found' });
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500;
    return send_(status, { error: (err as Error).message });
  }
}
