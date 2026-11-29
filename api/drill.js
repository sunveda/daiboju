// POST { secret, scenario } → runs a drill through the real pipeline.
// Only subscribers who signed up with "drill" checked receive it, and every message is marked DRILL.
// Returns the previews (what each language receives) for the stage demo screen.
import { baseUrl, checkSecret, json, readJson } from './_lib/http.js';
import { buildDrill, SCENARIOS } from './_lib/drills.js';
import { handleEvents } from './_lib/pipeline.js';

export function GET() {
  const bulletins = Object.fromEntries(Object.entries(SCENARIOS).filter(([, s]) => s.bulletins)
    .map(([key, s]) => [key, s.bulletins]));
  return json({ bulletins, scenarios: { ...Object.fromEntries(Object.entries(SCENARIOS).map(([k, v]) => [k, v.label])), 'p2p-latest': 'Replay the latest real earthquake report' } });
}

export async function POST(request) {
  const body = await readJson(request);
  if (!checkSecret(body?.secret, 'DRILL_SECRET')) return json({ error: 'Wrong drill secret' }, 401);
  if (typeof body.scenario !== 'string') return json({ error: 'Unknown scenario' }, 400);
  const choices = Object.hasOwn(SCENARIOS, body.scenario) && SCENARIOS[body.scenario].bulletins;
  const bulletin = choices ? choices.find(b => b.id === body.bulletinId) : undefined;
  if ((choices || Object.hasOwn(body, 'bulletinId')) && !bulletin) return json({ error: 'Choose a bulletin from this exercise' }, 400);
  const events = await buildDrill(body.scenario, bulletin).catch((e) => ({ error: e.message }));
  if (!events || events.error) return json({ error: events?.error || 'Unknown scenario' }, 400);

  const t0 = Date.now();
  const report = await handleEvents(events, { baseUrl: baseUrl(request) });
  return json({ ok: true, ...(bulletin && { bulletin }), ms: Date.now() - t0, ...report, deliveries: report.deliveries.map(({ error, ...d }) => d) });
}

// CORS preflight for the pages hosted at sunveda.tech/app/daiboju (headers come from vercel.json).
export function OPTIONS() {
  return new Response(null, { status: 204 });
}
