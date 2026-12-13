import test from 'node:test';
import assert from 'node:assert/strict';
import { longPoll, waitForWake, wakeChannel } from '../.test-dist/lib/long-poll.js';

/** A fake Upstash subscribe endpoint: `push` sends an SSE line, `end` closes the stream. */
function fakeUpstash({ status = 200 } = {}) {
  const calls = [];
  let controller;
  const enc = new TextEncoder();
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const body = new ReadableStream({ start(c) { controller = c; } });
    init.signal.addEventListener('abort', () => { try { controller.error(new DOMException('aborted', 'AbortError')); } catch {} });
    return new Response(status === 200 ? body : 'nope', { status });
  };
  const ready = () => new Promise((r) => { const t = setInterval(() => { if (controller) { clearInterval(t); r(); } }, 1); });
  return {
    fetch, calls,
    push: async (line) => { await ready(); controller.enqueue(enc.encode(`data: ${line}\n\n`)); },
    end: async () => { await ready(); controller.close(); },
  };
}
const opts = (upstash, extra = {}) => ({ url: 'https://db.upstash.io/', token: 't', channel: 'wake:q', waitMs: 2000,
  onSubscribed: async () => false, fetch: upstash.fetch, ...extra });

test('subscribes with the token to the wake channel and wakes on a publish', async () => {
  const upstash = fakeUpstash();
  const outcome = waitForWake(opts(upstash));
  await upstash.push('subscribe,wake:q,1');
  await upstash.push('message,wake:q,1');
  assert.equal(await outcome, 'message');
  assert.equal(upstash.calls[0].url, 'https://db.upstash.io/subscribe/wake:q');
  assert.equal(upstash.calls[0].init.headers.Authorization, 'Bearer t');
  assert.equal(upstash.calls[0].init.signal.aborted, true, 'the subscription is closed afterwards');
  assert.equal(wakeChannel('messages:S:mobile2pc'), 'wake:messages:S:mobile2pc');
});

test('checks the queue once subscribed, so a send just before is not missed', async () => {
  const upstash = fakeUpstash();
  let checked = 0;
  const outcome = waitForWake(opts(upstash, { onSubscribed: async () => ++checked > 0 }));
  await upstash.push('subscribe,wake:q,1');
  assert.equal(await outcome, 'ready');
  assert.equal(checked, 1);
});

test('times out, fails, closes and aborts', async () => {
  let upstash = fakeUpstash();
  let outcome = waitForWake(opts(upstash, { waitMs: 30 }));
  await upstash.push('subscribe,wake:q,1');
  assert.equal(await outcome, 'timeout');

  assert.equal(await waitForWake(opts(fakeUpstash({ status: 401 }))), 'failed');
  assert.equal(await waitForWake(opts(fakeUpstash(), { subscribeTimeoutMs: 20 })), 'failed', 'never subscribed');

  upstash = fakeUpstash();
  outcome = waitForWake(opts(upstash));
  await upstash.push('subscribe,wake:q,1');
  await upstash.end();
  assert.equal(await outcome, 'closed');

  const gone = new AbortController();
  upstash = fakeUpstash();
  outcome = waitForWake(opts(upstash, { signal: gone.signal }));
  await upstash.push('subscribe,wake:q,1');
  gone.abort();
  assert.equal(await outcome, 'aborted');
});

test('longPoll: returns at once with messages or without a wait, and takes again after a wake', async () => {
  const queue = [];
  const take = async () => queue.splice(0);
  const never = async () => { throw new Error('should not wait'); };

  queue.push('a');
  assert.deepEqual(await longPoll(take, 20000, never), { messages: ['a'], longPoll: true });
  assert.deepEqual(await longPoll(take, 0, never), { messages: [], longPoll: false });

  const woke = longPoll(take, 20000, async () => { queue.push('b'); setTimeout(() => queue.push('b2'), 20); return 'message'; }, 60);
  assert.deepEqual(await woke, { messages: ['b', 'b2'], longPoll: true }, 'a burst of sends goes in one answer');

  const found = await longPoll(take, 20000, async (onSubscribed) => { queue.push('c'); return (await onSubscribed()) ? 'ready' : 'timeout'; });
  assert.deepEqual(found, { messages: ['c'], longPoll: true });
});

test('longPoll: a failed wait tells the client to slow down; a gone client takes nothing', async () => {
  const queue = [];
  let takes = 0;
  const take = async () => { takes++; return queue.splice(0); };
  assert.deepEqual(await longPoll(take, 20000, async () => 'failed'), { messages: [], longPoll: false });
  assert.deepEqual(await longPoll(take, 20000, async () => 'closed'), { messages: [], longPoll: false });
  takes = 0;
  queue.push('kept');
  const gone = await longPoll(async () => (takes++ ? queue.splice(0) : []), 20000, async () => 'aborted');
  assert.deepEqual(gone, { messages: [], longPoll: false });
  assert.deepEqual(queue, ['kept']);
});
