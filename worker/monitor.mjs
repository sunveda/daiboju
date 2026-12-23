// Run outside the service being watched so a stopped listener can still raise an incident.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const OUTAGE_MS = 120_000;
const POLL_MS = 10_000;

export async function readListenerHealth(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'error', cache: 'no-store' });
    if (!response.ok) return 'unavailable';
    const health = await response.json();
    if (health?.ok !== true) return 'unavailable';
    // The Cloud Run host nests the listener. The standalone worker exposes the same flag at the root.
    const listener = Object.hasOwn(health, 'listener') ? health.listener : health;
    if (listener === 'off') return 'off';
    if (listener?.connected === true) return 'connected';
    return listener?.connected === false ? 'disconnected' : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

export function createListenerMonitor({ readHealth, notify, now = () => performance.now() }) {
  let since = null;
  let incident = null;
  const pending = [];
  return async function check() {
    const state = await readHealth();
    const time = now();
    if (state === 'connected') {
      if (incident) pending.push({ incident, event: 'listener_recovered', state });
      since = null;
      incident = null;
    } else {
      since ??= time;
      if (time - since > OUTAGE_MS && !incident) {
        incident = randomUUID();
        pending.push({ incident, event: 'listener_outage', state });
      }
    }
    while (pending.length) {
      if (!(await notify(pending[0]))) break;
      pending.shift();
    }
  };
}

export async function deliverNotice(webhook, notice) {
  const text = notice.event === 'listener_recovered'
    ? 'Daiboju listener is connected again.'
    : `Daiboju listener has not been confirmed connected for over two minutes (now ${notice.state}).`;
  if (!webhook) {
    console.info(JSON.stringify({ ...notice, text, delivery: 'local_log' }));
    return true;
  }
  try {
    const response = await fetch(webhook, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': notice.incident + '/' + notice.event },
      body: JSON.stringify({ text, ...notice }), redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    await response.body?.cancel();
    if (response.ok) return true;
  } catch { /* Retry the same incident and event on the next poll. */ }
  console.warn('[monitor] notification delivery unconfirmed; will retry');
  return false;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const health = process.env.MONITOR_HEALTH_URL;
  if (!health) {
    console.error('Set MONITOR_HEALTH_URL to the listener health endpoint.');
    process.exitCode = 1;
  } else {
    const check = createListenerMonitor({
      readHealth: () => readListenerHealth(health),
      notify: (notice) => deliverNotice(process.env.MONITOR_WEBHOOK_URL, notice),
    });
    for (;;) {
      await check();
      await delay(POLL_MS);
    }
  }
}
