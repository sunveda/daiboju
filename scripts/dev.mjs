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
  const { SCENARIOS, archivedRainScenarios, archivedMunicipalHistory } = await import('../api/_lib/drills.js');
  const converter = join(root, 'scripts/build_jma_rain_drill.py');
  const load = params => JSON.parse(execFileSync('python3', [converter, ...params], {encoding:'utf8'}));
  if (option === '--rain-report' && args.length === 1) {
    const added = archivedRainScenarios(load(['--archived-warnings', '--', ...args]));
    Object.assign(SCENARIOS, added);
    console.log(`Archived report: ${Object.keys(added).length} newly issued municipal warning(s) available for replay.`);
  } else if (['--rain-history', '--landslide-history'].includes(option) && /^\d{7}$/.test(args[0]) && args.length >= 2) {
    const [code, ...files] = args;
    const hazard = option === '--landslide-history' ? 'landslide' : 'rain';
    const timeline = hazard === 'landslide' ? '--landslide-timeline' : '--archived-timeline';
    const history = load([timeline, code, '--', ...files]);
    SCENARIOS[`jma-local-${hazard}-history`] = archivedMunicipalHistory(history, hazard, true);
    console.log(`Archived ${hazard} history: ${history.bulletins.length} bulletin(s) for ${code}.`);
  } else {
    throw new Error('Usage: npm run dev -- --rain-report FILE or (--rain-history | --landslide-history) AREA_CODE FILE [FILE ...]');
  }
}

const { createServer } = await import('../server.mjs');
createServer().listen(Number(process.env.PORT), () =>
  console.log(`Daiboju dev server → http://localhost:${process.env.PORT}  (drill secret: ${process.env.DRILL_SECRET})`));
