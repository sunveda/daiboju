// iPad Safari can request desktop sites and identify itself as a Mac.
export function browserAlertSetup(config, { navigator, window }, drillOnly) {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const installed = navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  const configured = Boolean(config.vapidPublicKey && (config.channels.webpush || config.dryRun));
  if (!configured) return 'unavailable';
  if (ios && !installed) return drillOnly ? 'unavailable' : 'install';
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
    ? 'ready' : 'unavailable';
}
