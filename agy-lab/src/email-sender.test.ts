import test from 'node:test';
import assert from 'node:assert/strict';
import { compose, inSchedule, isHardBounce, mailboxId, personName, signatureHtml, templatize, withoutSignature } from './email-sender.ts';
import { mailbox } from './core/index.ts';

test('a mailbox writes as its person and signs like Smartlead did', () => {
  assert.equal(personName('cheryl.ng@eternalgy.digital'), 'Cheryl Ng');
  assert.equal(signatureHtml('grace.teoh@eternalgy.org'), 'Grace Teoh<br>Eternalgy');
  assert.equal(mailboxId('a@b.com'), mailboxId('A@B.com'));
});

test('a Smartlead copy turns back into a template: signature off, greeting and company as fields', () => {
  const sent = '<p>Hi Datuk Sia,</p><p>The bill at Nestlin Malaysia is yours. Send the bill for Nestlin Malaysia.</p><p></p> Jasmine Goh<br>Eternalgy';
  assert.equal(withoutSignature(sent), '<p>Hi Datuk Sia,</p><p>The bill at Nestlin Malaysia is yours. Send the bill for Nestlin Malaysia.</p>');
  const t = templatize(sent, 'Nestlin Malaysia');
  assert.equal(t.greeting, 'Datuk Sia');
  assert.equal(t.body, '<p>Hi {{first_name}},</p><p>The bill at {{company_name}} is yours. Send the bill for {{company_name}}.</p>');
  assert.equal(templatize('<p>Hi,</p><p>A &amp; B Sdn Bhd pays TNB.</p>', 'A & B Sdn Bhd').body, '<p>Hi,</p><p>{{company_name}} pays TNB.</p>');
});

test('the schedule: weekdays 09:00 to 17:00 KL by default', () => {
  assert.equal(inSchedule(null, new Date('2026-11-30T01:00:00Z')), true, 'Mon 09:00 KL');
  assert.equal(inSchedule(null, new Date('2026-11-30T00:59:00Z')), false, 'Mon 08:59 KL');
  assert.equal(inSchedule(null, new Date('2026-11-30T09:00:00Z')), false, 'Mon 17:00 KL');
  assert.equal(inSchedule(null, new Date('2026-11-29T03:00:00Z')), false, 'Sunday');
  assert.equal(inSchedule({ timezone: 'Nowhere/Bad', days: [1], start_hour: '09:00', end_hour: '17:00', min_gap_minutes: 10, max_new_per_day: 5 }, new Date('2026-11-30T03:00:00Z')), true, 'a bad time zone falls back to KL');
});

test('a hard bounce is the address refused; a busy server or a bad login is not', () => {
  assert.equal(isHardBounce({ responseCode: 550, response: '550 5.1.1 The email account that you tried to reach does not exist.' }), true);
  assert.equal(isHardBounce({ responseCode: 421, response: '421 4.7.0 Try again later' }), false);
  assert.equal(isHardBounce({ responseCode: 535, response: '535 5.7.8 Username and Password not accepted' }), false);
});

test('a delivery-failure mail names the address that failed', () => {
  const raw = 'From: Mail Delivery Subsystem <mailer-daemon@googlemail.com>\r\nX-Failed-Recipients: nobody@acme.com.my\r\n\r\n--x\r\nFinal-Recipient: rfc822; Other@Acme.com.my\r\nAction: failed\r\n';
  assert.deepEqual(mailbox.failedRecipients(raw).sort(), ['nobody@acme.com.my', 'other@acme.com.my']);
});

test('compose: fields filled and escaped, follow-up is Re: in the thread, the mailbox signs, no name reads "Hi,"', async () => {
  const c = { steps: [
    { subject: 'The TNB bill at {{company_name}}', body: '<p>Hi {{first_name}},</p><p>{{company_name}} pays TNB.</p>', delay_days: 0 },
    { subject: '', body: '<p>Hi {{first_name}},</p><p>One more point.</p>', delay_days: 3 },
  ] };
  const lead = { email: 'x@acme.my', first_name: null, last_name: null, company_name: 'A & B Sdn Bhd', custom: {}, subject: null };
  const one = await compose(c, lead, 1, 'cheryl.ng@eternalgy.digital');
  assert.equal(one!.subject, 'The TNB bill at A & B Sdn Bhd');
  assert.match(one!.html, /^<p>Hi,<\/p><p>A &amp; B Sdn Bhd pays TNB\.<\/p><p><\/p>Cheryl Ng<br>Eternalgy$/);
  const two = await compose(c, { ...lead, first_name: 'Tom', subject: 'The TNB bill at A & B Sdn Bhd' }, 2, 'cheryl.ng@eternalgy.digital');
  assert.equal(two!.subject, 'Re: The TNB bill at A & B Sdn Bhd');
  assert.match(two!.html, /^<p>Hi Tom,<\/p>/);
  assert.equal(await compose(c, lead, 3, 'cheryl.ng@eternalgy.digital'), null);
});
