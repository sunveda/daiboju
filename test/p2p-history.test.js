import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test } from 'node:test';
import { startP2P } from '../worker/p2p.mjs';

const message = (id, code = 551) => ({ id, code, time: '2026/11/29 12:00:00.000' });
const timed = (id, seconds) => ({ ...message(id), time: '2026/11/29 12:00:' + seconds });

function listener(t, responses) {
  const delivered = [];
  const socket = new EventTarget();
  let tick;
  let requests = 0;
  t.mock.method(globalThis, 'WebSocket', function () { return socket; });
  t.mock.method(globalThis, 'setInterval', (callback) => { tick = callback; });
  t.mock.method(globalThis, 'fetch', async () => {
    const response = responses[requests++];
    assert.ok(response, 'unexpected history request');
    return typeof response === 'function' ? response() : response;
  });
  const state = startP2P((msg) => delivered.push(msg.id));
  return { delivered, socket, state, poll: () => tick(), requests: () => requests };
}

test('a failed startup read cannot release the old history as new alerts', async (t) => {
  const old = message('old');
  const fresh = message('fresh', 552);
  const run = listener(t, [
    Response.json([], { status: 503 }),
    Response.json({ error: 'unavailable' }),
    Response.json([old]),
    Response.json([fresh, old]),
    Response.json([fresh, old]),
  ]);
  await nextTurn();
  await run.poll();
  await run.poll();
  assert.deepEqual(run.delivered, []);
  await run.poll();
  await run.poll();
  assert.deepEqual(run.delivered, ['fresh']);
});

test('a live ID anchors recovery when history first returns after startup', async (t) => {
  const old = message('old');
  const live = message('live', 556);
  const gap = message('gap', 552);
  const run = listener(t, [
    () => { throw new Error('history unavailable'); },
    Response.json([gap, live, old]),
    Response.json([gap, live, old]),
  ]);
  await nextTurn();
  run.socket.dispatchEvent(new Event('open'));
  run.socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(live) }));
  assert.deepEqual(run.delivered, ['live']);
  await run.poll();
  assert.deepEqual(run.delivered, ['live', 'gap']);
  assert.ok(run.state.seen.has(old.id));
  run.socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(gap) }));
  await run.poll();
  assert.deepEqual(run.delivered, ['live', 'gap']);
  assert.equal(run.requests(), 2, 'a connected socket with a baseline needs no fallback poll');
});

test('recovery waits for one valid history response while live frames keep flowing', async (t) => {
  const live = message('live');
  const newer = message('newer', 552);
  let release;
  const run = listener(t, [
    Response.json([], { status: 500 }),
    Response.json([message('old'), null]),
    () => new Promise((resolve) => { release = resolve; }),
  ]);
  await nextTurn();
  run.socket.dispatchEvent(new Event('open'));
  await run.poll();
  const pending = run.poll();
  await run.poll();
  assert.equal(run.requests(), 3);
  run.socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(live) }));
  release(Response.json([newer, live, message('earlier')]));
  await pending;
  assert.deepEqual(run.delivered, ['live', 'newer']);
});

test('without a matching live ID only later provider receipt times pass', async (t) => {
  const historical = timed('historical', '01.2');
  const live = timed('socket-only', '01.200');
  const run = listener(t, [
    Response.json({}, { status: 503 }),
    Response.json([historical, message('unrelated', 555)]),
    Response.json([timed('new', '02'), historical]),
  ]);
  await nextTurn();
  run.socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(live) }));
  await run.poll();
  assert.deepEqual(run.delivered, ['socket-only']);
  assert.equal(run.state.seen.has('unrelated'), false);
  await run.poll();
  assert.deepEqual(run.delivered, ['socket-only', 'new']);
});

test('late history cannot replay a pre-start report between snapshots', async (t) => {
  const old = timed('old', '01.20');
  const stale = timed('late-old', '02.001');
  const live = timed('live', '10.7');
  const fresh = timed('fresh', '11.001');
  const run = listener(t, [
    Response.json([], { status: 503 }),
    Response.json([old]),
    Response.json([fresh, live, stale, old]),
  ]);
  await nextTurn();
  run.socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(live) }));
  await run.poll();
  await run.poll();
  assert.deepEqual(run.delivered, ['live', 'fresh']);
});

test('a successful cold start stays quiet when its newest ID rotates off the page', async (t) => {
  const before = timed('before', '10.01');
  const last = timed('baseline', '10.100');
  const run = listener(t, [
    Response.json([last, before]),
    Response.json([timed('newer', '10.101'), timed('tie', '10.1'), timed('older', '09.9')]),
  ]);
  await nextTurn();
  assert.deepEqual(run.delivered, []);
  await run.poll();
  assert.deepEqual(run.delivered, ['newer']);
});

test('a malformed startup receipt time cannot disable fallback after the ID rotates out', async (t) => {
  const run = listener(t, [
    Response.json([{ ...message('broken'), time: '2026/02/31 12:00:00.000' }]),
    Response.json([timed('valid-baseline', '01')]),
    Response.json([timed('new', '02')]),
  ]);
  await nextTurn();
  await run.poll();
  await run.poll();
  assert.deepEqual(run.delivered, ['new']);
});

test('a live frame without a usable receipt time cannot pin the history window', async (t) => {
  const run = listener(t, [
    Response.json([], { status: 503 }),
    Response.json([timed('baseline', '01')]),
    Response.json([timed('new', '02')]),
  ]);
  await nextTurn();
  const live = { ...message('live'), time: 'unavailable' };
  run.socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(live) }));
  await run.poll();
  await run.poll();
  assert.deepEqual(run.delivered, ['live', 'new']);
});

test('empty and unrelated history cannot mark startup complete or replay old reports', async (t) => {
  const baseline = timed('baseline', '01');
  const run = listener(t, [
    Response.json([]),
    Response.json([message('unrelated', 999)]),
    Response.json([baseline, message('old')]),
    Response.json([timed('fresh', '02'), baseline]),
  ]);
  await nextTurn();
  await run.poll();
  await run.poll();
  assert.deepEqual(run.delivered, []);
  await run.poll();
  assert.deepEqual(run.delivered, ['fresh']);
});

test('a connected socket still recovers a missed entry after empty history', async (t) => {
  const live = timed('live', '05');
  const run = listener(t, [
    Response.json([]),
    Response.json([]),
    Response.json([timed('gap', '06'), live, timed('old', '01')]),
  ]);
  await nextTurn();
  run.socket.dispatchEvent(new Event('open'));
  run.socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(live) }));
  await run.poll();
  await run.poll();
  assert.deepEqual(run.delivered, ['live', 'gap']);
  assert.equal(run.requests(), 3);
  await run.poll();
  assert.equal(run.requests(), 3);
});

test('a late older record ahead of an overlapping ID stays silent', async (t) => {
  const baseline = timed('baseline', '10');
  const run = listener(t, [
    Response.json([baseline]),
    Response.json([timed('fresh', '11'), timed('late-old', '09'), timed('tie', '10'), baseline]),
  ]);
  await nextTurn();
  await run.poll();
  assert.deepEqual(run.delivered, ['tie', 'fresh']);
});

test('a non-string receipt time cannot establish the history baseline through coercion', async (t) => {
  const run = listener(t, [
    Response.json([{ ...message('malformed'), time: [message('old').time] }]),
    Response.json([timed('baseline', '01')]),
    Response.json([timed('fresh', '02')]),
  ]);
  await nextTurn();
  await run.poll();
  await run.poll();
  assert.deepEqual(run.delivered, ['fresh']);
});

test('health times continuous socket downtime across retries, independently of history', async (t) => {
  let now = 500;
  t.mock.method(performance, 'now', () => now);
  const run = listener(t, [Response.json([]), Response.json([message('private-id')])]);
  await nextTurn();
  now += 120000;
  assert.deepEqual(run.state.health(), {
    connected: false, lastMessageAt: 0, historyReady: false,
    disconnectedForMs: 120000, disconnectedOverTwoMinutes: false,
  });
  await run.poll();
  now++;
  assert.deepEqual(run.state.health(), {
    connected: false, lastMessageAt: 0, historyReady: true,
    disconnectedForMs: 120001, disconnectedOverTwoMinutes: true,
  });
  run.socket.dispatchEvent(new Event('open'));
  now += 150000;
  assert.equal(run.state.health().disconnectedForMs, 0);
  assert.equal(run.state.health().disconnectedOverTwoMinutes, false);
  t.mock.method(globalThis, 'setTimeout', () => {});
  run.socket.dispatchEvent(new Event('close'));
  now += 90000;
  run.socket.dispatchEvent(new Event('close'));
  now += 30001;
  assert.equal(run.state.health().disconnectedForMs, 120001);
  assert.equal(run.state.health().disconnectedOverTwoMinutes, true);
  run.socket.dispatchEvent(new Event('open'));
  assert.equal(run.state.health().disconnectedForMs, 0);
  assert.equal(run.state.health().disconnectedOverTwoMinutes, false);
  assert.deepEqual(run.delivered, []);
});

test('a live socket can still be waiting for a usable history snapshot', async (t) => {
  const run = listener(t, [Response.json([], { status: 503 }), Response.json([message('private-id')])]);
  await nextTurn();
  run.socket.dispatchEvent(new Event('open'));
  assert.equal(run.state.health().connected, true);
  assert.equal(run.state.health().historyReady, false);
  await run.poll();
  assert.equal(run.state.health().historyReady, true);
  assert.equal(JSON.stringify(run.state.health()).includes('private-id'), false);
});
