import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createListenerMonitor, deliverNotice, readListenerHealth } from '../worker/monitor.mjs';

test('reads both listener health formats and distinguishes a failed probe from a disconnected socket', async (t) => {
  const replies = [
    [Response.json({ ok: true, listener: { connected: true, lastMessageAt: 0 } }), 'connected'],
    [Response.json({ ok: true, connected: false }), 'disconnected'],
    [Response.json({ ok: true, listener: 'off' }), 'off'],
    [Response.json({ ok: true, listener: {}, connected: true }), 'unavailable'],
    [Response.json({ ok: false, connected: true }), 'unavailable'],
    [new Response('', { status: 503 }), 'unavailable'],
    [new Response('unreadable'), 'unavailable'],
  ];
  const probe = t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  for (const [response, expected] of replies) {
    probe.mock.mockImplementationOnce(async () => response);
    assert.equal((await readListenerHealth('https://health.invalid/health')).state, expected);
  }
  assert.equal((await readListenerHealth('https://health.invalid/health')).state, 'unavailable');
});

test('ignores transient disconnects and emits one outage and recovery per continuous incident', async () => {
  let time = 0, state = 'disconnected';
  const notices = [];
  const check = createListenerMonitor({ readHealth: async () => ({ state }), now: () => time,
    notify: async (notice) => { notices.push(notice); return true; } });
  await check();
  time = 120_000; await check();
  state = 'connected'; await check();
  assert.deepEqual(notices, []);
  state = 'unavailable'; await check();
  state = 'disconnected'; time += 120_001; await check();
  await check();
  state = 'connected'; await check(); await check();
  state = 'off'; await check(); time += 120_001; await check();
  assert.deepEqual(notices.map(({ event, state }) => [event, state]), [
    ['listener_outage', 'disconnected'], ['listener_recovered', 'connected'], ['listener_outage', 'off'],
  ]);
  assert.equal(notices[0].incident, notices[1].incident);
  assert.notEqual(notices[0].incident, notices[2].incident);
});

test('retries the original notice before its recovery and uses stable delivery keys', async (t) => {
  let time = 0, state = 'off';
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    posts.push({ key: options.headers['Idempotency-Key'], body: JSON.parse(options.body) });
    return new Response(null, { status: posts.length === 1 ? 503 : 204 });
  });
  const check = createListenerMonitor({ readHealth: async () => ({ state }), now: () => time,
    notify: (notice) => deliverNotice('https://receiver.invalid', notice) });
  await check(); time += 120_001; await check();
  state = 'connected'; await check(); await check();
  assert.equal(posts.length, 3);
  assert.deepEqual(posts[0], posts[1]);
  assert.notEqual(posts[1].key, posts[2].key);
  assert.equal(posts[0].body.incident, posts[2].body.incident);
  assert.equal(posts[2].body.event, 'listener_recovered');
  const log = t.mock.method(console, 'info', () => {});
  assert.equal(await deliverNotice(undefined, posts[2].body), true);
  assert.equal(JSON.parse(log.mock.calls[0].arguments[0]).delivery, 'local_log');
  assert.equal(posts.length, 3);
});

test('a fresh monitor credits confirmed downtime from both health formats and reports recovery once', async (t) => {
  const recent = { connected: false, disconnectedForMs: 119000, disconnectedOverTwoMinutes: false };
  const long = { connected: false, disconnectedForMs: 120001, disconnectedOverTwoMinutes: true };
  const replies = [
    { ok: true, listener: recent },
    { ok: true, listener: { connected: false } },
    { ok: true, listener: { connected: false } },
    { ok: true, listener: long },
    { ok: true, listener: { connected: true, historyReady: false } },
    { ok: true, ...long },
  ];
  t.mock.method(globalThis, 'fetch', async () => Response.json(replies.shift()));
  const notices = [];
  let time = 500;
  const check = createListenerMonitor({
    readHealth: () => readListenerHealth('https://health.invalid/health'),
    now: () => time,
    notify: async (notice) => { notices.push(notice); return true; },
  });
  await check();
  time += 1000; await check();
  assert.deepEqual(notices, []);
  time += 1; await check();
  assert.equal(notices.length, 1);
  await check(); await check(); await check();
  assert.deepEqual(notices.map(n => n.event), ['listener_outage', 'listener_recovered', 'listener_outage']);
  assert.equal(notices[0].incident, notices[1].incident);
  assert.notEqual(notices[0].incident, notices[2].incident);
});

test('an inconsistent or invalid duration cannot trigger an immediate incident', async (t) => {
  const durations = ['120001', -1, 120001.5, null, Number.MAX_SAFE_INTEGER + 1, 120001];
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    ok: true, connected: false, disconnectedForMs: durations.shift(), disconnectedOverTwoMinutes: durations.length !== 0,
  }));
  const notices = [];
  const check = createListenerMonitor({
    readHealth: () => readListenerHealth('https://health.invalid/health'), now: () => 0,
    notify: async (notice) => { notices.push(notice); return true; },
  });
  while (durations.length) await check();
  assert.deepEqual(notices, []);
});

test('a shorter listener clock starts a new grace period even if probes missed the reconnect', async () => {
  const notices = [];
  let time = 0;
  let state = 'disconnected';
  let disconnectedForMs = 119000;
  const check = createListenerMonitor({
    readHealth: async () => ({ state, disconnectedForMs }),
    now: () => time,
    notify: async (notice) => { notices.push(notice); return true; },
  });
  await check();
  time += 10000; disconnectedForMs = 1000; await check();
  assert.deepEqual(notices, []);
  time += 119000; disconnectedForMs = 120000; await check();
  assert.deepEqual(notices, []);
  time += 1; disconnectedForMs = 120001; await check();
  time += 10000; disconnectedForMs = 0; await check();
  assert.deepEqual(notices.map(n => n.event), ['listener_outage']);
  state = 'connected'; await check();
  assert.deepEqual(notices.map(n => n.event), ['listener_outage', 'listener_recovered']);
});
