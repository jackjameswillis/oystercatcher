import test from 'node:test';
import assert from 'node:assert/strict';
import { notifySendArgs } from '../src/helpers/notify.mjs';

test('notifySendArgs builds notify-send args with app, icon, ttl and body', () => {
  const args = notifySendArgs({
    title: 'Oystercatcher',
    body: 'Hello there',
    ttl: 8000,
    iconPath: '/app/bird.png',
  });
  assert.deepEqual(args, [
    '-a', 'Oystercatcher',
    '-i', '/app/bird.png',
    '-u', 'normal',
    '-t', '8000',
    '-p',
    'Oystercatcher', 'Hello there',
  ]);
});

test('notifySendArgs replaces an existing notification id when given', () => {
  const args = notifySendArgs({ title: 'T', body: 'B', ttl: 4000, replaceId: '12' });
  assert.ok(args.includes('-r'));
  assert.equal(args[args.indexOf('-r') + 1], '12');
  assert.equal(args.at(-2), 'T');
  assert.equal(args.at(-1), 'B');
});

test('notifySendArgs never uses critical urgency (it ignores expiry) and omits ttl<=0', () => {
  const args = notifySendArgs({ title: 'No speech detected', body: 'Nothing was transcribed.', ttl: 0 });
  assert.equal(args[args.indexOf('-u') + 1], 'normal');
  assert.equal(args.includes('-t'), false);
  assert.equal(args.includes('-i'), false);
  assert.equal(args.includes('-r'), false);
});
