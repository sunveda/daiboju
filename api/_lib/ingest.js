// Shared by POST /api/ingest (remote listener) and the in-process listener in server.mjs.
import { fromP2P, HAZARDS } from './hazards.js';
import { handleEvents } from './pipeline.js';
import { store } from './store.js';

/** body: one P2P message, an array of them, or { events: [internal events] } from other adapters. */
export async function ingest(body, { baseUrl }) {
  let events;
  if (Array.isArray(body?.events)) {
    // A saved exercise can carry a normal JMA publication status. Keep drill events on the drill route.
    events = [];
    for (const e of body.events) {
      if (!e || !HAZARDS.includes(e.hazard) || !Array.isArray(e.areas) || !e.id ||
          e.source === 'drill' || (e.drill !== undefined && e.drill !== false)) continue;
      // Each area is an independent target. Subscribers can match prefectural entries only.
      const areas = e.areas.filter(a => a && typeof a === 'object' && !Object.hasOwn(a, 'municipality'));
      if (areas.length) events.push({ ...e, areas, drill: false });
    }
  } else {
    const msgs = Array.isArray(body) ? body : [body];
    const s = store();
    events = [];
    for (const m of msgs) {
      // The P2P feed can repeat a message; process each id once.
      if (m?.id && !(await s.set(`seen:${m.id}`, '1', { ex: 86400, nx: true }))) continue;
      events.push(...fromP2P(m));
    }
  }
  const report = await handleEvents(events, { baseUrl });
  return {
    ok: true,
    events: report.events,
    sent: report.deliveries.filter((d) => d.status === 'sent').length,
    simulated: report.deliveries.filter((d) => d.status === 'simulated').length,
    failed: report.deliveries.filter((d) => d.status === 'error').length,
  };
}
