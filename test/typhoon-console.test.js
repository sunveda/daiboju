import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';

test('the typhoon console binds its request and hides stale or mismatched responses', async () => {
  const html = readFileSync(new URL('../public/demo.html', import.meta.url), 'utf8');
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
  const controls = new Map([...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) =>
    [id, { replaceChildren() {} }]));
  const get = id => controls.get(id);
  const scenario = 'jma-local-typhoon-history';
  const report = { source: 'saved.xml', issuedAt: '2020-09-30T04:00:00Z', serial: '13', eventId: 'A',
    status: '通常', infoType: '発表' };
  const windHistory = { archiveId: 'original', areaCode: '460031', reports: [report],
    pendingDownloads: 0, range: '2020-09-30' };
  let button, select, response, request;
  get('scen').append = () => {};
  await runInNewContext('(async () => {' + script + '\n})()', {
    window: {}, document: {
      getElementById: get, querySelectorAll: () => [],
      createElement(tag) {
        if (tag === 'button') return button = {};
        if (tag === 'select') return select = { add() {} };
        return { append() {} };
      },
    },
    AbortSignal, Option: class {},
    async fetch(url, options) {
      if (options.method !== 'POST') return Response.json({ scenarios: { [scenario]: 'Inspect' }, windHistory });
      request = JSON.parse(options.body);
      return response;
    },
  });
  select.value = report.source;
  const notice = { ok: true, archiveId: 'original', forecastNotice: { ...report, notice: 'Metadata only' } };
  const replay = async (body, status = 200) => {
    response = Response.json(body, { status });
    button.onclick();
    await setImmediate();
  };
  await replay(notice);
  assert.deepEqual(request, { scenario, bulletinId: report.source, archiveId: 'original' });
  assert.equal(get('bulletin-detail').hidden, false);
  for (const invalid of [
    { ...notice, archiveId: 'restarted' },
    { ...notice, archiveId: undefined },
    { ...notice, forecastNotice: { ...report, source: 'other.xml' } },
    { ...notice, forecastNotice: { ...report, serial: '14' } },
    { ...notice, forecast: report },
    { ok: true, archiveId: 'original', forecast: { ...report, area: { code: '472000' } } },
  ]) {
    await replay(invalid);
    assert.match(get('status').textContent, /Reload the drill console/);
    for (const id of ['forecast-origin', 'forecast', 'bulletin-detail']) assert.equal(get(id).hidden, true);
  }
  await replay({ error: 'Typhoon archive changed. Reload the drill console.' }, 409);
  assert.match(get('status').textContent, /Typhoon archive changed/);
  assert.equal(get('forecast').hidden, true);
});
