import test from 'node:test';
import assert from 'node:assert/strict';
import { mailbox } from './core/index.ts';
import { normId, sameSite } from './email-inbox.ts';

test('a contact-form answer is matched by the website: same host, or one inside the other', () => {
  assert.equal(sameSite('komasi.com', 'www.komasi.com'), true);
  assert.equal(sameSite('mail.acme.com.my', 'acme.com.my'), true);
  assert.equal(sameSite('acme.com.my', 'shop.acme.com.my'), true);
  assert.equal(sameSite('notacme.com.my', 'acme.com.my'), false);
  assert.equal(sameSite('acme.com', ''), false);
});

test('mailbox logins: one per line, Google app password pasted in groups, hosts optional', () => {
  const list = mailbox.parseLogins([
    '# the Smartlead sender',
    'Eternalgy@atap.solar abcd efgh ijkl mnop',
    '',
    'nurul@eternalgy.me my long pass imap=imap.hostinger.com smtp=smtp.hostinger.com:587',
    'not-an-address secret',
    'lonely@example.com',
  ].join('\n'));
  assert.deepEqual(list, [
    { email: 'eternalgy@atap.solar', pass: 'abcdefghijklmnop', imap: null, smtp: null },
    { email: 'nurul@eternalgy.me', pass: 'my long pass', imap: { host: 'imap.hostinger.com', port: 993 }, smtp: { host: 'smtp.hostinger.com', port: 587 } },
  ]);
});

test('mailbox servers: Gmail addresses need no lookup, named hosts win', async () => {
  const s = await mailbox.servers({ email: 'a@gmail.com', pass: 'x', imap: null, smtp: null });
  assert.deepEqual(s, { imap: { host: 'imap.gmail.com', port: 993 }, smtp: { host: 'smtp.gmail.com', port: 465 } });
  const own = await mailbox.servers({ email: 'a@x.test', pass: 'x', imap: { host: 'i.x.test', port: 143 }, smtp: { host: 's.x.test', port: 25 } });
  assert.deepEqual(own, { imap: { host: 'i.x.test', port: 143 }, smtp: { host: 's.x.test', port: 25 } });
});

test('message ids compare without brackets or case', () => {
  assert.equal(normId(' <X@Y> '), 'x@y');
});
