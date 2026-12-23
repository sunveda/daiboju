import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browserPushSetup, subscribeBrowserPush } from '../public/browser-push.js';

const config = { vapidPublicKey: 'AQID', channels: { webpush: true }, dryRun: false };
function browser(standalone, displayMode = false) {
  return {
    navigator: { standalone, serviceWorker: {} },
    matchMedia: () => ({ matches: displayMode }),
    PushManager: class {},
    Notification: { requestPermission: () => Promise.resolve('granted') },
  };
}

test('offers installation only for configured Apple browser tabs', () => {
  assert.equal(browserPushSetup(browser(false), config), 'install');
  assert.equal(browserPushSetup(browser(true), config), 'ready');
  assert.equal(browserPushSetup(browser(false, true), config), 'ready');
  assert.equal(browserPushSetup(browser(undefined), config), 'ready');
  assert.equal(browserPushSetup(browser(false), { ...config, vapidPublicKey: null }), 'unavailable');
  assert.equal(browserPushSetup(browser(false), { ...config, channels: {} }), 'unavailable');
  assert.equal(browserPushSetup(browser(false), { ...config, channels: {}, dryRun: true }), 'install');
  assert.equal(browserPushSetup({ ...browser(true), Notification: undefined }, config), 'unavailable');
});

test('asks on the submit gesture and waits for an active worker before subscribing', async () => {
  const b = browser(true);
  const calls = [];
  b.Notification.requestPermission = () => { calls.push('permission'); return Promise.resolve('granted'); };
  b.navigator.serviceWorker = {
    register: async (path) => { calls.push(path); },
    ready: Promise.resolve({ pushManager: { subscribe: async (options) => {
      calls.push('subscribe');
      assert.deepEqual(options, { userVisibleOnly: true, applicationServerKey: Uint8Array.of(1, 2, 3) });
      return 'subscription';
    } } }),
  };
  const result = subscribeBrowserPush(b, config.vapidPublicKey);
  assert.deepEqual(calls, ['permission']);
  assert.equal(await result, 'subscription');
  assert.deepEqual(calls, ['permission', 'sw.js', 'subscribe']);
  for (const permission of ['default', 'denied']) {
    b.Notification.requestPermission = async () => permission;
    await assert.rejects(subscribeBrowserPush(b, config.vapidPublicKey), /blocked/);
    assert.deepEqual(calls, ['permission', 'sw.js', 'subscribe']);
  }
});
