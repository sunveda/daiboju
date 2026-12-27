// POST { secret, scenario } → runs a drill through the real pipeline.
// Only subscribers who signed up with "drill" checked receive it, and every message is marked DRILL.
// Returns the previews (what each language receives) for the stage demo screen.
import { randomUUID } from 'node:crypto';
import { baseUrl, checkSecret, json, readJson } from './_lib/http.js';
import { archivedMunicipalHistory, buildDrill, SCENARIOS } from './_lib/drills.js';
import { handleEvents } from './_lib/pipeline.js';
import typhoon from './_lib/jma-typhoon-sample.json' with { type: 'json' };

const windScenario = 'jma-typhoon-wind-probability';
const { areas: windAreas, ...windBulletin } = typhoon;

const archiveVolcanoScenario = 'jma-local-volcano-history';
let archiveVolcano;

// Only the CLI can load an archive. A browser never supplies a database or date range.
export function configureVolcanoArchive(history) {
  archiveVolcano = { ...history, archiveId: randomUUID() };
}

const archiveWindScenario = 'jma-local-typhoon-history';
let archiveWind;

// Installed at startup by the local CLI. Requests can select only a saved report.
export function configureWindArchive(history, range) {
  // A single report URL can cover many areas. Bind a choice to this exact CLI load.
  archiveWind = { ...history, range, archiveId: randomUUID() };
}

function previewForecast(forecast, archiveId) {
  return json({ ok: true, archiveId, forecast: { ...forecast, cumulativeHours: [24, 48, 72, 96, 120], intervalHours: 3 },
    events: [], previews: [], deliveries: [] });
}

const followedScenario = 'jma-follow-municipality';
let municipalFollow;

// Match municipal_bulletin in scripts/build_jma_rain_drill.py. Previous
// levels are supplied by the report, never inferred from adjacent rows.
const municipalDowngrades = new Map([
  ['警報から注意報', [3, 2]], ['危険警報から警報', [4, 3]], ['危険警報から注意報', [4, 2]],
  ['特別警報から警報', [5, 3]], ['特別警報から危険警報', [5, 4]],
]);
function validMunicipalStatus({ status, level, previousLevel }) {
  const validLevel = value => Number.isInteger(value) && value >= 2 && value <= 5;
  if (previousLevel != null && !validLevel(previousLevel)) return false;
  if (status === '発表警報・注意報はなし') return level === null && previousLevel == null;
  if (status === '解除') return level === null;
  if (status === '発表' || status === '継続') return validLevel(level);
  const pair = municipalDowngrades.get(status);
  return !!pair && level === pair[1] && (previousLevel == null || previousLevel === pair[0]);
}

// A second row can make an otherwise unchanged selection ambiguous between
// browsing and replay. Validate the entire reader result before indexing it.
function checkMunicipalTimeline(rows) {
  const ids = new Set();
  let lastTime = -Infinity;
  for (const row of rows) {
    if (!validMunicipalStatus(row)) throw new Error('Invalid municipal status or level');
    const { id, issuedAt } = row;
    if (typeof id !== 'string' || !id.trim() || ids.has(id))
      throw new Error('Missing or duplicate municipal bulletin ID');
    const date = typeof issuedAt === 'string' &&
      /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.exec(issuedAt);
    const time = date && Date.parse(issuedAt);
    // Date.parse normalizes some impossible dates into the following month.
    if (!Number.isFinite(time) || new Date(date[1]).toISOString().slice(0, 10) !== date[1] || time <= lastTime)
      throw new Error('Invalid or out-of-order municipal issue time');
    ids.add(id);
    lastTime = time;
  }
}

// Only the local dev command can install a reader. Clients supply no path, area or date range.
export function configureMunicipalFollow(hazard, areaCode, read) {
  // A single XML digest can describe multiple municipalities. Bind the tab
  // to this reader, even if the dev server restarts on the same port.
  const followId = randomUUID();
  let cached;
  let verification;
  let expiresAt = 0;
  async function load() {
    try {
      const { history, start, end } = await read();
      checkMunicipalTimeline(history.bulletins);
      if (history.bulletins.length && history.municipality?.code !== areaCode)
        throw new Error('Archive municipality differs from the configured area');
      return {
        scenario: history.bulletins.length ? archivedMunicipalHistory(history, hazard, true) : null,
        snapshot: { followId, hazard, areaCode, start, end, municipality: history.municipality?.name ?? null,
          pendingDownloads: history.pendingDownloads, retryPending: history.retryPending,
          oldestRetryAttemptMs: history.oldestRetryAttemptMs,
          unlistedReports: history.unlistedReports,
          omissionTimes: history.omissionTimes?.map(({ issuedAt, count }) => ({ issuedAt, count })),
          bulletins: history.bulletins.map(({ id, issuedAt, status, level, previousLevel }) =>
            ({ id, issuedAt, status, level, previousLevel })) },
      };
    } catch (error) {
      console.error('Municipal archive read failed:', error.message);
      return null;
    }
  }
  function refresh() {
    expiresAt = Infinity;
    const request = load().finally(() => {
      // A slow browsing read cannot expire or replace a newer replay check.
      if (cached === request) expiresAt = Date.now() + 5000;
    });
    cached = request;
    return request;
  }
  municipalFollow = {
    followId, hazard, areaCode,
    async browse() {
      let request = cached && Date.now() < expiresAt ? cached : refresh();
      for (;;) {
        const state = await request;
        if (this !== municipalFollow) return expiredReader();
        // A replay can supersede a pending read. Follow the shared result
        // without starting another read or returning the obsolete rows.
        if (request !== cached) {
          request = cached;
          continue;
        }
        return state ? json(state.snapshot) :
          json({ error: 'Could not read the municipal archive. Check the collector and dev server log.' }, 503);
      }
    },
    verify() {
      // Never authorize a replay from a display snapshot. Concurrent replays
      // may share the same in-flight verification, each checking its own row.
      verification ??= refresh().finally(() => { verification = undefined; });
      return verification;
    },
  };
}

function expiredReader() {
  return json({ error: 'Municipal archive changed. Reload the drill console.' }, 409);
}

export function GET(request) {
  if (request && new URL(request.url).searchParams.get('follow') === 'municipal') {
    if (!municipalFollow) return json({ error: 'Municipal archive following is unavailable' }, 404);
    return municipalFollow.browse();
  }
  const bulletins = Object.fromEntries(Object.entries(SCENARIOS).filter(([, s]) => s.bulletins)
    .map(([key, s]) => [key, s.bulletins.filter(b => b.municipality.code === s.defaultArea)]));
  return json({
    bulletins,
    ...(municipalFollow && { municipalFollow: { followId: municipalFollow.followId, hazard: municipalFollow.hazard, areaCode: municipalFollow.areaCode } }),
    municipalTimelines: Object.fromEntries(Object.entries(SCENARIOS).filter(([, s]) => s.municipalTimelines)
      .map(([key, s]) => [key, s.municipalTimelines])),
    forecastAreas: { [windScenario]: windAreas.map(({code, name, district, districtCode}) =>
      ({ code, name, district, districtCode })) },
    ...(archiveVolcano && { volcanoHistory: {
      ...archiveVolcano,
      reports: archiveVolcano.reports.map(({ source, sourceSha256, issuedAt, infoType, municipalities }) => ({
        source, sourceSha256, issuedAt, infoType, areas: municipalities.map(({ code, name, warning, response }) =>
          ({ code, name, hasWarning: !!warning, hasResponse: !!response })),
      })),
    } }),
    ...(archiveWind && { windHistory: { archiveId: archiveWind.archiveId, areaCode: archiveWind.areaCode, range: archiveWind.range,
      pendingDownloads: archiveWind.pendingDownloads, retryPending: archiveWind.retryPending,
      oldestRetryAttemptJst: archiveWind.oldestRetryAttemptJst, reports: archiveWind.reports.map(
        ({ source, sourceSha256, issuedAt, eventId, serial, infoType, status, storm, notice }) => ({
          source, sourceSha256, issuedAt, eventId, serial, infoType, status, storm, noticeOnly: !!notice,
        })) } }),
    scenarios: {
      ...(archiveWind && { [archiveWindScenario]: 'Inspect archived typhoon forecasts' }),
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
  if (body.scenario === archiveVolcanoScenario) {
    if (!archiveVolcano || body.archiveId !== archiveVolcano.archiveId)
      return json({ error: 'Volcano archive changed. Reload the drill console.' }, 409);
    const report = archiveVolcano.reports.find(entry => entry.source === body.bulletinId);
    if (!report) return json({ error: 'Choose a report in this volcano archive' }, 400);
    const { municipalities, ...bulletin } = report;
    const municipality = municipalities.find(area => area.code === body.areaCode);
    if (municipalities.length ? !municipality : Object.hasOwn(body, 'areaCode'))
      return json({ error: 'Choose a municipality listed in this report' }, 400);
    return json({ ok: true, archiveId: archiveVolcano.archiveId, volcanoBulletin: { ...bulletin, municipality },
      events: [], previews: [], deliveries: [] });
  }
  if (body.scenario === archiveWindScenario) {
    if (!archiveWind || body.archiveId !== archiveWind.archiveId)
      return json({ error: 'Typhoon archive changed. Reload the drill console.' }, 409);
    const report = archiveWind.reports.find(r => r.source === body.bulletinId);
    if (!report || Object.hasOwn(body, 'areaCode')) return json({ error: 'Choose a bulletin from the loaded typhoon archive' }, 400);
    if (report.notice) return json({ ok: true, archiveId: archiveWind.archiveId, forecastNotice: report, events: [], previews: [], deliveries: [] });
    if (report.area?.code !== archiveWind.areaCode) return json({ error: 'Forecast area differs from the loaded archive.' }, 409);
    return previewForecast(report, archiveWind.archiveId);
  }
  if (body.scenario === windScenario) {
    const area = windAreas.find(a => a.code === body.areaCode);
    if (!area || Object.hasOwn(body, 'bulletinId')) return json({ error: 'Choose an area from the typhoon forecast' }, 400);
    // VPTA50 contains forecast probabilities. It supplies no warning level for the alert pipeline.
    return previewForecast({ ...windBulletin, area });
  }
  let scenario = Object.hasOwn(SCENARIOS, body.scenario) ? SCENARIOS[body.scenario] : null;
  if (body.scenario === followedScenario) {
    const reader = municipalFollow;
    if (!reader || reader.followId !== body.followId) return expiredReader();
    const state = await reader.verify();
    if (reader !== municipalFollow) return expiredReader();
    if (!state) return json({ error: 'Could not verify the municipal archive' }, 503);
    scenario = state.scenario;
  }
  if (Object.hasOwn(body, 'areaCode') && !scenario?.municipalTimelines)
    return json({ error: 'This scenario has no forecast area selector' }, 400);
  const choices = scenario?.bulletins;
  const code = Object.hasOwn(body, 'areaCode') ? body.areaCode : scenario?.defaultArea;
  const bulletin = choices?.find(b => b.id === body.bulletinId && b.municipality.code === code);
  if ((choices || Object.hasOwn(body, 'bulletinId')) && !bulletin) return json({ error: 'Choose a bulletin from this exercise' }, 400);
  if (body.scenario === followedScenario) {
    // The tab may have read an older snapshot. Compare the selection before any drill
    // work. Only the server's archived bulletin is passed to the event builder.
    const expected = body.expectedIssue;
    if (!bulletin || !expected || typeof expected !== 'object' || Array.isArray(expected) ||
        expected.id !== bulletin.id || expected.issuedAt !== bulletin.issuedAt ||
        expected.status !== bulletin.status || expected.level !== bulletin.level ||
        expected.previousLevel !== bulletin.previousLevel)
      return json({ error: 'Saved bulletin changed. Refresh and select it again.' }, 412);
  }
  const events = await buildDrill(body.scenario, bulletin, scenario).catch((e) => ({ error: e.message }));
  if (!events || events.error) return json({ error: events?.error || 'Unknown scenario' }, 400);

  const t0 = Date.now();
  const report = await handleEvents(events, { baseUrl: baseUrl(request) });
  return json({ ok: true, ...(bulletin && { bulletin }), ms: Date.now() - t0, ...report, deliveries: report.deliveries.map(({ error, ...d }) => d) });
}

// CORS preflight for the pages hosted at sunveda.tech/app/daiboju (headers come from server.mjs).
export function OPTIONS() {
  return new Response(null, { status: 204 });
}
