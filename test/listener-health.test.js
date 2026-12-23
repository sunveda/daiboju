import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';

test('both health endpoints expose live recovery state without caching or disclosing report IDs', async (t) => {
  process.env.CHANNELS_DRY_RUN = '1';
  process.env.DATA_KEY = randomBytes(32).toString('base64');
  process.env.BASE_URL = 'https://demo.invalid';
  process.env.INGEST_URL = 'https://demo.invalid/api/ingest';
  process.env.INGEST_SECRET = 'simulated-only';
  const sockets = [];
  const handlers = [];
  t.mock.method(globalThis, 'WebSocket', function () {
    const socket = new EventTarget();
    sockets.push(socket);
    return socket;
  });
  t.mock.method(globalThis, 'setInterval', () => {});
  const history = t.mock.method(globalThis, 'fetch', async () =>
    Response.json([{ id: 'private-report', code: 551, time: '2026/11/29 12:00:00' }]));
  t.mock.method(http, 'createServer', (handler) => {
    handlers.push(handler);
    return { listen() {} };
  });

  const { createServer, startListener } = await import('../server.mjs');
  createServer();
  await startListener();
  await import('../worker/listener.mjs');
  await nextTurn();
  assert.equal(sockets.length, 2);
  assert.equal(history.mock.callCount(), 2);
  assert.equal(handlers.length, 2);
  for (const socket of sockets) socket.dispatchEvent(new Event('open'));

  const expected = { connected: true, lastMessageAt: 0, historyReady: true,
    disconnectedForMs: 0, disconnectedOverTwoMinutes: false };
  for (const [index, handler] of handlers.entries()) {
    let result;
    await handler({ url: '/health', headers: {} }, {
      writeHead(status, headers) {
        assert.equal(status, 200);
        assert.equal(headers['Cache-Control'], 'no-store');
      },
      end(data) { result = JSON.parse(data); },
    });
    assert.deepEqual(result, index === 0 ? { ok: true, listener: expected }
      : { ok: true, ...expected, seen: 1 });
  }
});
