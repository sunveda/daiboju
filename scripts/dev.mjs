// Local development: the production server with safe defaults (in-memory store, dry-run channels).
// Reads .env.local if present.  npm run dev  →  http://localhost:3000
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const envFile = join(root, '.env.local');
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
process.env.CHANNELS_DRY_RUN ??= '1';
process.env.SIGNUP_OPEN ??= '1';
process.env.DRILL_SECRET ||= 'drill';
process.env.INGEST_SECRET ||= 'ingest';
process.env.PORT ||= '3000';
process.env.ALLOWED_ORIGINS ||= `https://sunveda.tech,http://localhost:${process.env.PORT}`;

// Load local archives only from the operator's command line, before serving requests.
if (process.argv.length > 2) {
  const [option, ...args] = process.argv.slice(2);
  const { SCENARIOS, archivedRainScenarios, archivedMunicipalHistory, archivedAreaScenario } = await import('../api/_lib/drills.js');
  const load = (script, params) => JSON.parse(execFileSync('python3', [join(root, 'scripts', script), ...params],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
  const converter = 'build_jma_rain_drill.py';
  if (option === '--rain-report' && args.length === 1) {
    const added = archivedRainScenarios(load(converter, ['--archived-warnings', '--', ...args]));
    Object.assign(SCENARIOS, added);
    console.log(`Archived report: ${Object.keys(added).length} newly issued municipal warning(s) available for replay.`);
  } else if (['--rain-history', '--landslide-history'].includes(option) && /^\d{7}$/.test(args[0]) && args.length >= 2) {
    const [code, ...files] = args;
    const hazard = option === '--landslide-history' ? 'landslide' : 'rain';
    const timeline = hazard === 'landslide' ? '--landslide-timeline' : '--archived-timeline';
    const history = load(converter, [timeline, code, '--', ...files]);
    SCENARIOS[`jma-local-${hazard}-history`] = archivedMunicipalHistory(history, hazard, true);
    console.log(`Archived ${hazard} history: ${history.bulletins.length} bulletin(s) for ${code}.`);
  } else if (option === '--typhoon-history' && [3, 4].includes(args.length)) {
    const [database, area, start, end = start] = args;
    const history = load('archive_jma.py', ['typhoon-history', '--', database, area, start, end]);
    const range = start === end ? start : `${start} to ${end}`;
    const { configureWindArchive } = await import('../api/drill.js');
    configureWindArchive(history, range);
    console.log(`Archived typhoon wind forecasts for ${area}, ${range} JST: ${history.reports.length} report(s), ${history.pendingDownloads} pending product download(s).`);
  } else if (option === '--archive-areas' && [3, 4].includes(args.length)) {
    const [database, hazard, start, end = start] = args;
    const { municipalTimelines, pendingDownloads } = load('archive_jma.py', ['drill-areas', '--', database, hazard, start, end]);
    const count = municipalTimelines.reduce((total, group) => total + group.areas.length, 0);
    const range = start === end ? start : `${start} to ${end}`;
    const label = `Replay archived ${hazard} reports · ${count} municipal areas · ${range} JST · ${pendingDownloads} pending for this product`;
    SCENARIOS[`jma-local-${hazard}-areas`] = archivedAreaScenario(label, municipalTimelines, hazard);
    console.log(label);
  } else if (option === '--archive-history' && [4, 5].includes(args.length)) {
    const [database, hazard, code, start, end = start] = args;
    const history = load('archive_jma.py', ['drill-history', '--', database, hazard, code, start, end]);
    const scenario = archivedMunicipalHistory(history, hazard, true);
    const range = start === end ? start : `${start} to ${end}`;
    scenario.label += ` · ${range} JST · ${history.pendingDownloads} pending for this product`;
    SCENARIOS[`jma-local-${hazard}-history`] = scenario;
    console.log(`${scenario.label}. ${history.bulletins.length} bulletin(s), ${history.unlistedReports} report(s) in range omit this area.`);
  } else {
    throw new Error('Usage: npm run dev -- --rain-report FILE or (--rain-history | --landslide-history) AREA_CODE FILE [FILE ...] or --archive-history DATABASE (rain | landslide) AREA_CODE START_DATE [END_DATE] or --archive-areas DATABASE (rain | landslide) START_DATE [END_DATE] or --typhoon-history DATABASE AREA_CODE START_DATE [END_DATE]');
  }
}

const { createServer } = await import('../server.mjs');
createServer().listen(Number(process.env.PORT), () =>
  console.log(`Daiboju dev server → http://localhost:${process.env.PORT}  (drill secret: ${process.env.DRILL_SECRET})`));
