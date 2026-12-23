import { randomBytes } from 'node:crypto';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

process.env.CHANNELS_DRY_RUN = '1';
process.env.DATA_KEY = randomBytes(32).toString('base64');
process.env.ALLOWED_ORIGINS = 'https://sunveda.tech';
const { createServer } = await import('../server.mjs');

let server, base;
before(async () => {
  server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('serves pages with clean URLs and health', async () => {
  assert.equal((await fetch(`${base}/`)).status, 200);
  const go = await fetch(`${base}/go`);
  assert.equal(go.status, 200);
  assert.equal(go.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(go.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(go.headers.get('permissions-policy'), 'geolocation=(self), camera=(), microphone=()');
  assert.match(go.headers.get('content-type'), /text\/html/);
  assert.equal((await fetch(`${base}/sw.js`)).headers.get('cache-control'), 'no-cache');
  assert.deepEqual(await (await fetch(`${base}/health`)).json(), { ok: true, listener: 'off' });
});

test('the served signup page selects exactly one manifest without copying invitation parameters', async () => {
  const page = await (await fetch(base + '/')).text();
  const script = page.match(/<script id="install-manifest">([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  assert.doesNotMatch(page, /<link\b[^>]*rel=["']manifest["']/i);
  for (const [search, expected] of [
    ['', 'manifest.webmanifest'],
    ['?other=drill', 'manifest.webmanifest'],
    ['?drill', 'drill.webmanifest'],
    ['?invite=example&drill=1', 'drill.webmanifest'],
  ]) {
    const links = [];
    const document = {
      createElement(tag) { assert.equal(tag, 'link'); return {}; },
      head: { append(link) { links.push(link); } },
    };
    runInNewContext(script, { location: { search }, URLSearchParams, document });
    assert.deepEqual(links, [{ rel: 'manifest', href: expected }]);
  }
});

test('the installable drill opens drill sign-up under the same deployment directory', async () => {
  const manifest = await fetch(base + '/drill.webmanifest');
  assert.match(manifest.headers.get('content-type'), /application\/manifest\+json/);
  const drill = await manifest.json();
  const normal = await (await fetch(base + '/manifest.webmanifest')).json();
  assert.equal(drill.display, 'standalone');
  assert.deepEqual(drill.icons, normal.icons);
  const nested = new URL('https://example.test/app/daiboju/drill.webmanifest');
  assert.equal(new URL(drill.start_url, nested).href, 'https://example.test/app/daiboju/?drill=1');
  assert.equal(new URL(normal.start_url, nested).search, '');
});

test('blocks path traversal and unknown API routes', async () => {
  assert.equal((await fetch(`${base}/..%2fserver.mjs`)).status, 404);
  assert.equal((await fetch(`${base}/api/_lib`)).status, 404);
  assert.equal((await fetch(`${base}/api/nope`)).status, 404);
});

test('CORS only for sunveda.tech on browser endpoints', async () => {
  const ok = await fetch(`${base}/api/config`, { headers: { Origin: 'https://sunveda.tech' } });
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://sunveda.tech');
  const other = await fetch(`${base}/api/config`, { headers: { Origin: 'https://evil.example' } });
  assert.equal(other.headers.get('access-control-allow-origin'), null);
  const pre = await fetch(`${base}/api/subscribe`, { method: 'OPTIONS', headers: { Origin: 'https://sunveda.tech' } });
  assert.equal(pre.status, 204);
  const ingest = await fetch(`${base}/api/ingest`, { method: 'POST', headers: { Origin: 'https://sunveda.tech' }, body: '{}' });
  assert.equal(ingest.headers.get('access-control-allow-origin'), null, 'server-to-server endpoints get no CORS');
});

test('municipal archive startup rejects invalid JST dates before opening a database', () => {
  const script = fileURLToPath(new URL('../scripts/dev.mjs', import.meta.url));
  for (const dates of [['2026-13-01'], ['2026-02-30'], ['0000-01-01'], ['2026-11-27', '']]) {
    const result = spawnSync(process.execPath, [script, '--follow-archive', 'unused.sqlite', 'rain', '4720900', ...dates],
      { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Error: Expected a date in YYYY-MM-DD form/);
  }
});
