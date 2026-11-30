// The hub's own cold-email sender. Smartlead is gone; campaigns, their leads and every
// send live here, and the emails go out over SMTP from our own mailboxes (the Zapmail
// Google Workspace boxes saved on /workers, core mailbox).
//
// The functions below answer the same calls email-marketing.ts made to Smartlead
// (listCampaigns, addLeads, setStatus, ...), so the Campaigns tab, templates, the
// autopilot and the dashboard work unchanged on top of it.
//
// Sending (tick, every two minutes):
//   - only ACTIVE campaigns, inside the campaign's schedule (days, hours, time zone)
//   - follow-ups first, then new leads up to the campaign's new-per-day
//   - each mailbox: at most per_mailbox_per_day emails a KL day, and min_gap_minutes apart
//   - a follow-up goes from the mailbox that sent email 1, as "Re:" in the same thread
//   - From is the mailbox's person (cheryl.ng@ -> Cheryl Ng), signed "Cheryl Ng / Eternalgy"
//     like Smartlead's mailbox signature did
// Stops: a lead who wrote to any of our mailboxes (email-inbox.ts keeps their mail), a
// reply that says stop (unsubscribed), a bounce (the SMTP refusal, or a delivery-failure
// mail in the mailbox), category Do not contact. A failed send is kept on the lead with
// its reason and tried again later; one lead never holds up the rest.
//
// On first start, the two campaigns that were running in Smartlead are rebuilt from the
// sends Smartlead reported (email_marketing_event): each step's text, each lead's last
// step, its mailbox and thread, so the due follow-ups go on (importSmartlead).
import * as db from './reportdb.ts';
import { mailbox, secrets } from './core/index.ts';
import * as templates from './email-templates.ts';
import { htmlToText, mailName } from './email-marketing.ts';

export interface Step { subject: string; body: string; delay_days: number }
export interface Schedule { timezone: string; days: number[]; start_hour: string; end_hour: string; min_gap_minutes: number; max_new_per_day: number }
export interface LeadIn { email: string; first_name?: string; last_name?: string; company_name: string; custom_fields?: Record<string, string> }
export interface UploadResult {
  upload_count?: number; duplicate_count?: number; invalid_email_count?: number; block_count?: number;
  skipped_in_other_campaign_count?: number; already_added_to_campaign?: number; unsubscribed_leads?: unknown[];
}

export class SenderError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export const DEFAULT_SCHEDULE: Schedule = { timezone: 'Asia/Kuala_Lumpur', days: [1, 2, 3, 4, 5], start_hour: '09:00', end_hour: '17:00', min_gap_minutes: 10, max_new_per_day: 10 };
export const DEFAULT_SETTINGS = { per_mailbox_per_day: 3 };

/** Lead categories, as the Campaigns tab shows them. 3 stops the lead. */
export const CATEGORIES = [
  { id: 1, name: 'Interested', sentiment_type: 'positive' },
  { id: 2, name: 'Meeting request', sentiment_type: 'positive' },
  { id: 3, name: 'Do not contact', sentiment_type: 'negative' },
  { id: 4, name: 'Not interested', sentiment_type: 'negative' },
  { id: 5, name: 'Out of office', sentiment_type: 'neutral' },
  { id: 6, name: 'Wrong person', sentiment_type: 'neutral' },
];
const DO_NOT_CONTACT = 3;

export const configured = () => mailbox.configured();

// ---- storage -------------------------------------------------------------------------

async function migrate(): Promise<void> {
  await db.migrate();
  await db.sql(`
    create table if not exists email_marketing_setting (key text primary key, value jsonb not null);
    create table if not exists email_campaign (
      id            bigserial primary key,
      name          text not null,
      status        text not null default 'DRAFTED',
      steps         jsonb not null default '[]',
      schedule      jsonb,
      mailboxes     text[] not null default '{}',
      imported_from bigint unique,
      note          text,
      created_at    timestamptz not null default now()
    );
    comment on table email_campaign is 'email-sender.ts: the hub''s own cold-email campaigns (Smartlead replaced). steps are HTML; mailboxes empty means every saved mailbox';
    create table if not exists email_campaign_lead (
      id              bigserial primary key,
      campaign_id     bigint not null,
      email           text not null,
      first_name      text,
      last_name       text,
      company_name    text,
      custom          jsonb not null default '{}',
      status          text not null default 'NOT_STARTED',
      next_step       int not null default 1,
      next_at         timestamptz,
      mailbox         text,
      thread_id       text,
      last_message_id text,
      subject         text,
      category_id     int,
      stop_reason     text,
      sent_count      int not null default 0,
      first_sent_at   timestamptz,
      last_sent_at    timestamptz,
      last_error      text,
      note            text,
      created_at      timestamptz not null default now(),
      updated_at      timestamptz not null default now(),
      unique (campaign_id, email)
    );
    comment on table email_campaign_lead is 'email-sender.ts: one lead in one campaign: NOT_STARTED, INPROGRESS, COMPLETED, PAUSED or STOPPED (stop_reason), and the next step due';
    create index if not exists email_campaign_lead_due_idx on email_campaign_lead (campaign_id, status, next_at);
    create index if not exists email_campaign_lead_email_idx on email_campaign_lead (lower(email));
    create table if not exists email_campaign_send (
      id          bigserial primary key,
      campaign_id bigint not null,
      lead_id     bigint,
      email       text not null,
      step        int not null,
      mailbox     text not null,
      message_id  text,
      subject     text,
      body_html   text,
      error       text,
      sent_at     timestamptz not null default now()
    );
    comment on table email_campaign_send is 'email-sender.ts: every email the hub sent or tried to send; error is set when it failed';
    create index if not exists email_campaign_send_day_idx on email_campaign_send (mailbox, sent_at desc);
    create index if not exists email_campaign_send_campaign_idx on email_campaign_send (campaign_id, lead_id);
    create table if not exists email_campaign_bounce (message_id text primary key, failed text[], seen_at timestamptz not null default now());
  `);
}
let migrated: Promise<void> | null = null;
export const ready = () => (migrated ??= migrate().catch((err) => { migrated = null; throw err; }));

interface CampaignRec { id: string; name: string; status: string; steps: Step[]; schedule: Schedule | null; mailboxes: string[]; created_at: string; imported_from: string | null; note: string | null }
interface LeadRec {
  id: string; campaign_id: string; email: string; first_name: string | null; last_name: string | null; company_name: string | null; custom: Record<string, string>;
  status: string; next_step: number; next_at: string | null; mailbox: string | null; thread_id: string | null; last_message_id: string | null; subject: string | null;
  category_id: number | null; stop_reason: string | null; sent_count: number; first_sent_at: string | null; last_sent_at: string | null; last_error: string | null; note: string | null; created_at: string;
}

async function campaign(id: number): Promise<CampaignRec> {
  await ready();
  const c = (await db.sql<CampaignRec>(`select id::text, name, status, steps, schedule, mailboxes, created_at, imported_from::text, note from email_campaign where id = $1`, [id])).rows[0];
  if (!c) throw new SenderError(404, `campaign ${id} not found`);
  return c;
}

export async function getSettings(): Promise<typeof DEFAULT_SETTINGS> {
  await ready();
  const v = (await db.sql<{ value: any }>(`select value from email_marketing_setting where key = 'sender'`)).rows[0]?.value ?? {};
  const n = Math.round(Number(v.per_mailbox_per_day));
  return { per_mailbox_per_day: n >= 1 && n <= 500 ? n : DEFAULT_SETTINGS.per_mailbox_per_day };
}

export async function saveSettings_(patch: any): Promise<typeof DEFAULT_SETTINGS> {
  const before = await getSettings();
  const n = Math.round(Number(patch?.per_mailbox_per_day));
  const next = { per_mailbox_per_day: n >= 1 && n <= 500 ? n : before.per_mailbox_per_day };
  await db.sql(`insert into email_marketing_setting (key, value) values ('sender', $1::jsonb) on conflict (key) do update set value = excluded.value`, [JSON.stringify(next)]);
  return next;
}

// ---- mailboxes -----------------------------------------------------------------------

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** cheryl.ng@eternalgy.digital -> Cheryl Ng: the person a mailbox writes as. */
export const personName = (address: string) => address.split('@')[0].split(/[._-]+/).filter(Boolean).map(cap).join(' ') || address;
/** The signature under every campaign email, as the mailbox carried it in Smartlead. */
export const signatureHtml = (address: string) => `${personName(address)}<br>Eternalgy`;

/** A stable number for a mailbox, so the page can pick mailboxes by id as it did. */
export function mailboxId(address: string): number {
  let h = 0;
  for (const ch of address.toLowerCase()) h = (Math.imul(h, 31) + ch.charCodeAt(0)) >>> 0;
  return (h % 2_000_000_000) + 1;
}

/** Last SMTP result per mailbox, for the Setup checks. */
const smtpState = new Map<string, { ok: boolean; error: string | null; at: string }>();

async function sentToday(): Promise<Map<string, { n: number; last: number }>> {
  const out = await db.sql<{ mailbox: string; n: string; last: string | null }>(
    `select mailbox, count(*) filter (where error is null)::text as n, max(sent_at) as last from email_campaign_send
      where sent_at >= (date_trunc('day', now() at time zone 'Asia/Kuala_Lumpur') at time zone 'Asia/Kuala_Lumpur') group by mailbox`);
  return new Map(out.rows.map((r) => [r.mailbox, { n: Number(r.n), last: r.last ? new Date(r.last).getTime() : 0 }]));
}

export async function listMailboxes() {
  await Promise.all([ready(), secrets.load()]);
  const [settings, today, cursors] = await Promise.all([
    getSettings(), sentToday(),
    db.sql<{ mailbox: string; error: string | null }>(`select mailbox, error from email_marketing_inbox_cursor`).then((r) => r.rows).catch(() => []),
  ]);
  return mailbox.logins().map((l) => {
    const smtp = smtpState.get(l.email);
    const imap = cursors.find((c) => c.mailbox === l.email);
    return {
      id: mailboxId(l.email), from_email: l.email, from_name: personName(l.email), type: 'SMTP',
      message_per_day: settings.per_mailbox_per_day, daily_sent_count: today.get(l.email)?.n ?? 0,
      is_smtp_success: smtp ? smtp.ok : null, smtp_error: smtp?.error ?? null, is_imap_success: imap ? !imap.error : null,
    };
  });
}

// ---- campaigns (the calls email-marketing.ts makes) -------------------------------------

export async function listCampaigns() {
  await ready();
  const out = await db.sql<CampaignRec>(`select id::text, name, status, steps, schedule, mailboxes, created_at, imported_from::text, note from email_campaign order by created_at desc`);
  return out.rows.map(campaignShape);
}

function campaignShape(c: CampaignRec) {
  const s = c.schedule ?? DEFAULT_SCHEDULE;
  return {
    id: Number(c.id), name: c.name, status: c.status, created_at: c.created_at, note: c.note,
    max_leads_per_day: s.max_new_per_day, min_time_btwn_emails: s.min_gap_minutes,
    scheduler_cron_value: { tz: s.timezone, days: s.days, startHour: s.start_hour, endHour: s.end_hour },
  };
}

export const getCampaign = async (id: number) => campaignShape(await campaign(id));

/** The numbers campaignRow (email-marketing.ts) reads, in Smartlead's shape. */
export async function campaignAnalytics(id: number) {
  await ready();
  const [leads, sends] = await Promise.all([
    db.sql<{ total: string; not_started: string; inprogress: string; completed: string; interested: string; replied: string; bounced: string; unsub: string }>(
      `select count(*)::text as total,
              count(*) filter (where status = 'NOT_STARTED')::text as not_started,
              count(*) filter (where status = 'INPROGRESS')::text as inprogress,
              count(*) filter (where status in ('COMPLETED', 'STOPPED'))::text as completed,
              count(*) filter (where category_id in (1, 2))::text as interested,
              count(*) filter (where stop_reason in ('replied', 'unsubscribed'))::text as replied,
              count(*) filter (where stop_reason = 'bounced')::text as bounced,
              count(*) filter (where stop_reason = 'unsubscribed')::text as unsub
         from email_campaign_lead where campaign_id = $1`, [id]),
    db.sql<{ sent: string }>(`select count(*)::text as sent from email_campaign_send where campaign_id = $1 and error is null`, [id]),
  ]);
  const l = leads.rows[0];
  return {
    campaign_lead_stats: { total: Number(l?.total ?? 0), notStarted: Number(l?.not_started ?? 0), inprogress: Number(l?.inprogress ?? 0), completed: Number(l?.completed ?? 0), interested: Number(l?.interested ?? 0) },
    sent_count: Number(sends.rows[0]?.sent ?? 0), open_count: 0, click_count: 0,
    reply_count: Number(l?.replied ?? 0), bounce_count: Number(l?.bounced ?? 0), unsubscribed_count: Number(l?.unsub ?? 0),
  };
}

export async function campaignSequences(id: number) {
  const c = await campaign(id);
  return (c.steps ?? []).map((s, i) => ({ seq_number: i + 1, subject: s.subject, email_body: s.body, seq_delay_details: { delay_in_days: i === 0 ? 0 : s.delay_days } }));
}

export async function campaignMailboxes(id: number) {
  const c = await campaign(id);
  await secrets.load();
  const saved = mailbox.logins().map((l) => l.email);
  const chosen = c.mailboxes?.length ? c.mailboxes : saved;
  return chosen.map((e) => ({ id: mailboxId(e), from_email: e, from_name: personName(e), saved: saved.includes(e) }));
}

export const leadCategories = async () => CATEGORIES;

export async function createCampaign(name: string): Promise<number> {
  await ready();
  const out = await db.sql<{ id: string }>(`insert into email_campaign (name, schedule) values ($1, $2::jsonb) returning id::text`, [name, JSON.stringify(DEFAULT_SCHEDULE)]);
  return Number(out.rows[0].id);
}

export async function deleteCampaign(id: number) {
  await ready();
  await db.sql(`delete from email_campaign_lead where campaign_id = $1`, [id]);
  await db.sql(`delete from email_campaign where id = $1`, [id]);
  return { ok: true };
}

/** Replaces the steps. Step 1 sends on day 0; each later step waits delay_days after the one before. */
export async function saveSequences(id: number, steps: Step[]) {
  await campaign(id);
  const clean = steps.map((s, i) => ({ subject: String(s.subject ?? ''), body: String(s.body ?? ''), delay_days: i === 0 ? 0 : Math.max(1, Math.round(Number(s.delay_days) || 1)) }));
  await db.sql(`update email_campaign set steps = $2::jsonb where id = $1`, [id, JSON.stringify(clean)]);
  // A lead past the last step is done; one waiting on a step that is gone too.
  await db.sql(`update email_campaign_lead set status = 'COMPLETED', next_at = null, updated_at = now() where campaign_id = $1 and status = 'INPROGRESS' and next_step > $2`, [id, clean.length]);
  return { ok: true };
}

export async function saveSchedule(id: number, s: Schedule) {
  await campaign(id);
  await db.sql(`update email_campaign set schedule = $2::jsonb where id = $1`, [id, JSON.stringify(s)]);
  return { ok: true };
}

/** Smartlead's tracking and stop-on-reply settings: stop-on-reply is how this sender always works. */
export const saveSettings = async (_id: number) => ({ ok: true });

export async function attachMailboxes(id: number, ids: number[]) {
  await Promise.all([campaign(id), secrets.load()]);
  const emails = mailbox.logins().map((l) => l.email).filter((e) => ids.includes(mailboxId(e)));
  await db.sql(`update email_campaign set mailboxes = $2 where id = $1`, [id, emails]);
  return { ok: true };
}

/** START, PAUSED or STOPPED. */
export async function setStatus(id: number, status: 'START' | 'PAUSED' | 'STOPPED') {
  await campaign(id);
  const next = status === 'START' ? 'ACTIVE' : status;
  await db.sql(`update email_campaign set status = $2 where id = $1`, [id, next]);
  return { ok: true, status: next };
}

/** Adds leads; an address that bounced or unsubscribed, or is already in one of our campaigns, is skipped. */
export async function addLeads(id: number, leads: LeadIn[]): Promise<UploadResult> {
  await campaign(id);
  const emails = leads.map((l) => l.email.trim().toLowerCase());
  const [blocked, elsewhere] = await Promise.all([
    db.sql<{ email: string }>(`select distinct lower(email) as email from email_marketing_lead where lower(email) = any($1) and (bounced_at is not null or unsubscribed_at is not null)`, [emails]),
    db.sql<{ email: string; campaign_id: string }>(`select lower(email) as email, campaign_id::text from email_campaign_lead where lower(email) = any($1)`, [emails]),
  ]);
  const stop = new Set(blocked.rows.map((r) => r.email));
  const here = new Set(elsewhere.rows.filter((r) => Number(r.campaign_id) === id).map((r) => r.email));
  const other = new Set(elsewhere.rows.filter((r) => Number(r.campaign_id) !== id).map((r) => r.email));
  const out: UploadResult = { upload_count: 0, duplicate_count: 0, invalid_email_count: 0, block_count: 0, skipped_in_other_campaign_count: 0, already_added_to_campaign: 0, unsubscribed_leads: [] };
  const seen = new Set<string>();
  for (const l of leads) {
    const email = l.email.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { out.invalid_email_count!++; continue; }
    if (seen.has(email) || here.has(email)) { out.already_added_to_campaign!++; continue; }
    seen.add(email);
    if (stop.has(email)) { out.block_count!++; continue; }
    if (other.has(email)) { out.skipped_in_other_campaign_count!++; continue; }
    const saved = await db.sql(
      `insert into email_campaign_lead (campaign_id, email, first_name, last_name, company_name, custom) values ($1, $2, $3, $4, $5, $6::jsonb) on conflict (campaign_id, email) do nothing`,
      [id, email, l.first_name ?? null, l.last_name ?? null, l.company_name ?? null, JSON.stringify(l.custom_fields ?? {})]);
    out.upload_count! += saved.rowCount ?? 0;
  }
  return out;
}

const leadShape = (l: LeadRec) => ({
  lead: { id: Number(l.id), email: l.email, first_name: l.first_name, last_name: l.last_name, company_name: l.company_name, is_unsubscribed: l.stop_reason === 'unsubscribed' },
  status: l.status, lead_category_id: l.category_id, created_at: l.created_at,
  next_step: l.next_step, next_at: l.next_at, mailbox: l.mailbox, stop_reason: l.stop_reason, last_error: l.last_error, sent_count: l.sent_count, note: l.note,
});

export async function campaignLeads(id: number, offset: number, limit: number) {
  await ready();
  const [rows, total] = await Promise.all([
    db.sql<LeadRec>(`select * from email_campaign_lead where campaign_id = $1 order by id limit $2 offset $3`, [id, limit, offset]),
    db.sql<{ n: string }>(`select count(*)::text as n from email_campaign_lead where campaign_id = $1`, [id]),
  ]);
  return { total_leads: total.rows[0]?.n ?? '0', data: rows.rows.map(leadShape) };
}

async function leadById(campaignId: number, leadId: number): Promise<LeadRec> {
  await ready();
  const l = (await db.sql<LeadRec>(`select * from email_campaign_lead where campaign_id = $1 and id = $2`, [campaignId, leadId])).rows[0];
  if (!l) throw new SenderError(404, `lead ${leadId} is not in campaign ${campaignId}`);
  return l;
}

export async function pauseLead(campaignId: number, leadId: number) {
  await leadById(campaignId, leadId);
  await db.sql(`update email_campaign_lead set status = 'PAUSED', updated_at = now() where id = $1 and status in ('NOT_STARTED', 'INPROGRESS')`, [leadId]);
  return { ok: true };
}

export async function resumeLead(campaignId: number, leadId: number) {
  await leadById(campaignId, leadId);
  await db.sql(`update email_campaign_lead set status = case when sent_count > 0 then 'INPROGRESS' else 'NOT_STARTED' end, updated_at = now() where id = $1 and status = 'PAUSED'`, [leadId]);
  return { ok: true };
}

export async function setCategory(campaignId: number, leadId: number, categoryId: number | null) {
  await leadById(campaignId, leadId);
  await db.sql(
    `update email_campaign_lead set category_id = $2,
            status = case when $2 = ${DO_NOT_CONTACT} and status in ('NOT_STARTED', 'INPROGRESS', 'PAUSED') then 'STOPPED' else status end,
            stop_reason = case when $2 = ${DO_NOT_CONTACT} then coalesce(stop_reason, 'do not contact') else stop_reason end,
            updated_at = now() where id = $1`, [leadId, categoryId]);
  const name = CATEGORIES.find((c) => c.id === categoryId)?.name ?? null;
  await db.sql(`update email_marketing_lead set category = $3 where campaign_id = $1 and lower(email) = (select lower(email) from email_campaign_lead where id = $2)`, [campaignId, leadId, name]).catch(() => {});
  return { ok: true };
}

/** Every campaign this address is in, like Smartlead's lead lookup. Null when in none. */
export async function findLead(email: string) {
  await ready();
  const rows = (await db.sql<LeadRec & { campaign_name: string }>(
    `select l.*, c.name as campaign_name from email_campaign_lead l join email_campaign c on c.id = l.campaign_id where lower(l.email) = lower($1) order by l.created_at`, [email])).rows;
  if (!rows.length) return null;
  const f = rows[0];
  return {
    id: Number(f.id), email: f.email, first_name: f.first_name, last_name: f.last_name, company_name: f.company_name, custom_fields: f.custom, is_unsubscribed: rows.some((r) => r.stop_reason === 'unsubscribed'),
    lead_campaign_data: rows.map((r) => ({ campaign_id: Number(r.campaign_id), campaign_name: r.campaign_name, lead_id: Number(r.id), lead_category_id: r.category_id, last_sent_at: r.last_sent_at, last_reply_at: null })),
  };
}

/** One lead's emails in a campaign: ours from the send log, theirs from our mailboxes. */
export async function messageHistory(campaignId: number, leadId: number) {
  const l = await leadById(campaignId, leadId);
  const [sent, got] = await Promise.all([
    db.sql<{ step: number; message_id: string | null; subject: string | null; body_html: string | null; sent_at: string; mailbox: string }>(
      `select step, message_id, subject, body_html, sent_at, mailbox from email_campaign_send where campaign_id = $1 and lead_id = $2 and error is null order by sent_at`, [campaignId, leadId]),
    db.sql<{ message_id: string; subject: string | null; body_html: string | null; body_text: string | null; received_at: string; mailbox: string; email: string }>(
      `select message_id, subject, body_html, body_text, received_at, mailbox, email from email_marketing_inbox where inbound and (lower(email) = lower($1) or lower(lead_email) = lower($1)) order by received_at`, [l.email]).catch(() => ({ rows: [] as any[] })),
  ]);
  const history = [
    ...sent.rows.map((s) => ({ type: 'SENT', message_id: s.message_id, time: new Date(s.sent_at).toISOString(), subject: s.subject, email_body: s.body_html ?? '', email_seq_number: s.step, from: s.mailbox, to: l.email })),
    ...got.rows.map((r) => ({ type: 'REPLY', message_id: r.message_id, time: new Date(r.received_at).toISOString(), subject: r.subject, email_body: r.body_html || (r.body_text ?? ''), from: r.email, to: r.mailbox })),
  ].sort((a, b) => a.time.localeCompare(b.time));
  return { history };
}

/** The lead mail our mailboxes kept, newest first, in the master-inbox shape inboxItem reads. */
export async function inboxReplies(offset: number, limit: number, filters: Record<string, unknown> = {}) {
  await ready();
  const camp = Array.isArray(filters.campaignId) ? Number(filters.campaignId[0]) || null : null;
  const out = await db.sql<{ email: string; email_name: string | null; campaign_id: string; campaign_name: string | null; subject: string | null; body_text: string | null; received_at: string; company: string | null }>(
    `select i.email, i.email_name, i.campaign_id::text, i.campaign_name, i.subject, i.body_text, i.received_at, c.name as company
       from email_marketing_inbox i left join company_data c on c.id = i.company_id
      where i.inbound and ($3::bigint is null or i.campaign_id = $3) order by i.received_at desc limit $1 offset $2`, [limit, offset, camp]).catch(() => ({ rows: [] as any[] }));
  return {
    data: out.rows.map((r) => ({ lead_email: r.email, lead_first_name: r.email_name, lead_company_name: r.company, email_campaign_id: Number(r.campaign_id), email_campaign_name: r.campaign_name,
      last_reply_time: r.received_at, last_reply: { subject: r.subject, email_body: r.body_text ?? '' } })),
  };
}

export async function reply(..._args: unknown[]): Promise<never> {
  throw new SenderError(410, 'Answer replies from the conversation view (Inbox): it sends from the mailbox the mail came to.');
}

// ---- writing one email -------------------------------------------------------------

const escHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function fieldsOf(l: Pick<LeadRec, 'email' | 'first_name' | 'last_name' | 'company_name' | 'custom'>, html: boolean) {
  const raw: Record<string, string> = {
    company_name: l.company_name ?? '', first_name: l.first_name ?? '', last_name: l.last_name ?? '',
    category: l.custom?.category ?? '', role: l.custom?.role ?? '', email: l.email,
  };
  if (!html) return raw;
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, escHtml(v)]));
}

/** Subject and body of step n for this lead, from this mailbox, as they go out. */
export async function compose(c: Pick<CampaignRec, 'steps'>, l: Pick<LeadRec, 'email' | 'first_name' | 'last_name' | 'company_name' | 'custom' | 'subject'>, n: number, from: string) {
  const steps = c.steps ?? [];
  const step = steps[n - 1];
  if (!step) return null;
  const sender = await templates.getSender().catch(() => templates.DEFAULT_SENDER);
  const first = templates.render(steps[0]?.subject ?? '', sender, fieldsOf(l, false)).trim();
  const own = templates.render(step.subject ?? '', sender, fieldsOf(l, false)).trim();
  const subject = n === 1 ? (own || 'Hello') : (own || 'Re: ' + (l.subject || first || 'our last email').replace(/^re:\s*/i, ''));
  // A lead with no name: "Hi {{first_name}}," reads "Hi,".
  const html = templates.render(step.body ?? '', sender, fieldsOf(l, true)).replace(/\b(Hi|Dear|Hello)\s+,/g, '$1,') + '<p></p>' + signatureHtml(from);
  return { subject, html, text: htmlToText(html) };
}

/** The receiving server refused the address itself (not a passing problem): a hard bounce. */
export function isHardBounce(err: { responseCode?: number; response?: string; message?: string }): boolean {
  const code = Number(err.responseCode) || 0;
  const text = `${err.response ?? ''} ${err.message ?? ''}`;
  return code >= 500 && code < 600 && code !== 535 && /5\.1\.\d|user unknown|does not exist|no such user|unknown user|recipient.*(rejected|invalid|unknown|not found)|mailbox (unavailable|not found)|address rejected|invalid recipient/i.test(text);
}

async function recordEvent(type: string, campaignId: number, campaignName: string | null, email: string, extra: Record<string, unknown>) {
  const at = new Date().toISOString();
  await db.sql(`insert into email_marketing_event (campaign_id, email, event_type, at, payload) values ($1, $2, $3, $4::timestamptz, $5::jsonb)`,
    [campaignId, email, type, at, JSON.stringify({ event_type: type, campaign_id: campaignId, campaign_name: campaignName, lead_email: email, event_timestamp: at, source: 'hub sender', ...extra })]);
  const col = type === 'EMAIL_BOUNCE' ? 'bounced_at' : type === 'LEAD_UNSUBSCRIBED' ? 'unsubscribed_at' : type === 'EMAIL_REPLY' ? 'replied_at' : null;
  await db.sql(
    `insert into email_marketing_lead (campaign_id, email, campaign_name, last_event, last_event_at${col ? ', ' + col : ''})
     values ($1, $2, $3, $4, $5::timestamptz${col ? ', $5::timestamptz' : ''})
     on conflict (campaign_id, email) do update set campaign_name = coalesce(excluded.campaign_name, email_marketing_lead.campaign_name),
       last_event = excluded.last_event, last_event_at = excluded.last_event_at${col ? `, ${col} = coalesce(email_marketing_lead.${col}, excluded.${col})` : ''}`,
    [campaignId, email, campaignName, type, at]);
}

async function logActivity(email: string, status: string, note: string) {
  await db.sql(
    `insert into lead_activity_log (company_id, action, previous_status, new_status, notes, is_mock, created_at)
     select c.id, 'email_event', coalesce(c.lead_status, 'unassigned'), $2, $3, false, now()
       from company_data c where c.id = (select company_id from email_marketing_lead where lower(email) = lower($1) and company_id is not null order by pushed_at desc limit 1)`,
    [email, status, note]).catch(() => {});
}

async function markBounced(l: Pick<LeadRec, 'id' | 'campaign_id' | 'email'>, campaignName: string | null, why: string) {
  const out = await db.sql(`update email_campaign_lead set status = 'STOPPED', stop_reason = 'bounced', next_at = null, last_error = $2, updated_at = now()
                             where id = $1 and coalesce(stop_reason, '') <> 'bounced' returning id`, [l.id, why.slice(0, 500)]);
  if (!out.rowCount) return;
  await recordEvent('EMAIL_BOUNCE', Number(l.campaign_id), campaignName, l.email, { reason: why.slice(0, 500) }).catch(() => {});
  await logActivity(l.email, 'email_bounced', `Email to ${l.email} bounced${campaignName ? ` (campaign "${campaignName}")` : ''}: ${why.slice(0, 300)}. It will not be emailed again.`);
}

/** Sends this lead's next step from this mailbox; every outcome is written on the lead. */
async function sendStep(c: CampaignRec, l: LeadRec, login: mailbox.Login): Promise<'sent' | 'bounced' | 'failed' | 'done'> {
  const steps = c.steps ?? [];
  const mail = await compose(c, l, l.next_step, login.email);
  if (!mail) {
    await db.sql(`update email_campaign_lead set status = 'COMPLETED', next_at = null, updated_at = now() where id = $1`, [l.id]);
    return 'done';
  }
  const refs = [l.thread_id, l.last_message_id].filter((x, i, a): x is string => Boolean(x) && a.indexOf(x) === i);
  try {
    const messageId = await mailbox.send(login, {
      to: l.email, from_name: personName(login.email), subject: mail.subject, text: mail.text, html: mail.html,
      in_reply_to: l.next_step > 1 ? l.last_message_id : null, references: l.next_step > 1 ? refs : [],
    });
    smtpState.set(login.email, { ok: true, error: null, at: new Date().toISOString() });
    await db.sql(`insert into email_campaign_send (campaign_id, lead_id, email, step, mailbox, message_id, subject, body_html) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [c.id, l.id, l.email, l.next_step, login.email, messageId, mail.subject, mail.html]);
    const next = steps[l.next_step];
    await db.sql(
      `update email_campaign_lead set status = $2, next_step = next_step + 1, next_at = $3::timestamptz, mailbox = $4,
              thread_id = coalesce(thread_id, $5), last_message_id = $5, subject = coalesce(subject, $6), sent_count = sent_count + 1,
              first_sent_at = coalesce(first_sent_at, now()), last_sent_at = now(), last_error = null, updated_at = now() where id = $1`,
      [l.id, next ? 'INPROGRESS' : 'COMPLETED', next ? new Date(Date.now() + Math.max(1, next.delay_days) * 86_400_000).toISOString() : null,
        login.email, messageId, mail.subject]);
    await recordEvent('EMAIL_SENT', Number(c.id), c.name, l.email, { sequence_number: l.next_step, from_email: login.email, to_email: l.email, subject: mail.subject, message_id: messageId, sent_message_body: mail.html.slice(0, 4000) }).catch(() => {});
    return 'sent';
  } catch (err) {
    const e = err as { responseCode?: number; response?: string; message?: string };
    const why = e.response || e.message || String(err);
    await db.sql(`insert into email_campaign_send (campaign_id, lead_id, email, step, mailbox, subject, error) values ($1, $2, $3, $4, $5, $6, $7)`,
      [c.id, l.id, l.email, l.next_step, login.email, mail.subject, why.slice(0, 500)]).catch(() => {});
    if (isHardBounce(e)) {
      await markBounced(l, c.name, why);
      return 'bounced';
    }
    smtpState.set(login.email, { ok: false, error: why.slice(0, 300), at: new Date().toISOString() });
    // Kept, tried again in half an hour; the reason shows on the lead.
    await db.sql(`update email_campaign_lead set last_error = $2, next_at = now() + interval '30 minutes', updated_at = now() where id = $1`, [l.id, `${login.email}: ${why}`.slice(0, 500)]);
    return 'failed';
  }
}

export async function sendTest(campaignId: number, leadId: number, sequenceNumber: number, to: string) {
  await secrets.load();
  const [c, l] = await Promise.all([campaign(campaignId), leadById(campaignId, leadId)]);
  const boxes = await campaignMailboxes(campaignId);
  const login = mailbox.logins().find((x) => boxes.some((b) => b.from_email === x.email)) ?? mailbox.logins()[0];
  if (!login) throw new SenderError(503, 'no mailbox is saved on /workers to send from');
  const mail = await compose(c, l, Math.max(1, sequenceNumber), login.email);
  if (!mail) throw new SenderError(400, `the campaign has no email ${sequenceNumber}`);
  await mailbox.send(login, { to, from_name: personName(login.email), subject: '[TEST] ' + mail.subject, text: mail.text, html: mail.html });
  return { ok: true, from: login.email };
}

// ---- schedule ----------------------------------------------------------------------

/** Whether the campaign's schedule is open now: its weekdays (0 Sunday) and hours, in its time zone. */
export function inSchedule(s: Schedule | null, now: Date = new Date()): boolean {
  const sch = s ?? DEFAULT_SCHEDULE;
  let parts: Record<string, string>;
  try {
    parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: sch.timezone || 'Asia/Kuala_Lumpur', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(now).map((p) => [p.type, p.value]));
  } catch {
    return inSchedule({ ...sch, timezone: 'Asia/Kuala_Lumpur' }, now);
  }
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday);
  const minutes = Number(parts.hour) * 60 + Number(parts.minute);
  const at = (hm: string, dflt: number) => { const m = /^(\d{1,2}):(\d{2})$/.exec(hm ?? ''); return m ? Number(m[1]) * 60 + Number(m[2]) : dflt; };
  const days = Array.isArray(sch.days) && sch.days.length ? sch.days : DEFAULT_SCHEDULE.days;
  return days.includes(day) && minutes >= at(sch.start_hour, 540) && minutes < at(sch.end_hour, 1020);
}

// ---- stops -------------------------------------------------------------------------

const STOP_WORDS = /^\s*(stop|unsubscribe|remove( me)?|berhenti|tidak berminat|not interested|please remove|no thanks?)\b/i;

/** A lead (or a colleague at their domain) wrote to one of our mailboxes: their sequence stops. */
async function stopAnswered(): Promise<number> {
  const out = await db.sql<{ id: string; campaign_id: string; email: string; body: string | null; campaign_name: string | null }>(
    `with hit as (
       select l.id, (select i.body_text from email_marketing_inbox i
                      where i.inbound and (lower(i.email) = lower(l.email) or lower(i.lead_email) = lower(l.email)) and i.received_at > l.created_at
                      order by i.received_at desc limit 1) as body
         from email_campaign_lead l where l.status in ('NOT_STARTED', 'INPROGRESS', 'PAUSED'))
     update email_campaign_lead l set status = 'STOPPED', stop_reason = 'replied', next_at = null, updated_at = now()
       from hit where hit.id = l.id and hit.body is not null
     returning l.id::text, l.campaign_id::text, l.email, hit.body, (select name from email_campaign c where c.id = l.campaign_id) as campaign_name`).catch(() => ({ rows: [] as any[] }));
  for (const r of out.rows) {
    const unsub = STOP_WORDS.test(r.body ?? '');
    if (unsub) await db.sql(`update email_campaign_lead set stop_reason = 'unsubscribed' where id = $1`, [r.id]).catch(() => {});
    await recordEvent('EMAIL_REPLY', Number(r.campaign_id), r.campaign_name, r.email, { reply_message: { text: (r.body ?? '').slice(0, 1500) } }).catch(() => {});
    if (unsub) await recordEvent('LEAD_UNSUBSCRIBED', Number(r.campaign_id), r.campaign_name, r.email, {}).catch(() => {});
  }
  return out.rows.length;
}

let lastBounceCheck = 0;
/** Delivery-failure mails in our mailboxes: the leads they name are marked bounced. */
async function checkBounces(): Promise<void> {
  lastBounceCheck = Date.now();
  const since = new Date(Date.now() - 3 * 86_400_000);
  for (const login of mailbox.logins()) {
    const found = await mailbox.bounces(login, since).catch(() => [] as mailbox.Bounce[]);
    for (const b of found) {
      const key = b.message_id || `${login.email}|${b.at}`;
      const fresh = await db.sql(`insert into email_campaign_bounce (message_id, failed) values ($1, $2) on conflict do nothing returning message_id`, [key, b.failed]);
      if (!fresh.rowCount || !b.failed.length) continue;
      const leads = await db.sql<LeadRec & { campaign_name: string }>(
        `select l.*, c.name as campaign_name from email_campaign_lead l join email_campaign c on c.id = l.campaign_id where lower(l.email) = any($1) and l.sent_count > 0`, [b.failed]);
      for (const l of leads.rows) await markBounced(l, l.campaign_name, `delivery failure mail in ${login.email}`);
    }
  }
}

// ---- the loop ----------------------------------------------------------------------

export const state = { running: false, last_tick: null as string | null, last_sent: 0, last_error: null as string | null, sent_since_start: 0 };

export async function tick(): Promise<typeof state> {
  if (state.running || !db.configured()) return state;
  state.running = true;
  try {
    await Promise.all([ready(), secrets.load()]);
    await importSmartlead().catch((err: Error) => console.warn('[email-sender] import: ' + err.message));
    await stopAnswered();
    if (Date.now() - lastBounceCheck > 15 * 60_000) await checkBounces().catch((err: Error) => console.warn('[email-sender] bounces: ' + err.message));
    const logins = mailbox.logins();
    let sent = 0;
    if (logins.length) {
      const settings = await getSettings();
      const today = await sentToday();
      const camps = (await db.sql<CampaignRec>(`select id::text, name, status, steps, schedule, mailboxes, created_at, imported_from::text, note from email_campaign where status = 'ACTIVE' order by id`)).rows;
      for (const c of camps) {
        if (!inSchedule(c.schedule) || !(c.steps ?? []).length) continue;
        const sch = c.schedule ?? DEFAULT_SCHEDULE;
        const gapMs = Math.max(1, sch.min_gap_minutes || 10) * 60_000;
        const boxes = logins.filter((l) => !c.mailboxes?.length || c.mailboxes.includes(l.email));
        if (!boxes.length) continue;
        const room = (b: string) => { const t = today.get(b) ?? { n: 0, last: 0 }; return t.n < settings.per_mailbox_per_day && Date.now() - t.last >= gapMs; };
        const startedToday = Number((await db.sql<{ n: string }>(
          `select count(*)::text as n from email_campaign_lead where campaign_id = $1 and first_sent_at >= (date_trunc('day', now() at time zone 'Asia/Kuala_Lumpur') at time zone 'Asia/Kuala_Lumpur')`, [c.id])).rows[0]?.n ?? 0);
        const newRoom = Math.max(0, (sch.max_new_per_day || DEFAULT_SCHEDULE.max_new_per_day) - startedToday);
        const due = (await db.sql<LeadRec>(
          `(select * from email_campaign_lead where campaign_id = $1 and status = 'INPROGRESS' and (next_at is null or next_at <= now()) order by next_at nulls first limit 100)
           union all
           (select * from email_campaign_lead where campaign_id = $1 and status = 'NOT_STARTED' and (next_at is null or next_at <= now()) order by id limit $2)`, [c.id, newRoom])).rows;
        for (const l of due) {
          const own = l.mailbox ? boxes.find((b) => b.email === l.mailbox) : undefined;
          // A follow-up waits for its own mailbox; a lead whose mailbox is not saved here (or a new lead) takes the least used one.
          const login = own ? (room(own.email) ? own : undefined)
            : boxes.filter((b) => room(b.email)).sort((a, b) => (today.get(a.email)?.n ?? 0) - (today.get(b.email)?.n ?? 0))[0];
          if (!login) continue;
          const r = await sendStep(c, l, login).catch((err: Error) => { console.warn(`[email-sender] ${l.email}: ${err.message}`); return 'failed' as const; });
          const t = today.get(login.email) ?? { n: 0, last: 0 };
          today.set(login.email, { n: t.n + (r === 'sent' ? 1 : 0), last: Date.now() });
          if (r === 'sent') sent++;
        }
      }
    }
    Object.assign(state, { last_tick: new Date().toISOString(), last_sent: sent, last_error: null, sent_since_start: state.sent_since_start + sent });
  } catch (err) {
    state.last_error = (err as Error).message;
    console.warn('[email-sender] ' + state.last_error);
  } finally {
    state.running = false;
  }
  return state;
}

export function start(): void {
  setTimeout(() => void tick(), 45_000);
  setInterval(() => void tick(), 2 * 60_000);
}

// ---- carrying the Smartlead campaigns over ---------------------------------------------

interface SentEvent { email: string; seq: number; at: string; from: string | null; subject: string | null; body: string; message_id: string | null; to_name: string | null; status: string | null; name: string | null }

/** The part of a sent body above Smartlead's signature (it sits under an empty paragraph). */
export const withoutSignature = (html: string) => html.split(/<p>\s*<\/p>/i)[0].trim();

/**
 * One step's text with this lead's own values turned back into fields: the company name
 * into {{company_name}}, the greeting name into {{first_name}}.
 */
export function templatize(body: string, company: string | null): { body: string; greeting: string | null } {
  let out = withoutSignature(body);
  let greeting: string | null = null;
  const g = /^<p>(Hi|Dear|Hello)\s+([^,<]{1,60}),<\/p>/i.exec(out);
  if (g) { greeting = g[2].trim(); out = out.replace(g[0], `<p>${g[1]} {{first_name}},</p>`); }
  const name = (company ?? '').trim();
  if (name.length >= 3) for (const form of [...new Set([name, escHtml(name)])]) out = out.split(form).join('{{company_name}}');
  return { body: out, greeting };
}

const mode = (xs: string[]) => {
  const n = new Map<string, number>();
  for (const x of xs) n.set(x, (n.get(x) ?? 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1])[0] ?? null;
};

let imported = false;
/** Rebuilds every Smartlead campaign the hub saw sending, once. */
export async function importSmartlead(): Promise<Array<{ from: number; id: number; name: string; steps: number; leads: number; note: string }>> {
  if (imported) return [];
  await ready();
  const ids = (await db.sql<{ id: string }>(
    `select distinct e.campaign_id::text as id from email_marketing_event e
      where e.event_type = 'EMAIL_SENT' and e.campaign_id > 100000 and coalesce(e.payload->>'source', '') <> 'hub sender'
        and not exists (select 1 from email_campaign c where c.imported_from = e.campaign_id)`)).rows.map((r) => Number(r.id));
  const done = [];
  for (const old of ids) done.push(await importOne(old));
  imported = true;
  return done;
}

async function importOne(old: number) {
  const events: SentEvent[] = (await db.sql<{ email: string; payload: any; at: string }>(
    `select lower(email) as email, payload, at from email_marketing_event where event_type = 'EMAIL_SENT' and campaign_id = $1 order by at`, [old])).rows.map((r) => ({
    email: r.email, seq: Number(r.payload?.sequence_number) || 1, at: new Date(r.payload?.time_sent || r.at).toISOString(),
    from: r.payload?.from_email ? String(r.payload.from_email).toLowerCase() : null, subject: r.payload?.subject ?? null,
    body: String(r.payload?.sent_message_body || r.payload?.custom_email_message || ''), message_id: r.payload?.message_id ?? null,
    to_name: r.payload?.to_name ?? null, status: r.payload?.campaign_status ?? null, name: r.payload?.campaign_name ?? null,
  }));
  const leads = (await db.sql<{ email: string; company_id: string | null; company: string | null; pushed_at: string; replied_at: string | null; bounced_at: string | null; unsubscribed_at: string | null; category: string | null; campaign_name: string | null; last_event: string | null }>(
    `select lower(l.email) as email, l.company_id::text, c.name as company, l.pushed_at, l.replied_at, l.bounced_at, l.unsubscribed_at, l.category, l.campaign_name, l.last_event
       from email_marketing_lead l left join company_data c on c.id = l.company_id where l.campaign_id = $1`, [old])).rows;
  const company = new Map(leads.map((l) => [l.email, l.company ? mailName(l.company) : null]));
  const name = events[events.length - 1]?.name || leads[0]?.campaign_name || `Campaign ${old}`;
  const notes: string[] = [];

  // Steps: the most common text of each step once the lead's own values are fields again.
  const steps: Step[] = [];
  const greetings = new Map<string, string>();
  const maxSeq = Math.max(0, ...events.map((e) => e.seq));
  for (let n = 1; n <= maxSeq; n++) {
    const sample = events.filter((e) => e.seq === n && e.body);
    if (!sample.length) { notes.push(`no copy of email ${n} was saved, so the campaign stops before it`); break; }
    const bodies = sample.map((e) => { const t = templatize(e.body, company.get(e.email) ?? null); if (n === 1 && t.greeting) greetings.set(e.email, t.greeting); return t.body; });
    const best = mode(bodies)!;
    if (best[1] < bodies.length) notes.push(`email ${n}: ${best[1]} of ${bodies.length} saved copies matched the text kept`);
    const subjects = sample.map((e) => { const c = company.get(e.email); return n === 1 && c ? String(e.subject ?? '').split(c).join('{{company_name}}') : ''; });
    // Days between this step and the one before, for the same lead.
    let delay = 0;
    if (n > 1) {
      const gaps = sample.map((e) => { const prev = events.find((p) => p.email === e.email && p.seq === n - 1); return prev ? (Date.parse(e.at) - Date.parse(prev.at)) / 86_400_000 : NaN; }).filter((x) => x > 0).sort((a, b) => a - b);
      delay = gaps.length ? Math.max(1, Math.round(gaps[Math.floor(gaps.length / 2)])) : 3;
    }
    steps.push({ subject: n === 1 ? mode(subjects)![0] : '', body: best[0], delay_days: delay });
  }
  await secrets.load();
  const saved = new Set(mailbox.logins().map((l) => l.email));
  const boxes = [...new Set(events.map((e) => e.from).filter((f): f is string => Boolean(f) && saved.has(f!)))];
  if (events.some((e) => e.from && !saved.has(e.from))) notes.push(`sent from ${[...new Set(events.map((e) => e.from).filter((f) => f && !saved.has(f)))].join(', ')} in Smartlead, not saved on /workers: its leads go on from the saved mailboxes`);
  const lastStatus = String(events[events.length - 1]?.status ?? 'ACTIVE').toUpperCase();
  const status = ['ACTIVE', 'COMPLETED', 'START', 'STARTED'].includes(lastStatus) ? 'ACTIVE' : 'PAUSED';
  const created = await db.sql<{ id: string }>(
    `insert into email_campaign (name, status, steps, schedule, mailboxes, imported_from, note) values ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7)
     on conflict (imported_from) do nothing returning id::text`,
    [name, steps.length ? status : 'PAUSED', JSON.stringify(steps), JSON.stringify(DEFAULT_SCHEDULE), boxes, old, ['Carried over from Smartlead.', ...notes].join(' ')]);
  if (!created.rows.length) return { from: old, id: 0, name, steps: 0, leads: 0, note: 'already carried over' };
  const id = Number(created.rows[0].id);

  // Leads: where each one got to.
  const em = await import('./email-marketing.ts');
  const pool = new Map((await em.leads({}).catch(() => ({ all: [] as any[] }))).all.map((x: any) => [String(x.email).toLowerCase(), x]));
  const toSmartlead = em.toSmartlead;
  let count = 0;
  for (const l of leads) {
    const mine = events.filter((e) => e.email === l.email).sort((a, b) => a.seq - b.seq || a.at.localeCompare(b.at));
    const last = mine[mine.length - 1];
    const first = mine.find((e) => e.seq === 1) ?? mine[0];
    const base = pool.get(l.email) ? toSmartlead(pool.get(l.email)) : { email: l.email, company_name: company.get(l.email) ?? '', custom_fields: {} as Record<string, string> };
    const toName = (first?.to_name ?? '').trim().split(/\s+/);
    const firstName = greetings.get(l.email) ?? base.first_name ?? (toName[0] || null);
    let status = 'NOT_STARTED', reason: string | null = null, next: string | null = null, note: string | null = null;
    if (l.bounced_at) { status = 'STOPPED'; reason = 'bounced'; }
    else if (l.unsubscribed_at) { status = 'STOPPED'; reason = 'unsubscribed'; }
    else if (l.replied_at) { status = 'STOPPED'; reason = 'replied'; }
    else if (/do not contact/i.test(l.category ?? '')) { status = 'STOPPED'; reason = 'do not contact'; }
    else if (last && last.seq >= steps.length) status = 'COMPLETED';
    else if (last) { status = 'INPROGRESS'; next = new Date(Date.parse(last.at) + Math.max(1, steps[last.seq]?.delay_days ?? 3) * 86_400_000).toISOString(); }
    // Smartlead reported something for them (an open) but no send was saved: which email they had is not known, so none is sent again.
    else if (l.last_event) { status = 'STOPPED'; reason = 'progress unknown'; note = `Smartlead reported ${l.last_event} but no send was saved, so which email they had is not known; not sent again.`; }
    await db.sql(
      `insert into email_campaign_lead (campaign_id, email, first_name, last_name, company_name, custom, status, next_step, next_at, mailbox, thread_id, last_message_id, subject,
                                        stop_reason, sent_count, first_sent_at, last_sent_at, note, created_at)
       values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::timestamptz, $10, $11, $12, $13, $14, $15, $16::timestamptz, $17::timestamptz, $18, $19::timestamptz)
       on conflict (campaign_id, email) do nothing`,
      [id, l.email, firstName, base.last_name ?? null, base.company_name || company.get(l.email) || null, JSON.stringify(base.custom_fields ?? {}), status,
        (last?.seq ?? 0) + 1, next, last?.from ?? null, first?.message_id ?? null, last?.message_id ?? null, first?.subject ?? null,
        reason, mine.length, first?.at ?? null, last?.at ?? null, note, l.pushed_at]);
    count++;
  }
  // The hub's other tables follow the campaign to its new id.
  for (const t of ['email_marketing_lead', 'email_marketing_inbox', 'email_marketing_draft', 'email_marketing_event']) {
    await db.sql(`update ${t} set campaign_id = $2 where campaign_id = $1`, [old, id]).catch((err: Error) => notes.push(`${t}: ${err.message}`));
  }
  await db.sql(`update email_marketing_lead set campaign_name = $2 where campaign_id = $1`, [id, name]).catch(() => {});
  // The autopilot fed the old campaign: it feeds the new one.
  await db.sql(`update email_marketing_setting set value = jsonb_set(value, '{campaign_id}', to_jsonb($2::bigint)) where key = 'autopilot' and (value->>'campaign_id')::bigint = $1`, [old, id]).catch(() => {});
  await db.sql(`update email_autopilot_run set campaign_id = $2 where campaign_id = $1`, [old, id]).catch(() => {});
  db.invalidateSwr('emailMarketing:campaigns');
  db.invalidateSwr('emailReplies:conversations');
  console.log(`[email-sender] carried Smartlead campaign ${old} over as ${id} "${name}": ${steps.length} steps, ${count} leads. ${notes.join(' ')}`);
  return { from: old, id, name, steps: steps.length, leads: count, note: notes.join(' ') };
}
