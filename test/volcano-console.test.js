import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import sample from './fixtures/jma/kusatsu-shirane.json' with { type: 'json' };

const [town, other] = sample.municipalities;
const normal = { source: 'https://www.data.jma.go.jp/developer/xml/data/fixture.xml',
  sourceSha256: sample.sourceSha256, issuedAt: sample.issuedAt, infoType: '発表', areas: [town, other] };
const revision = { source: 'local.xml', sourceSha256: 'a'.repeat(64), issuedAt: sample.issuedAt,
  infoType: '訂正', areas: [] };

async function openArchive(reports) {
  const html = readFileSync(new URL('../public/demo.html', import.meta.url), 'utf8');
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
  const element = () => ({
    children: [], selectedIndex: 0,
    append(...rows) { this.children.push(...rows); },
    add(row) { this.children.push(row); },
    replaceChildren(...rows) { this.children = rows; this.selectedIndex = 0; },
    removeAttribute(name) { delete this[name]; },
    get value() { return this.children[this.selectedIndex]?.value ?? ''; },
  });
  const fields = new Map([...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) => [id, element()]));
  const get = id => fields.get(id);
  const volcanoHistory = { archiveId: 'load', volcanoCode: '350', start: '2020-07-31', end: '2020-07-31',
    pendingDownloads: 2, retryPending: 1, reports };
  let response, request;
  await runInNewContext('(async () => {' + script + '\n})()', {
    window: {}, document: { getElementById: get, querySelectorAll: () => [], createElement: element },
    AbortSignal, Option: class { constructor(text, value) { Object.assign(this, { text, value }); } },
    async fetch(url, options) {
      if (options.method !== 'POST') return Response.json({ scenarios: {}, volcanoHistory });
      request = JSON.parse(options.body);
      return Response.json(response);
    },
  });
  return { get, async inspect(data, archiveId = 'load') {
    response = { ok: true, archiveId, volcanoBulletin: data, events: [], previews: [], deliveries: [] };
    await get('volcano-open').onclick();
    return request;
  } };
}

test('changing volcanic reports clears municipal details, source links and the selected area', async () => {
  const { get, inspect } = await openArchive([normal, revision]);
  const first = await inspect({ ...normal, volcano: sample.volcano, municipality: town });
  assert.equal(first.areaCode, town.code);
  assert.equal(first.archiveId, 'load');
  assert.equal(get('volcano-link').href, normal.source);
  assert.equal(get('volcano-changes').children.length, 3);
  assert.match(get('volcano-changes').children[1].children[1].textContent, /not listed/);
  get('volcano-issue').selectedIndex = 1;
  get('volcano-issue').onchange();
  assert.equal(get('volcano-report').hidden, true);
  assert.equal(get('volcano-area-field').hidden, true);
  assert.equal(get('volcano-changes').children.length, 0);
  const selected = await inspect({ ...revision, projectionNote: 'Source only.' });
  assert.equal(selected.bulletinId, revision.source);
  assert.equal(Object.hasOwn(selected, 'areaCode'), false);
  assert.equal(get('volcano-table').hidden, true);
  assert.equal(get('volcano-link').href, undefined);
  assert.equal(get('alert-lanes').hidden, true);
  assert.match(get('volcano-time').textContent, /Source only/);
});

test('the console withholds stale archive, volcano, municipality and report responses', async () => {
  const { get, inspect } = await openArchive([normal]);
  const data = { ...normal, volcano: sample.volcano, municipality: town };
  for (const [change, id] of [[{}, 'earlier'], [{ municipality: other }], [{ sourceSha256: 'other' }],
    [{ volcano: { areaCode: '315' } }], [{ source: 'different.xml' }], [{ infoType: '訂正' }]]) {
    await inspect({ ...data, ...change }, id);
    assert.equal(get('volcano-report').hidden, true);
    assert.match(get('status').textContent, /did not match/);
  }
});
