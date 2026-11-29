// GET ?e=eventId&p=prefCode&l=lang → guidance for the /go page.
// Contains nothing personal, so it can be cached and shared.
import { json } from './_lib/http.js';
import { store } from './_lib/store.js';
import { prefByCode } from './_lib/areas.js';
import { decideAction, shelterLayerFor, ACTION_NEEDS_ROUTE } from './_lib/hazards.js';
import { fallbackGuidance, scopedDrillText } from './_lib/templates.js';

export async function GET(request) {
  const url = new URL(request.url);
  const e = url.searchParams.get('e') || '';
  const p = prefByCode(url.searchParams.get('p') || '');
  const l = (url.searchParams.get('l') || 'en').slice(0, 5);
  if (!p) return json({ error: 'Unknown prefecture' }, 400);

  const s = store();
  const event = JSON.parse((await s.get(`evt:${e}`)) || 'null');
  if (!event && e.includes('-drill-')) return json({ error: 'Drill guidance expired' }, 404);
  const matchedArea = event?.areas.find((a) => a.prefCode === p.code);
  if (event?.drill && !matchedArea) return json({ error: 'Area outside this drill' }, 404);
  const area = matchedArea || {};
  const hazard = event?.hazard || url.searchParams.get('h') || 'other';
  const action = decideAction(hazard, area);
  let guidance = JSON.parse((await s.get(`guide:${e}:${p.code}:${l}`)) || 'null');
  if (!guidance) {
    guidance = fallbackGuidance(action, l, hazard);
    guidance.title = scopedDrillText(guidance.title, event, area, l);
  }

  return json({
    event: event ? { id: event.id, hazard, drill: Boolean(event.drill), issuedAt: event.issuedAt, facts: event.facts } : null,
    pref: { code: p.code, en: p.en, ja: p.ja },
    area,
    action,
    showRoute: ACTION_NEEDS_ROUTE.has(action),
    shelterLayer: shelterLayerFor(hazard, action),
    guidance,
  }, 200, { 'Cache-Control': 'public, max-age=30' });
}

// CORS preflight for the pages hosted at sunveda.tech/app/daiboju (headers come from vercel.json).
export function OPTIONS() {
  return new Response(null, { status: 204 });
}
