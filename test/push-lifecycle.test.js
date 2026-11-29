import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { POST as subscribe } from '../api/subscribe.js';
import { GET as confirm, POST as unsubscribe } from '../api/unsubscribe.js';
import { _memoryStore, store } from '../api/_lib/store.js';
import { getDeletionRecord, deleteSubscriber, findSubscriber, subscribersIn } from '../api/_lib/subscribers.js';

beforeEach(() => _memoryStore._reset());
const contact = (name, auth = 'auth') => ({
  endpoint: 'https://push.example/' + name, keys: { p256dh: 'browser-key', auth },
});
function submit(body) {
  return subscribe(new Request('http://localhost/api/subscribe', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }));
}
async function enroll(push) {
  const response = await submit({ channel: 'webpush', contact: push, lang: 'ja', pref: '13', drill: true });
  assert.equal(response.status, 200);
  const { id, unsubToken } = await response.json();
  return { id, url: 'http://localhost/api/unsubscribe?id=' + id + '&t=' + unsubToken };
}
const renew = (from, to) => submit({ channel: 'webpush', contact: to, renews: from.endpoint });
const remove = (url) => unsubscribe(new Request(url, { method: 'POST' }));

test('the original deletion link follows key changes, rotation and an interrupted renewal', async () => {
  const first = contact('first'), rekeyed = contact('first', 'changed'), second = contact('second');
  const { id, url } = await enroll(first);
  const original = await findSubscriber('webpush', first);
  assert.equal((await renew(first, rekeyed)).status, 200);
  assert.equal(await deleteSubscriber(id, { renewable: true, deliveredContact: original.c }), false);
  const responses = await Promise.all([renew(rekeyed, second), renew(rekeyed, second)]);
  assert.deepEqual(responses.map(r => r.status), [200, 200]);
  assert.equal((await renew(rekeyed, second)).status, 200);
  assert.equal((await renew(contact('unrelated'), second)).status, 410);
  assert.equal(await findSubscriber('webpush', first), null);
  assert.deepEqual((await subscribersIn('13', { drill: true })).map(row => row.id), [id]);
  assert.match(await (await confirm(new Request(url))).text(), /<form /);
  await remove(url);
  assert.equal(await findSubscriber('webpush', second), null);
  assert.equal(await store().get('push-rotation:' + id), null);
  assert.equal((await renew(second, contact('third'))).status, 410);
});

test('an expired endpoint leaves only deletable preferences until renewal or expiry', async () => {
  const old = contact('expired'), next = contact('replacement');
  const { id, url } = await enroll(old);
  const previous = await findSubscriber('webpush', old);
  await deleteSubscriber(id, { renewable: true, deliveredContact: previous.c });
  const note = await getDeletionRecord(id);
  assert.equal(note.c, undefined);
  assert.equal(JSON.stringify(note).includes(old.endpoint), false);
  assert.equal(await findSubscriber('webpush', old), null);
  assert.deepEqual(await subscribersIn('13'), []);
  assert.match(await (await confirm(new Request(url))).text(), /<html lang="ja">[\s\S]*<form /);
  await Promise.all([renew(old, next), remove(url)]);
  assert.equal(await getDeletionRecord(id), null);
  assert.equal(await findSubscriber('webpush', next), null);
  assert.equal(await store().get(previous.lk), null);
  assert.equal((await renew(old, next)).status, 410);
});

test('expiry restoration retains the issued link and refuses an occupied destination', async () => {
  const old = contact('old'), next = contact('available'), occupied = contact('occupied');
  const { id, url } = await enroll(old);
  const other = await enroll(occupied);
  await deleteSubscriber(id, { renewable: true });
  assert.equal((await renew(old, occupied)).status, 409);
  assert.equal((await renew(old, next)).status, 200);
  assert.equal((await findSubscriber('webpush', next)).id, id);
  await remove(url);
  assert.equal(await getDeletionRecord(id), null);
  assert.equal((await findSubscriber('webpush', occupied)).id, other.id);
});

test('a legacy expiry note cannot restore contact after its deletion link was used', async () => {
  const old = contact('legacy'), next = contact('modern');
  const { id, url } = await enroll(old);
  const { lk } = await getDeletionRecord(id);
  await remove(url);
  await _memoryStore.set('renew:' + lk, JSON.stringify({ lang: 'vi', pref: '27', drill: false }));
  assert.equal((await renew(old, next)).status, 410);
  assert.equal(await findSubscriber('webpush', next), null);
});

test('pending lookup and deletion record both expire after 30 days', async (t) => {
  const start = Date.now();
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const old = contact('limited');
  const { id } = await enroll(old);
  const { lk } = await getDeletionRecord(id);
  await deleteSubscriber(id, { renewable: true });
  now += 30 * 24 * 3600 * 1000 + 1;
  assert.equal(await getDeletionRecord(id), null);
  assert.equal(await _memoryStore.get(lk), null);
  assert.equal((await renew(old, contact('late'))).status, 410);
});

test('an explicit new sign-up gets its own deletion link after an expired registration', async () => {
  const push = contact('enroll-again');
  const first = await enroll(push);
  await deleteSubscriber(first.id, { renewable: true });
  const second = await enroll(push);
  assert.notEqual(second.id, first.id);
  await remove(first.url);
  assert.equal((await findSubscriber('webpush', push)).id, second.id);
  assert.deepEqual((await subscribersIn('13')).map(row => row.id), [second.id]);
  await remove(second.url);
  assert.deepEqual(await subscribersIn('13'), []);
});
