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
  const [option, reportFile] = process.argv.slice(2);
  if (option !== '--rain-report' || !reportFile || process.argv.length !== 4)
    throw new Error('Usage: npm run dev -- --rain-report PATH_TO_ARCHIVED_XML');
  const input = execFileSync('python3', [
    join(root, 'scripts/build_jma_rain_drill.py'), '--archived-warnings', '--', reportFile,
  ], { encoding: 'utf8' });
  const { SCENARIOS, archivedRainScenarios } = await import('../api/_lib/drills.js');
  const added = archivedRainScenarios(JSON.parse(input));
  Object.assign(SCENARIOS, added);
  console.log(`Archived report: ${Object.keys(added).length} newly issued municipal warning(s) available for replay.`);
}

const { createServer } = await import('../server.mjs');
createServer().listen(Number(process.env.PORT), () =>
  console.log(`Daiboju dev server → http://localhost:${process.env.PORT}  (drill secret: ${process.env.DRILL_SECRET})`));
