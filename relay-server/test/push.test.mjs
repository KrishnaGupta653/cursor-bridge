import test from 'node:test';
import assert from 'node:assert/strict';
import webpush from 'web-push';
import { noticeFor, validSubscription, notifyIfAway, vapid, AWAY_AFTER_MS } from '../.test-dist/lib/push.js';

const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', auth: 'tBHItJI5svbpez7KI4CCXg' } };

test('only replies make notifications, worded by where they came from', () => {
  assert.equal(noticeFor({ type: 'chat_delta', data: {} }), null);
  assert.equal(noticeFor({ type: 'chat_response', data: { source: 'cli', stopped: true } }), null);
  assert.equal(noticeFor({ type: 'chat_response', data: { source: 'cli', chatId: 'c1', success: true } }).title, 'CLI chat replied');
  assert.match(noticeFor({ type: 'chat_response', data: { source: 'cli', success: false, error: 'boom' } }).body, /boom/);
  const agent = noticeFor({ type: 'chat_response', data: { chatId: 'a1', text: `Done.\n\n${'x'.repeat(400)}` } });
  assert.equal(agent.title, 'Agent replied');
  assert.equal(agent.tag, 'a1');
  assert.ok(agent.body.length <= 160 && agent.body.startsWith('Done. x'));
});

test('subscriptions must be https with both keys', () => {
  assert.deepEqual(validSubscription(sub), sub);
  assert.equal(validSubscription({ ...sub, endpoint: 'http://push.example/x' }), null);
  assert.equal(validSubscription({ ...sub, endpoint: 'https://x/' + 'a'.repeat(2000) }), null);
  assert.equal(validSubscription({ endpoint: sub.endpoint, keys: { p256dh: 'not base64!' , auth: 'a' } }), null);
  assert.equal(validSubscription(null), null);
});

function deps(over = {}) {
  const calls = { sent: [], removed: 0 };
  return {
    calls,
    deps: {
      get: async () => ({ subscription: sub, away: false }),
      seen: async () => [0],
      remove: async () => { calls.removed++; },
      send: async (s, payload) => { calls.sent.push(JSON.parse(payload)); },
      now: () => 1_000_000,
      enabled: () => true,
      ...over,
    },
  };
}
const reply = { type: 'chat_response', data: { chatId: 'a1', text: 'hi' } };

test('pushes only when the app is away', async () => {
  let d = deps({ seen: async () => [1_000_000 - 5_000] });
  assert.equal(await notifyIfAway('S', 'd', reply, d.deps), false, 'polled 5 s ago: app is open');
  d = deps({ seen: async () => [1_000_000 - 5_000], get: async () => ({ subscription: sub, away: true }) });
  assert.equal(await notifyIfAway('S', 'd', reply, d.deps), true, 'said it went to the background');
  d = deps({ seen: async () => [1_000_000 - AWAY_AFTER_MS - 1] });
  assert.equal(await notifyIfAway('S', 'd', reply, d.deps), true, 'stopped polling');
  assert.equal(d.calls.sent[0].body, 'hi');
  d = deps({ get: async () => null });
  assert.equal(await notifyIfAway('S', 'd', reply, d.deps), false, 'never subscribed');
  d = deps({ enabled: () => false });
  assert.equal(await notifyIfAway('S', 'd', reply, d.deps), false, 'push off on this relay');
});

test('a gone subscription is dropped and nothing throws', async () => {
  let d = deps({ send: async () => { throw Object.assign(new Error('gone'), { statusCode: 410 }); } });
  assert.equal(await notifyIfAway('S', 'd', reply, d.deps), false);
  assert.equal(d.calls.removed, 1);
  d = deps({ get: async () => { throw new Error('redis down'); } });
  assert.equal(await notifyIfAway('S', 'd', reply, d.deps), false);
});

test('VAPID keys from the environment sign an encrypted request', () => {
  assert.equal(vapid({}), null);
  const keys = webpush.generateVAPIDKeys();
  const v = vapid({ VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey });
  const req = webpush.generateRequestDetails(sub, '{"title":"t"}', { vapidDetails: { subject: v.subject, publicKey: v.publicKey, privateKey: v.privateKey } });
  assert.equal(req.headers['Content-Encoding'], 'aes128gcm');
  assert.match(req.headers.Authorization, /^vapid t=.+, k=/);
  assert.ok(!req.body.toString().includes('"title"'), 'payload is encrypted');
});
