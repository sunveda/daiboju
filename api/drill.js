// POST { secret, scenario } → runs a drill through the real pipeline.
// Only subscribers who signed up with "drill" checked receive it, and every message is marked DRILL.
// Returns the previews (what each language receives) for the stage demo screen.
import { baseUrl, checkSecret, json, readJson } from './_lib/http.js';
import { buildDrill, SCENARIOS, VOLCANO_BULLETINS } from './_lib/drills.js';
import { handleEvents } from './_lib/pipeline.js';
import typhoon from './_lib/jma-typhoon-sample.json' with { type: 'json' };

const windScenario = 'jma-typhoon-wind-probability';
const { areas: windAreas, ...windBulletin } = typhoon;

const volcanoArchiveScenario = 'jma-local-volcano-history';
let volcanoArchive;

export function configureVolcanoArchive(history) {
  volcanoArchive = history;
}

export function GET() {
  const bulletins = Object.fromEntries(Object.entries(SCENARIOS).filter(([, s]) => s.bulletins)
    .map(([key, s]) => [key, s.bulletins.filter(b => b.municipality.code === s.defaultArea)]));
  return json({
    ...(volcanoArchive && { volcanoArchive: {
      ...volcanoArchive,
      scenario: volcanoArchiveScenario,
      reports: volcanoArchive.reports.map(({ source, issuedAt, infoType, municipalities }) => ({
        source, issuedAt, infoType, areas: municipalities.map(({ code, name }) => ({ code, name })),
      })),
    } }),
    bulletins,
    municipalTimelines: Object.fromEntries(Object.entries(SCENARIOS).filter(([, s]) => s.municipalTimelines)
      .map(([key, s]) => [key, s.municipalTimelines])),
    volcanoAreas: Object.fromEntries(Array.from(VOLCANO_BULLETINS, ([key, { report }]) =>
      [key, report.municipalities.map(({ code, name }) => ({ code, name }))])),
    forecastAreas: { [windScenario]: windAreas.map(({code, name, district, districtCode}) =>
      ({ code, name, district, districtCode })) },
    scenarios: {
      ...Object.fromEntries(Array.from(VOLCANO_BULLETINS, ([key, { label }]) => [key, label])),
      [windScenario]: 'Preview JMA’s typhoon wind probabilities',
      ...Object.fromEntries(Object.entries(SCENARIOS).map(([key, scenario]) => [key, scenario.label])),
      'p2p-latest': 'Replay the latest real earthquake report',
    },
  });
}

export async function POST(request) {
  const body = await readJson(request);
  if (!checkSecret(body?.secret, 'DRILL_SECRET')) return json({ error: 'Wrong drill secret' }, 401);
  if (typeof body.scenario !== 'string') return json({ error: 'Unknown scenario' }, 400);
  if (volcanoArchive && body.scenario === volcanoArchiveScenario) {
    const report = volcanoArchive.reports.find(entry => entry.source === body.bulletinId);
    if (!report) return json({ error: 'Choose a report in this volcano archive' }, 400);
    const { municipalities, ...bulletin } = report;
    const municipality = municipalities.find(area => area.code === body.areaCode);
    if (municipalities.length ? !municipality : Object.hasOwn(body, 'areaCode'))
      return json({ error: 'Choose a municipality listed in this report' }, 400);
    return json({ ok: true, volcanoBulletin: { ...bulletin, municipality }, events: [], previews: [], deliveries: [] });
  }
  if (VOLCANO_BULLETINS.has(body.scenario)) {
    const { municipalities, ...bulletin } = VOLCANO_BULLETINS.get(body.scenario).report;
    const municipality = municipalities.find(area => area.code === body.areaCode);
    if (!municipality || Object.hasOwn(body, 'bulletinId'))
      return json({ error: 'Choose a municipality listed in the volcano bulletin' }, 400);
    return json({ ok: true, volcanoBulletin: { ...bulletin, municipality }, events: [], previews: [], deliveries: [] });
  }
  if (body.scenario === windScenario) {
    const area = windAreas.find(a => a.code === body.areaCode);
    if (!area || Object.hasOwn(body, 'bulletinId')) return json({ error: 'Choose an area from the typhoon forecast' }, 400);
    // VPTA50 contains forecast probabilities. It supplies no warning level for the alert pipeline.
    return json({
      ok: true,
      forecast: { ...windBulletin, area, cumulativeHours: [24, 48, 72, 96, 120], intervalHours: 3 },
      events: [], previews: [], deliveries: [],
    });
  }
  const scenario = Object.hasOwn(SCENARIOS, body.scenario) && SCENARIOS[body.scenario];
  if (Object.hasOwn(body, 'areaCode') && !scenario?.municipalTimelines)
    return json({ error: 'This scenario has no forecast area selector' }, 400);
  const choices = scenario?.bulletins;
  const code = Object.hasOwn(body, 'areaCode') ? body.areaCode : scenario?.defaultArea;
  const bulletin = choices?.find(b => b.id === body.bulletinId && b.municipality.code === code);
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
