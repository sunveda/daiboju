// Apple exposes navigator.standalone on iPhone and iPad, including in desktop browsing mode.
export function browserPushSetup(browser, config) {
  if (!config.vapidPublicKey || !(config.channels.webpush || config.dryRun)) return 'unavailable';
  if (browser.navigator.standalone === false && !browser.matchMedia('(display-mode: standalone)').matches) return 'install';
  return browser.navigator.serviceWorker && browser.PushManager && typeof browser.Notification?.requestPermission === 'function'
    ? 'ready' : 'unavailable';
}

function urlB64ToUint8(b64) {
  const s = atob((b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

export async function subscribeBrowserPush(browser, vapidPublicKey) {
  // Ask directly from the submit tap, before service worker registration can consume user activation.
  if (await browser.Notification.requestPermission() !== 'granted') throw new Error('Notifications are blocked in this browser.');
  const workers = browser.navigator.serviceWorker;
  await workers.register('sw.js');
  const registration = await workers.ready;
  return registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8(vapidPublicKey) });
}
