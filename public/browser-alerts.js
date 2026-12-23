// iPad Safari can request desktop sites and identify itself as a Mac.
export function browserAlertSetup(config, { navigator, window }) {
  const ios = navigator.standalone === false || /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const installed = navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  const configured = Boolean(config.vapidPublicKey && (config.channels.webpush || config.dryRun));
  if (!configured) return 'unavailable';
  if (ios && !installed) return 'install';
  return navigator.serviceWorker && window.PushManager && typeof window.Notification?.requestPermission === 'function'
    ? 'ready' : 'unavailable';
}

export async function requestAlertPermission(notifications, timeoutMs = 60000) {
  let permission = notifications.permission;
  if (permission === 'default') {
    // Start the native prompt within the submit gesture. Some browsers leave it pending.
    permission = await waitForSetup(notifications.requestPermission(), timeoutMs);
  }
  if (permission === 'granted') return;
  if (permission === 'denied') {
    throw new Error('Notifications are blocked. Allow notifications for Daiboju in your browser or device settings, or choose another available delivery method.');
  }
  throw new Error('Notifications are still off. Tap Turn on alerts to try again, or choose another available delivery method.');
}

async function waitForSetup(operation, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Browser alert setup timed out. Tap Turn on alerts to try again, or choose another available delivery method.')), timeoutMs);
  });
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function readyAlertWorker(serviceWorker, timeoutMs = 15000) {
  return waitForSetup(serviceWorker.register('sw.js').then(() => serviceWorker.ready), timeoutMs);
}

export async function subscribeToBrowserAlerts(pushManager, applicationServerKey, timeoutMs = 15000) {
  return waitForSetup(pushManager.subscribe({ userVisibleOnly: true, applicationServerKey }), timeoutMs);
}

function urlB64ToUint8(b64) {
  const s = atob((b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

export async function subscribeBrowserPush(browser, vapidPublicKey) {
  if (!vapidPublicKey) throw new Error('Push is not configured on the server yet.');
  await requestAlertPermission(browser.Notification);
  const worker = await readyAlertWorker(browser.navigator.serviceWorker);
  return subscribeToBrowserAlerts(worker.pushManager, urlB64ToUint8(vapidPublicKey));
}
