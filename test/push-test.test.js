import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import webpush from 'web-push';
import { POST as subscribe } from '../api/subscribe.js';
import { POST as pushTest } from '../api/push-test.js';
import { deleteSubscriber, getSubscriber, getDeletionRecord } from '../api/_lib/subscribers.js';
import { _memoryStore } from '../api/_lib/store.js';
import { pushTestToken, testablePushEndpoint } from '../api/_lib/push-test.js';

const keys = webpush.generateVAPIDKeys();
const contact = { endpoint: 'https://web.push.apple.com/test', keys: { p256dh: 'test', auth: 'test' } };
const input = { channel: 'webpush', contact, lang: 'ja', pref: '13', drill: true };
const post = (body) => new Request('http://localhost/', { method: 'POST', body: JSON.stringify(body) });
const register = async (body = input) => (await subscribe(post(body))).json();
const sendTest = ({ id, pushTestToken: token }) => pushTest(post({ id, token }));

beforeEach(() => {
  _memoryStore._reset();
  Object.assign(process.env, { CHANNELS_DRY_RUN: '0', SIGNUP_OPEN: '1',
    VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey });
});

test('only an explicit boolean opt-in enables drill registration', async () => {
  for (const open of ['0', '1']) {
    process.env.SIGNUP_OPEN = open;
    for (const drill of ['false', 'true', 1, null]) {
      const response = await subscribe(post({ ...input, drill }));
      assert.equal(response.status, 400);
      assert.equal((await response.json()).pushTestToken, undefined);
    }
    const ordinary = await subscribe(post({ ...input, drill: undefined }));
    assert.equal(ordinary.status, open === '1' ? 200 : 403);
    assert.equal((await ordinary.json()).pushTestToken, undefined);
    assert.ok((await register()).pushTestToken);
  }
});

test('one concurrent request dispatches a fixed, localized drill to the registered device', async (t) => {
  const receipt = await register();
  const sent = t.mock.method(webpush, 'sendNotification', async (target, payload) => {
    assert.deepEqual(target, contact);
    const message = JSON.parse(payload);
    assert.match(message.title, /訓練/);
    assert.match(message.body, /ブラウザ通知のテスト/);
    assert.equal(message.tag, 'setup-test');
  });
  const results = await Promise.all([sendTest(receipt), sendTest(receipt)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [202, 429]);
  assert.deepEqual(await results.find((r) => r.status === 202).json(), { status: 'accepted' });
  assert.equal(sent.mock.callCount(), 1);
  assert.equal((await sendTest(await register())).status, 429);
});

test('test is unavailable for live-only, non-browser, expired, replaced and deleted registrations', async (t) => {
  const sent = t.mock.method(webpush, 'sendNotification', async () => {});
  for (const body of [{ ...input, drill: false }, { ...input, channel: 'email', contact: 'demo@example.com' }]) {
    const receipt = await register(body);
    assert.ok(receipt.id);
    assert.equal(receipt.pushTestToken, undefined);
    assert.equal((await pushTest(post({ id: receipt.id, token: pushTestToken(receipt.id) }))).status, 410);
  }
  const receipt = await register();
  assert.equal((await pushTest(post({ id: receipt.id, token: receipt.unsubToken }))).status, 403);
  const replacement = await register();
  assert.equal((await sendTest(receipt)).status, 410);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 15 * 60_000);
  assert.equal((await sendTest(replacement)).status, 403);
  const deleted = await register();
  await deleteSubscriber(deleted.id);
  assert.equal((await sendTest(deleted)).status, 410);
  assert.equal(sent.mock.callCount(), 0);
});

test('unsupported destinations never get test tokens, including after a registration changes endpoint', async (t) => {
  for (const url of ['https://fcm.googleapis.com/wp/sample', 'https://fcm.googleapis.com/fcm/send/sample',
    'https://updates.push.services.mozilla.com/wpush/v2/sample']) assert.ok(testablePushEndpoint(url));
  for (const url of ['https://sample.example/test', 'https://web.push.apple.com:8443/test',
    'https://user@web.push.apple.com/test', 'http://web.push.apple.com/test', 'https://fcm.googleapis.com/other']) {
    assert.equal(testablePushEndpoint(url), false);
  }
  const unsupported = { ...contact, endpoint: 'https://sample.example/test' };
  assert.equal((await register({ ...input, contact: unsupported })).pushTestToken, undefined);
  const receipt = await register();
  assert.equal((await subscribe(post({ channel: 'webpush', contact: { ...contact, endpoint: 'https://example.org/new' },
    renews: contact.endpoint }))).status, 200);
  const sent = t.mock.method(webpush, 'sendNotification', async () => {});
  assert.equal((await sendTest(receipt)).status, 422);
  assert.equal(sent.mock.callCount(), 0);
});

test('dry runs, expired endpoints and provider errors never claim acceptance', async (t) => {
  const failure = t.mock.method(webpush, 'sendNotification', async () => { throw Object.assign(new Error(), { statusCode: 410 }); });
  process.env.CHANNELS_DRY_RUN = '1';
  assert.deepEqual(await (await sendTest(await register())).json(), { status: 'simulated' });
  assert.equal(failure.mock.callCount(), 0);
  process.env.CHANNELS_DRY_RUN = '0';
  const next = async (name) => register({ ...input, contact: { ...contact, endpoint: contact.endpoint + name } });
  const gone = await next('gone');
  assert.equal((await sendTest(gone)).status, 410);
  assert.equal(await getSubscriber(gone.id), null);
  assert.equal((await getDeletionRecord(gone.id)).id, gone.id);
  failure.mock.mockImplementation(async () => { throw new Error('service unavailable'); });
  assert.equal((await sendTest(await next('error'))).status, 503);
});

test('withdrawing while a test is being reserved prevents dispatch', async (t) => {
  const receipt = await register();
  const originalSet = _memoryStore.set.bind(_memoryStore);
  t.mock.method(_memoryStore, 'set', async (...args) => {
    await deleteSubscriber(receipt.id);
    return originalSet(...args);
  });
  const send = t.mock.method(webpush, 'sendNotification', async () => {});
  assert.equal((await sendTest(receipt)).status, 410);
  assert.equal(send.mock.callCount(), 0);
});

test('renewal after endpoint expiry cannot restart the test receipt clock', async (t) => {
  const old = await register();
  await deleteSubscriber(old.id, { renewable: true });
  const afterExpiry = Date.now() + 16 * 60_000;
  t.mock.method(Date, 'now', () => afterExpiry);
  const changed = { ...contact, endpoint: contact.endpoint + '-renewed' };
  assert.equal((await subscribe(post({ channel: 'webpush', contact: changed, renews: contact.endpoint }))).status, 200);
  assert.equal((await sendTest(old)).status, 403);
  const [, mac] = old.pushTestToken.split('.');
  assert.equal((await sendTest({ ...old, pushTestToken: (afterExpiry + 60_000) + '.' + mac })).status, 403);
});

test('new and legacy unsupported languages cannot dispatch a test', async (t) => {
  const unsupported = 'constructor';
  assert.equal((await subscribe(post({ ...input, lang: unsupported }))).status, 400);
  const receipt = await register();
  const existing = await getSubscriber(receipt.id);
  await _memoryStore.set('sub:' + receipt.id, JSON.stringify({ ...existing, lang: unsupported }));
  const send = t.mock.method(webpush, 'sendNotification', async () => {});
  assert.equal((await sendTest(receipt)).status, 410);
  assert.equal(send.mock.callCount(), 0);
});
