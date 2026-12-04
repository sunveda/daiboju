import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browserAlertSetup, readyAlertWorker, requestAlertPermission, subscribeToBrowserAlerts } from '../public/browser-alerts.js';

const config = { vapidPublicKey: 'test-key', channels: { webpush: true } };
function browser(userAgent, installed = false) {
  return {
    navigator: { userAgent, serviceWorker: {} },
    window: { matchMedia: () => ({ matches: installed }), PushManager: {}, Notification: { requestPermission() {} } },
  };
}

test('offers Home Screen instructions for iPhones and desktop-mode iPads', () => {
  const ipad = browser('Macintosh');
  Object.assign(ipad.navigator, { platform: 'MacIntel', maxTouchPoints: 5 });
  for (const device of [browser('iPhone'), ipad]) {
    assert.equal(browserAlertSetup(config, device), 'install');
    device.navigator.standalone = true;
    assert.equal(browserAlertSetup(config, device), 'ready');
  }
});

test('requires configured delivery and push APIs for installed and desktop browsers', () => {
  const installed = browser('iPhone', true);
  assert.equal(browserAlertSetup(config, installed), 'ready');
  installed.window.Notification = {};
  assert.equal(browserAlertSetup(config, installed), 'unavailable');
  delete installed.window.Notification;
  assert.equal(browserAlertSetup(config, installed), 'unavailable');
  assert.equal(browserAlertSetup(config, browser('Macintosh')), 'ready');
  const disabled = { ...config, channels: { webpush: false } };
  assert.equal(browserAlertSetup(disabled, browser('iPhone')), 'unavailable');
  assert.equal(browserAlertSetup({ ...disabled, dryRun: true }, browser('iPhone')), 'install');
  assert.equal(browserAlertSetup({ ...config, vapidPublicKey: null }, browser('iPhone')), 'unavailable');
});

test('uses an existing notification decision without prompting again', async () => {
  const requestPermission = () => assert.fail('unexpected permission prompt');
  await requestAlertPermission({ permission: 'granted', requestPermission });
  await assert.rejects(requestAlertPermission({ permission: 'denied', requestPermission }), /settings/);
});

test('distinguishes an unanswered prompt from a denial and permits a later retry', async () => {
  const decisions = ['default', 'denied', 'granted'];
  const notifications = { permission: 'default', requestPermission: async () => decisions.shift() };
  await assert.rejects(requestAlertPermission(notifications), /try again/);
  await assert.rejects(requestAlertPermission(notifications), /settings/);
  await requestAlertPermission(notifications);
  assert.equal(decisions.length, 0);
});

test('a pending native prompt releases signup and a late grant cannot finish the old attempt', async () => {
  let finishPrompt;
  let submissions = 0;
  const notifications = {
    permission: 'default',
    requestPermission: () => new Promise(resolve => { finishPrompt = resolve; }),
  };
  const submit = async () => {
    await requestAlertPermission(notifications, 5);
    submissions++;
  };
  await assert.rejects(submit(), /timed out.*another available delivery method/);
  assert.equal(submissions, 0);
  notifications.permission = 'granted';
  await submit();
  finishPrompt('granted');
  await Promise.resolve();
  assert.equal(submissions, 1);
});

test('waits for the active worker and reports a registration failure', async () => {
  const ready = { pushManager: {} };
  const serviceWorker = { register: async path => assert.equal(path, 'sw.js'), ready };
  assert.equal(await readyAlertWorker(serviceWorker), ready);
  serviceWorker.register = async () => { throw new Error('registration failed'); };
  await assert.rejects(readyAlertWorker(serviceWorker), /registration failed/);
});

test('a stalled registration or activation can time out and be retried', async () => {
  const stalled = new Promise(() => {});
  for (const worker of [
    { register: () => stalled, ready: {} },
    { register: async () => {}, ready: stalled },
  ]) {
    await assert.rejects(readyAlertWorker(worker, 5), /timed out.*try again/);
    const active = { pushManager: {} };
    worker.register = async () => {};
    worker.ready = Promise.resolve(active);
    assert.equal(await readyAlertWorker(worker), active);
  }
});

test('a stalled push subscription can be retried after the worker is active', async () => {
  const key = new Uint8Array([1, 2, 3]);
  let finishFirst;
  const manager = { subscribe: () => new Promise(resolve => { finishFirst = resolve; }) };
  await assert.rejects(subscribeToBrowserAlerts(manager, key, 5), /timed out.*try again/);
  const subscription = { endpoint: 'https://example.invalid/new' };
  manager.subscribe = async options => {
    assert.deepEqual(options, { userVisibleOnly: true, applicationServerKey: key });
    return subscription;
  };
  assert.equal(await subscribeToBrowserAlerts(manager, key), subscription);
  finishFirst({ endpoint: 'https://example.invalid/late' });
});
