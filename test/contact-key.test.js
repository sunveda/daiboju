import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from '../server.mjs';
import { encrypt, decrypt, keyedHash } from '../api/_lib/crypto.js';

test('server startup and contact operations require an explicit data key', (t) => {
  const saved = process.env;
  process.env = { NODE_ENV: 'production', K_SERVICE: 'daiboju' };
  t.after(() => { process.env = saved; });
  const valid = randomBytes(32).toString('base64');
  for (const raw of ['', 'short', valid + '!']) {
    process.env.DATA_KEY = raw;
    assert.throws(() => createServer(), /DATA_KEY/);
    assert.throws(() => encrypt('sample'), /DATA_KEY/);
    assert.throws(() => keyedHash('test', 'sample'), /DATA_KEY/);
  }
  process.env.DATA_KEY = valid;
  assert.doesNotThrow(() => createServer());
  assert.equal(decrypt(encrypt('sample')), 'sample');
});

test('temporary keys are limited to isolated local dry runs', async () => {
  const { prepareLocalKey } = await import('../scripts/local-key.mjs');
  const local = { CHANNELS_DRY_RUN: '1' };
  prepareLocalKey(local);
  assert.equal(Buffer.from(local.DATA_KEY, 'base64').length, 32);
  const first = local.DATA_KEY;
  prepareLocalKey(local);
  assert.equal(local.DATA_KEY, first);
  const fresh = { CHANNELS_DRY_RUN: '1' };
  prepareLocalKey(fresh);
  assert.notEqual(fresh.DATA_KEY, first);

  for (const setting of [
    { NODE_ENV: 'production' }, { K_SERVICE: 'daiboju' }, { LISTENER: '1' },
    { CHANNELS_DRY_RUN: '0' }, { UPSTASH_REDIS_REST_URL: 'https://example.invalid' },
    { KV_REST_API_URL: 'https://example.invalid' },
  ]) {
    const env = { CHANNELS_DRY_RUN: '1', ...setting };
    prepareLocalKey(env);
    assert.equal(env.DATA_KEY, undefined);
  }
});
