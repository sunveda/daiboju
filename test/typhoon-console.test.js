import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';

const report = { source: 'saved.xml', issuedAt: '2020-09-30T04:00:00Z', serial: '13', eventId: 'A',
  status: '通常', infoType: '発表' };

async function openConsole(reports) {
  const html = readFileSync(new URL('../public/demo.html', import.meta.url), 'utf8');
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
  const controls = new Map([...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) =>
    [id, { replaceChildren() {} }]));
  const get = id => controls.get(id);
  const scenario = 'jma-local-typhoon-history';
  const windHistory = { archiveId: 'original', areaCode: '460031', reports,
    pendingDownloads: 0, range: '2020-09-30' };
  const buttons = [];
  let select, response, request;
  get('scen').append = () => {};
  await runInNewContext('(async () => {' + script + '\n})()', {
    window: {}, document: {
      getElementById: get, querySelectorAll: () => [],
      createElement(tag) {
        if (tag === 'select') return select = { add() {}, focus() { this.focused = true; } };
        const element = { append() {} };
        if (tag === 'button') buttons.push(element);
        return element;
      },
    },
    AbortSignal, Option: class {},
    async fetch(url, options) {
      if (options.method !== 'POST') return Response.json({ scenarios: { [scenario]: 'Inspect' }, windHistory });
      request = JSON.parse(options.body);
      return response;
    },
  });
  const button = name => buttons.find(b => b.textContent === name);
  const replay = async (body, status = 200) => {
    response = Response.json(body, { status });
    button('Inspect').onclick();
    await setImmediate();
  };
  return { select, get, button, replay, lastRequest: () => request };
}

test('the typhoon console binds its request and hides stale or mismatched responses', async () => {
  const { select, get, replay, lastRequest } = await openConsole([report]);
  select.value = report.source;
  const notice = { ok: true, archiveId: 'original', forecastNotice: { ...report, notice: 'Metadata only' } };
  await replay(notice);
  assert.deepEqual(lastRequest(), { scenario: 'jma-local-typhoon-history', bulletinId: report.source, archiveId: 'original' });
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

test('wind navigation stays within the event and publication status and never inspects on its own', async () => {
  const correction = { ...report, source: 'correct.xml', infoType: '訂正' };
  const cancel = { ...report, source: 'cancel.xml', infoType: '取消', serial: null };
  const { select, get, button, replay, lastRequest } = await openConsole([
    report, { ...report, eventId: 'B', source: 'other.xml' },
    { ...report, status: '訓練', source: 'exercise.xml' }, correction,
    { ...cancel, source: 'unknown.xml', eventId: null }, cancel,
    { ...cancel, source: 'unknown2.xml', eventId: null },
  ]);
  const prev = button('Previous for this event');
  const next = button('Next for this event');
  function choose(value) {
    select.value = value;
    select.onchange();
  }
  assert.ok(prev.hidden && next.hidden);
  choose(report.source);
  assert.ok(prev.hidden && !next.hidden);
  next.onclick();
  assert.equal(select.value, correction.source);
  assert.ok(select.focused && !prev.hidden && !next.hidden);
  assert.equal(lastRequest(), undefined);
  await replay({ ok: true, archiveId: 'original', forecastNotice: { ...correction, notice: 'Metadata only' } });
  assert.equal(get('bulletin-detail').hidden, false);
  next.onclick();
  assert.equal(select.value, cancel.source);
  assert.ok(!prev.hidden && next.hidden);
  assert.equal(get('bulletin-detail').hidden, true);
  prev.onclick();
  assert.equal(select.value, correction.source);
  assert.equal(lastRequest().bulletinId, correction.source);
  for (const value of ['', 'unknown.xml', 'other.xml', 'exercise.xml']) {
    choose(value);
    assert.ok(prev.hidden && next.hidden);
  }
});
