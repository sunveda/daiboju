import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { _memoryStore as db } from '../api/_lib/store.js';
import { upsertSubscriber, findSubscriber, deleteSubscriber, subscribersIn, getSubscriber } from '../api/_lib/subscribers.js';
import { POST } from '../api/subscribe.js';

process.env.DATA_KEY = randomBytes(32).toString('base64');
for (const prefix of ['UPSTASH_REDIS_REST', 'KV_REST_API']) {
  delete process.env[prefix + '_URL'];
  delete process.env[prefix + '_TOKEN'];
}
beforeEach(() => db._reset());

const push = name => ({ endpoint: 'https://push.example/' + name, keys: { p256dh: 'p', auth: 'a' } });
const signup = (name, pref = '13') =>
  upsertSubscriber({ ch: 'webpush', contact: push(name), lang: 'ja', pref, drill: true });
const find = name => findSubscriber('webpush', push(name));
const renew = (source, target) => POST(new Request('https://daiboju.test/api/subscribe', {
  method: 'POST',
  body: JSON.stringify({ channel: 'webpush', contact: push(target), renews: push(source).endpoint }),
}));

// Finish a competing operation just after the first reader has captured the old record.
function afterRead(t, id, change) {
  const read = db.get.bind(db);
  t.mock.method(db, 'get', async key => {
    const value = await read(key);
    if (key === 'sub:' + id) {
      t.mock.restoreAll();
      await change();
    }
    return value;
  });
}

test('a delayed delete cannot report success or erase a replacement lookup', async t => {
  const first = await signup('a');
  afterRead(t, first.id, () => signup('a', '27'));
  assert.equal(await deleteSubscriber(first.id), false);
  assert.equal((await find('a')).pref, '27');
  assert.deepEqual(await subscribersIn('13'), []);
  assert.equal((await subscribersIn('27')).length, 1);
});

test('concurrent signups keep just the indexed registration in alert lists', async () => {
  const registrations = await Promise.all([signup('a'), signup('a', '27')]);
  const current = await find('a');
  const replaced = registrations.find(sub => sub.id !== current.id);
  assert.equal(await getSubscriber(replaced.id), null);
  assert.deepEqual(await subscribersIn(replaced.pref), []);
  assert.deepEqual(await subscribersIn(current.pref), [current]);
});

test('a pending push renewal cannot undo a completed deletion', async t => {
  const old = await signup('a');
  afterRead(t, old.id, () => deleteSubscriber(old.id));
  assert.equal((await renew('a', 'b')).status, 410);
  assert.equal(await find('b'), null);
  assert.deepEqual(await subscribersIn('13'), []);
});

test('an expiry racing renewal lets the same browser use the new note', async t => {
  const old = await signup('a');
  afterRead(t, old.id, () => deleteSubscriber(old.id, { renewable: true }));
  assert.equal((await renew('a', 'b')).status, 200);
  assert.equal((await find('b')).pref, old.pref);
  assert.equal(await db.get('renew:' + old.lk), null);
});

test('a stale delivery failure cannot leave a renewal note for a new registration', async t => {
  const first = await signup('a');
  afterRead(t, first.id, () => signup('a', '27'));
  assert.equal(await deleteSubscriber(first.id, { renewable: true }), false);
  assert.equal(await db.get('renew:' + first.lk), null);
  assert.equal((await find('a')).pref, '27');
});

test('failed storage leaves an expiry note usable for a retry', async t => {
  const old = await signup('a');
  await deleteSubscriber(old.id, { renewable: true });
  t.mock.method(db, 'writeIf', async () => { throw new Error('offline'); });
  await assert.rejects(renew('a', 'b'), /offline/);
  t.mock.restoreAll();
  assert.equal((await renew('a', 'b')).status, 200);
  assert.equal(await db.get('renew:' + old.lk), null);
});

test('an already orphaned registration can still be erased without altering the new one', async () => {
  const old = await signup('a');
  const current = await signup('a', '27');
  // Reproduce data left by two concurrent signups in the previous implementation.
  await db.set('sub:' + old.id, JSON.stringify(old));
  await db.sadd('area:13', old.id);
  assert.equal(await deleteSubscriber(old.id), true);
  assert.deepEqual(await find('a'), current);
  assert.deepEqual(await subscribersIn('13'), []);
});

test('only one competing renewal can use the same expired registration', async () => {
  const old = await signup('a');
  await deleteSubscriber(old.id, { renewable: true });
  const responses = await Promise.all([renew('a', 'b'), renew('a', 'c')]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 410]);
  assert.equal((await subscribersIn('13')).length, 1);
  assert.equal(await db.get('renew:' + old.lk), null);
});

test('renewal never replaces a different live registration at the destination', async () => {
  const source = await signup('a');
  const destination = await signup('b', '27');
  assert.equal((await renew('a', 'b')).status, 409);
  assert.deepEqual(await find('a'), source);
  assert.deepEqual(await find('b'), destination);
});

test('rotating keys for the same endpoint leaves one active registration', async () => {
  const source = await signup('a');
  assert.equal((await renew('a', 'a')).status, 200);
  const current = await find('a');
  assert.notEqual(current.id, source.id);
  assert.equal(await getSubscriber(source.id), null);
  assert.deepEqual(await subscribersIn('13', { drill: true }), [current]);
});
