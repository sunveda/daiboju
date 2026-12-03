import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browserAlertSetup, requestAlertPermission } from '../public/browser-alerts.js';

const config = { vapidPublicKey: 'test-key', channels: { webpush: true } };
function browser(userAgent, installed = false) {
  return {
    navigator: { userAgent, serviceWorker: {} },
    window: { matchMedia: () => ({ matches: installed }), PushManager: {}, Notification: {} },
  };
}

test('offers Home Screen instructions for iPhones and desktop-mode iPads', () => {
  const ipad = browser('Macintosh');
  Object.assign(ipad.navigator, { platform: 'MacIntel', maxTouchPoints: 5 });
  for (const device of [browser('iPhone'), ipad]) {
    assert.equal(browserAlertSetup(config, device, false), 'install');
    assert.equal(browserAlertSetup(config, device, true), 'unavailable');
    device.navigator.standalone = true;
    assert.equal(browserAlertSetup(config, device, true), 'ready');
  }
});

test('requires configured delivery and push APIs for installed and desktop browsers', () => {
  const installed = browser('iPhone', true);
  assert.equal(browserAlertSetup(config, installed, false), 'ready');
  delete installed.window.Notification;
  assert.equal(browserAlertSetup(config, installed, false), 'unavailable');
  assert.equal(browserAlertSetup(config, browser('Macintosh'), false), 'ready');
  const disabled = { ...config, channels: { webpush: false } };
  assert.equal(browserAlertSetup(disabled, browser('iPhone'), false), 'unavailable');
  assert.equal(browserAlertSetup({ ...disabled, dryRun: true }, browser('iPhone'), false), 'install');
  assert.equal(browserAlertSetup({ ...config, vapidPublicKey: null }, browser('iPhone'), false), 'unavailable');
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
