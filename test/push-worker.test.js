import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const worker = await readFile(new URL('../public/sw.js', import.meta.url), 'utf8');

test('the worker renews with current and legacy browser caches using server-side preferences', async () => {
  const api = 'https://api.example.test';
  for (const saved of [{ api }, { api, lang: 'ja', pref: '13', drill: true }]) {
    const listeners = new Map();
    let request;
    runInNewContext(worker, {
      self: { addEventListener: (name, handler) => listeners.set(name, handler) },
      caches: { open: async () => ({ match: async () => Response.json(saved) }) },
      AbortSignal,
      fetch: async (url, init) => {
        request = { url, method: init.method, body: JSON.parse(init.body) };
        return new Response();
      },
    });
    const contact = { endpoint: 'https://push.example.test/new' };
    const renews = 'https://push.example.test/old';
    let work;
    listeners.get('pushsubscriptionchange')({
      oldSubscription: { endpoint: renews },
      newSubscription: { toJSON: () => contact },
      waitUntil: promise => { work = promise; },
    });
    await work;
    assert.deepEqual(request, {
      url: api + '/api/subscribe', method: 'POST', body: { channel: 'webpush', contact, renews },
    });
  }
});
