import test from 'node:test';
import assert from 'node:assert/strict';
import { isWarmup } from './email-mail.ts';

test('All mail marks warm-up mail: the .wm partners and our own mailboxes writing to each other', () => {
  const ours = new Set(['michelle.tan@eternalgy.asia']);
  assert.equal(isWarmup('daniel.ong.wm@eternalgy.me', ours), true);
  assert.equal(isWarmup('michelle.tan@eternalgy.asia', ours), true);
  assert.equal(isWarmup('chewtc@cpe-builders.com', ours), false);
  assert.equal(isWarmup(null, ours), false);
});
