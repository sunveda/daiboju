import { test } from 'node:test';
import assert from 'node:assert/strict';
import { store } from '../api/_lib/store.js';

test('Redis sends all registration conditions and writes in one request and rejects unknown results', async t => {
  process.env.UPSTASH_REDIS_REST_URL = 'https://store.example.invalid';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'fixture';
  const replies = [1, 0, null];
  const requests = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://store.example.invalid');
    const [command, script, count, ...args] = JSON.parse(options.body);
    assert.equal(command, 'EVAL');
    assert.ok(script.includes('redis.call'));
    assert.equal(count, '5');
    assert.deepEqual(args.slice(0, 5), ['lookup:old', 'lookup:new', 'area:13', 'lookup:old', 'renew:old']);
    assert.deepEqual(args.slice(5), [
      'MATCH', 'old-id', '', 'MISSING', '', '',
      'SREM', 'old-id', '', 'DEL', '', '', 'SET', '{"lang":"ja"}', '2592000',
    ]);
    return Response.json({ result: replies.shift() });
  });

  const change = () => store().writeIf([['lookup:old', 'old-id'], ['lookup:new', null]], [
    ['SREM', 'area:13', 'old-id'],
    ['DEL', 'lookup:old'],
    ['SET', 'renew:old', '{"lang":"ja"}', 2592000],
  ]);
  assert.equal(await change(), true);
  assert.equal(await change(), false);
  await assert.rejects(change(), /Unexpected registration write result/);
  assert.equal(requests.mock.callCount(), 3);
});
