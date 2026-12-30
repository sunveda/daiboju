import { test } from 'node:test';
import assert from 'node:assert/strict';
import { html, runConsole } from './drill-console.js';
import { setImmediate } from 'node:timers/promises';

const report = { source: 'saved.xml', sourceSha256: 'a'.repeat(64), noticeOnly: true, issuedAt: '2020-09-30T04:00:00Z', serial: '13', eventId: 'A',
  status: '通常', infoType: '発表' };

async function openConsole(reports, queue = {}, { blockDownload = false } = {}) {
  const controls = new Map([...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) =>
    [id, { replaceChildren(...children) { this.children = children; },
      removeAttribute(name) { delete this[name]; } }]));
  const get = id => controls.get(id);
  const scenario = 'jma-local-typhoon-history';
  const windHistory = { archiveId: 'original', areaCode: '460031', reports,
    pendingDownloads: 0, range: '2020-09-30', ...queue };
  const buttons = [];
  const downloads = [];
  const files = new Map();
  let select, baseline, filter, response, request;
  get('scen').append = group => { get('scen').group = group; };
  await runConsole({
    Blob, URL: class extends URL {
      static createObjectURL(file) { files.set('blob:wind', file); return 'blob:wind'; }
      static revokeObjectURL(url) { files.delete(url); }
    },
    setTimeout(callback) { callback(); },
    window: {}, document: {
      getElementById: get, querySelectorAll: () => [],
      createElement(tag) {
        if (tag === 'select') {
          const field = {
            options: [],
            replaceChildren(...items) { this.options = items; },
            add(option) { this.options.push(option); },
            setAttribute(key, value) { this[key] = value; },
            focus() { this.focused = true; },
          };
          if (baseline) filter = field;
          else if (select) baseline = field;
          else select = field;
          return field;
        }
        const element = { append(...children) { this.children = children; } };
        if (tag === 'button') buttons.push(element);
        if (tag === 'a') element.click = () => {
          if (blockDownload) throw new Error('Downloads blocked');
          downloads.push({ name: element.download, file: files.get(element.href) });
        };
        return element;
      },
    },
    AbortSignal, Option: class { constructor(text, value) { Object.assign(this, {text, value}); } },
    async fetch(url, options) {
      if (options.method !== 'POST') return Response.json({ scenarios: { [scenario]: 'Inspect' }, windHistory });
      request = JSON.parse(options.body);
      return Array.isArray(response) ? response.shift() : response;
    },
  });
  const button = name => buttons.find(b => b.textContent === name);
  const replay = async (body, status = 200) => {
    response = Response.json(body, { status });
    button('Inspect').onclick();
    await setImmediate();
  };
  const compare = async (selected, earlier) => {
    response = [Response.json(selected), Response.json(earlier)];
    (button('Compare with previous saved forecast') || button('Compare with chosen earlier forecast')).onclick();
    await setImmediate();
  };
  return { select, baseline, filter, get, button, replay, compare, downloads, lastRequest: () => request };
}

test('empty typhoon periods still distinguish outstanding retries from first downloads', async () => {
  const { get, lastRequest } = await openConsole([], {
    pendingDownloads: 3, retryPending: 2, oldestRetryAttemptJst: null,
  });
  const group = get('scen').group;
  assert.equal(group.children.length, 2);
  assert.match(group.children[1].textContent, /0 saved reports.*3 pending downloads across this product.*Awaiting retry: 2.*Attempt time unavailable/);
  assert.equal(lastRequest(), undefined);
  const waiting = await openConsole([], { pendingDownloads: 1, retryPending: 0 });
  assert.equal(waiting.get('scen').group.children[1].textContent,
    '0 saved reports in this period · 1 pending download across this product.');
});

test('the typhoon console binds its request and hides stale or mismatched responses', async () => {
  const { select, get, replay, lastRequest } = await openConsole([report]);
  select.value = report.source;
  const notice = { ok: true, archiveId: 'original', forecastNotice: { ...report, notice: 'Metadata only' } };
  await replay(notice);
  assert.deepEqual(lastRequest(), { scenario: 'jma-local-typhoon-history', bulletinId: report.source, archiveId: 'original' });
  assert.equal(get('bulletin-detail').hidden, false);
  for (const invalid of [
    { ...notice, archiveId: 'restarted' },
    { ...notice, forecastNotice: { ...notice.forecastNotice, sourceSha256: 'c'.repeat(64) } },
    { ...notice, forecastNotice: { ...notice.forecastNotice, sourceSha256: undefined } },
    { ...notice, forecastNotice: { ...notice.forecastNotice, area: { code: '460031' } } },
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

const previous = { ...report, noticeOnly: false, storm: 'SAMPLE' };
const current = { ...previous, sourceSha256: 'b'.repeat(64), source: 'new.xml', serial: '14', issuedAt: '2020-09-30T07:00:00Z' };
function forecast(row, forecastStart, values) {
  const area = { name: 'Sample area', district: 'Sample district', districtCode: '460000', code: '460031',
    cumulative: [0, 0, 0, 0, 0], threeHourly: values };
  return { ok: true, archiveId: 'original', forecast: { ...row, forecastStart, area,
    intervalHours: 3, cumulativeHours: [24, 48, 72, 96, 120] } };
}

const reportBase = 'https://www.data.jma.go.jp/developer/xml/data/';
test('points to both exact JMA documents and removes stale links on selection or failure', async () => {
  const before = { ...previous, source: reportBase + '20200930_A-13.xml' };
  const after = { ...current, source: reportBase + '20200930_A-14.xml' };
  const { get, select, compare, replay } = await openConsole([before, after]);
  select.value = after.source;
  select.onchange();
  const early = forecast(before, '2020-09-30T12:00:00+09:00', Array(40).fill(0));
  const late = forecast(after, '2020-09-30T15:00:00+09:00', Array(40).fill(0));
  const checkLinks = (selected, earlier) => {
    assert.equal(get('forecast-link').href, selected);
    assert.equal(get('forecast-origin').hidden, !selected);
    assert.equal(get('wind-link').href, earlier);
    assert.equal(get('wind-origin').hidden, !earlier);
  };
  await compare(late, early);
  checkLinks(after.source, before.source);
  await replay(late);
  checkLinks(after.source);
  await compare(late, early);
  await compare(late, { ...early, archiveId: 'replaced' });
  checkLinks();
  await compare(late, early);
  select.value = before.source;
  select.onchange();
  checkLinks();
  await replay({ ok: true, archiveId: 'original', forecastNotice: { ...before, notice: 'Metadata only' } });
  checkLinks();
  assert.match(get('status').textContent, /did not match/);

  const savedNotice = { ...before, noticeOnly: true, notice: 'Area absent' };
  const tab = await openConsole([savedNotice]);
  tab.select.value = before.source;
  await tab.replay({ ok: true, archiveId: 'original', forecastNotice: savedNotice });
  assert.equal(tab.get('forecast-link').href, before.source);
  assert.ok(tab.get('bulletin-detail').textContent.includes(before.sourceSha256));
  await tab.replay(early);
  assert.equal(tab.get('forecast').hidden, true);
  assert.equal(tab.get('forecast-origin').hidden, true);
  assert.equal(tab.get('bulletin-detail').textContent, '');
});

test('rejects incomplete historical tables before inspection or comparison, even with matching source metadata', async () => {
  const { select, get, replay, compare } = await openConsole([previous, current]);
  select.value = current.source;
  select.onchange();
  const early = forecast(previous, '2020-09-30T03:00:00Z', Array(40).fill(0));
  const late = forecast(current, '2020-09-30T06:00:00Z', Array(40).fill(100));
  for (const change of [
    { intervalHours: 6 }, { forecastStart: '2020-09-30T06:00:00' }, { forecastStart: 'invalidZ' },
    { cumulativeHours: [24, 48, 72, 96] }, { cumulativeHours: [24, 48, 72, 96, 144] },
    ...[{ cumulative: [0] }, { cumulative: [0, 5, null, 10, 10] }, { cumulative: [0, 1, 2, 3, 101] },
      { threeHourly: Array(39).fill(5) }, { threeHourly: Array(40).fill(-1) },
      { threeHourly: Array(40).fill(1.5) }, { name: '' }, { districtCode: null }].map(fields =>
      ({area: { ...late.forecast.area, ...fields }})),
  ]) {
    await replay(late);
    assert.equal(get('forecast').hidden, false);
    await replay({ ...late, forecast: { ...late.forecast, ...change } });
    assert.equal(get('forecast').hidden, true);
    assert.match(get('status').textContent, /did not match/);
    assert.equal(get('forecast-summary').textContent, '');
    assert.deepEqual(get('forecast-cumulative').children, []);
    await compare(late, { ...early, forecast: { ...early.forecast, ...change } });
    assert.equal(get('wind-comparison').hidden, true);
    assert.equal(get('forecast').hidden, true);
  }
});

test('requires an exact saved document for each side and never compares metadata-only rows', async () => {
  const early = forecast(previous, '2020-09-30T03:00:00Z', Array(40).fill(0));
  const late = forecast(current, '2020-09-30T06:00:00Z', Array(40).fill(0));
  const { select, get, compare, replay } = await openConsole([previous, current]);
  select.value = current.source;
  select.onchange();
  await compare(late, early);
  assert.ok(get('wind-baseline').textContent.includes(previous.sourceSha256));
  assert.ok(get('forecast-source').textContent.includes(current.sourceSha256));
  await compare(late, { ...early, forecast: { ...early.forecast, sourceSha256: current.sourceSha256 } });
  assert.equal(get('wind-baseline').textContent, '');
  assert.equal(get('forecast-source').textContent, '');
  assert.equal(get('wind-comparison').hidden, true);
  await replay({ ...late, forecast: { ...late.forecast, sourceSha256: previous.sourceSha256 } });
  assert.equal(get('forecast').hidden, true);
  for (const sourceSha256 of [null, '', 'a'.repeat(63), 'z'.repeat(64)]) {
    const broken = { ...report, sourceSha256 };
    const tab = await openConsole([broken]);
    tab.select.value = broken.source;
    await tab.replay({ ok: true, archiveId: 'original', forecastNotice: { ...broken, notice: 'Metadata only' } });
    assert.equal(tab.get('bulletin-detail').hidden, true);
  }
  for (const index of [0, 1]) {
    const rows = [previous, current].map((r, i) => ({ ...r, noticeOnly: index === i }));
    const tab = await openConsole(rows);
    tab.select.value = current.source;
    tab.select.onchange();
    assert.equal(tab.button('Compare with previous saved forecast').hidden, true);
  }
});

test('displays the archived notice without linking an unrecognized document location', async () => {
  for (const source of ['saved.xml', 'https://example.invalid/data/name.xml',
    reportBase.replace('https:', 'http:') + 'name.xml', reportBase + '../name.xml',
    reportBase + 'name.xml?other', reportBase + 'name.xml#note', reportBase + 'nested/name.xml']) {
    const notice = { ...report, source };
    const { select, get, replay } = await openConsole([notice]);
    select.value = source;
    select.onchange();
    await replay({ ok: true, archiveId: 'original', forecastNotice: { ...notice, notice: 'Metadata only' } });
    assert.equal(get('bulletin-detail').hidden, false);
    assert.equal(get('forecast-origin').hidden, true);
    assert.equal(get('forecast-link').href, undefined);
  }
});

test('filters periods by start date in Japan, with partial days across the year boundary', async () => {
  const { select, get, replay, lastRequest } = await openConsole([previous]);
  select.value = previous.source;
  select.onchange();
  const table = forecast(previous, '2020-12-31T12:00:00Z', Array.from({length: 40}, (_, i) => i));
  await replay(table);
  const request = lastRequest();
  const filter = get('forecast-day');
  const rows = () => get('forecast-intervals').children;
  const choose = i => { filter.value = filter.children[i].value; filter.onchange(); };
  assert.equal(filter.children.length, 7);
  assert.equal(rows().length, 40);
  choose(1);
  assert.match(filter.value, /31 Dec 2020/);
  assert.equal(rows().length, 1);
  assert.match(rows()[0].children[0].textContent, /21:00.*1 Jan 2021.*00:00/);
  assert.equal(rows()[0].children[1].textContent, '0%');
  choose(2);
  assert.equal(rows().length, 8);
  assert.equal(rows()[0].children[1].textContent, '1%');
  choose(6);
  assert.equal(get('forecast-visible').textContent, 'Showing 7 of 40 periods.');
  assert.equal(rows().at(-1).children[1].textContent, '39%');
  assert.equal(get('forecast-cumulative').children.length, 5);
  choose(0);
  assert.equal(rows().length, 40);
  assert.equal(lastRequest(), request);
  choose(2);
  select.onchange();
  assert.equal(filter.onchange, null);
  assert.equal(filter.children.length, 0);
  assert.equal(rows().length, 0);
  await replay(table);
  assert.equal(filter.value, '');
  assert.equal(rows().length, 40);
});

test('filters events without renumbering or bypassing notices, and clears previous results', async () => {
  const other = { ...report, eventId: 'B', source: 'other.xml' };
  const exercise = { ...previous, status: '訓練', source: 'exercise.xml' };
  const cancel = { ...report, infoType: '取消', source: 'cancel.xml' };
  const tab = await openConsole([other, previous, exercise, current, cancel]);
  const { filter, select, baseline, get, button, compare, lastRequest } = tab;
  assert.deepEqual(filter.options.map(o => o.text), ['All events (5)', 'B · 通常 (1)', 'A · 通常 (3)', 'A · 訓練 (1)']);
  function narrow(value) {
    filter.value = value;
    filter.onchange();
    assert.equal(select.value, '');
    assert.equal(get('wind-comparison').hidden, true);
    assert.equal(baseline.options.length, 0);
  }
  narrow('1');
  assert.deepEqual(select.options.map(o => o.value), ['', previous.source, current.source, cancel.source]);
  assert.match(select.options[2].text, /Archive entry 4/);
  select.value = current.source;
  select.onchange();
  assert.match(baseline.options[0].text, /Archive entry 2/);
  assert.equal(lastRequest(), undefined);
  await compare(forecast(current, '2020-09-30T06:00:00Z', Array(40).fill(1)),
    forecast(previous, '2020-09-30T03:00:00Z', Array(40).fill(0)));
  assert.equal(get('wind-comparison').hidden, false);
  const sent = lastRequest();
  narrow('2');
  assert.deepEqual(select.options.map(o => o.value), ['', exercise.source]);
  select.value = current.source;
  button('Inspect').onclick();
  assert.equal(lastRequest(), sent);
  narrow('');
  assert.equal(select.options.length, 6);
  const gap = await openConsole([previous, { ...other, eventId: null }, current]);
  gap.filter.value = '0';
  gap.filter.onchange();
  gap.select.value = current.source;
  gap.select.onchange();
  assert.equal(gap.baseline.options.length, 0);
  assert.equal(gap.button('Compare with previous saved forecast').hidden, true);
  assert.equal((await openConsole([previous, current])).filter, undefined);
});

test('compares only identical absolute periods, preserving zero and excluding unshared endpoints', async () => {
  const { select, get, button, compare, lastRequest } = await openConsole([previous,
    { ...report, source: 'other.xml', eventId: 'B' }, current]);
  select.value = current.source;
  select.onchange();
  assert.equal(button('Compare with previous saved forecast').hidden, false);
  const early = forecast(previous, '2020-09-30T12:00:00+09:00', [97, 0, 56, ...Array(37).fill(0)]);
  const late = forecast(current, '2020-09-30T06:00:00Z', [10, 0, ...Array(37).fill(0), 83]);
  await compare(late, early);
  assert.equal(lastRequest().bulletinId, previous.source);
  assert.equal(get('wind-comparison').hidden, false);
  assert.match(get('wind-counts').textContent, /^2 of 39 shared/);
  const rows = get('wind-differences').children;
  assert.equal(rows.length, 2);
  assert.match(rows[0].children[0].textContent, /15:00.*18:00/);
  assert.deepEqual(rows.map(row => row.children.slice(1).map(cell => cell.textContent)), [['0%', '10%'], ['56%', '0%']]);
  const filter = get('forecast-day');
  filter.value = filter.children[2].value;
  filter.onchange();
  assert.equal(get('forecast-intervals').children.length, 8);
  assert.equal(get('wind-differences').children, rows);
  await compare(late, forecast(previous, early.forecast.forecastStart, [97, 10, ...Array(38).fill(0)]));
  assert.match(get('wind-counts').textContent, /^0 of 39 shared/);
  assert.equal(get('wind-changes').hidden, true);
  select.onchange();
  assert.equal(get('wind-comparison').hidden, true);
  assert.equal(get('wind-differences').children.length, 0);
});

test('keeps single-bulletin periods separate across both shift directions and clears stale coverage', async () => {
  const { select, get, compare } = await openConsole([previous, current]);
  select.value = current.source;
  select.onchange();
  const early = forecast(previous, '2020-09-30T09:00:00Z', [0, 11, ...Array(36).fill(9), 88, 99]);
  const late = start => forecast(current, start, [10, 20, ...Array(36).fill(9), 0, 100]);
  const single = get('wind-single');
  const rows = () => get('wind-single-rows').children;
  const data = () => rows().map(row => row.children.slice(1).map(cell => cell.textContent));
  await compare(late('2020-09-30T15:00:00Z'), early);
  assert.equal(single.hidden, false);
  assert.match(get('wind-single-summary').textContent, /^4 periods/);
  assert.match(get('wind-counts').textContent, /^4 of 38 shared/);
  assert.match(rows()[1].children[0].textContent, /21:00.*00:00/);
  assert.deepEqual(data(), [['Earlier','0%'], ['Earlier','11%'], ['Selected','0%'], ['Selected','100%']]);
  single.open = true;
  get('wind-day').value = get('wind-day').children[1].value;
  get('wind-day').onchange();
  assert.equal(rows().length, 4);
  await compare(late('2020-09-30T03:00:00Z'), early);
  assert.equal(single.open, false);
  assert.deepEqual(data(), [['Selected','10%'], ['Selected','20%'], ['Earlier','88%'], ['Earlier','99%']]);
  await compare(late('2020-09-30T18:00:00+09:00'), early);
  assert.equal(single.hidden, true);
  assert.equal(rows().length, 0);
  for (const reset of [() => select.onchange(), () => compare(late('2020-10-06T09:00:00Z'), early)]) {
    await compare(late('2020-09-30T12:00:00Z'), early);
    assert.equal(rows().length, 2);
    await reset();
    assert.equal(single.hidden, true);
    assert.equal(rows().length, 0);
    assert.equal(get('wind-single-summary').textContent, '');
  }
});

test('comparison refuses stale archives, wrong tables, shifted boundaries and incorrect probabilities', async () => {
  const { select, get, compare } = await openConsole([previous, current]);
  select.value = current.source;
  select.onchange();
  const early = forecast(previous, '2020-09-30T03:00:00Z', Array(40).fill(0));
  const late = forecast(current, '2020-09-30T06:00:00Z', Array(40).fill(5));
  for (const bad of [
    { ...early, archiveId: 'reloaded' }, late,
    ...[{ storm: 'other' }, { forecastStart: '2020-09-30T04:00:00Z' },
      { forecastStart: '2020-09-25T06:00:00Z' }, { intervalHours: 6 },
      ...[{ code: '472000' }, { name: 'different' }, { threeHourly: Array(39).fill(0) },
        { threeHourly: Array(40).fill(101) }].map(fields => ({area: { ...early.forecast.area, ...fields }}))
    ].map(fields => ({ ...early, forecast: { ...early.forecast, ...fields } })),
  ]) {
    await compare(late, bad);
    assert.equal(get('forecast').hidden, true);
    assert.equal(get('wind-comparison').hidden, true);
    assert.match(get('status').textContent, /Reload|Inspect the bulletins separately/);
  }
});

test('does not compare across corrections, unidentified notices, cancellations or tied issue times', async () => {
  for (const change of [{ infoType: '訂正' }, { infoType: '取消' }, { eventId: null },
    { status: null }, { issuedAt: current.issuedAt }]) {
    const { select, button } = await openConsole([previous, { ...previous, source: 'middle.xml', ...change }, current]);
    select.value = current.source;
    select.onchange();
    assert.equal(button('Compare with previous saved forecast').hidden, true);
  }
});

test('identifies tied wind notices and the selected bulletin without a replay', async () => {
  const correction = { ...report, source: 'correction.xml', infoType: '訂正' };
  const second = { ...correction, source: 'second.xml', sourceSha256: 'b'.repeat(64) };
  const cancellation = { ...report, source: 'cancel.xml', eventId: null, serial: null, infoType: '取消' };
  const { select, button, get, lastRequest } = await openConsole([previous, correction, second, cancellation]);
  const position = get('scen').group.children.find(child => child.role === 'status');
  assert.equal(select['aria-describedby'], position.id);
  assert.equal(position.hidden, true);
  assert.equal(new Set(select.options.map(option => option.text)).size, 5);
  select.value = previous.source;
  select.onchange();
  assert.ok(position.textContent.startsWith(select.options[1].text + '\n'));
  assert.match(position.textContent, /JST.*SAMPLE.*#13.*通常.*発表/);
  assert.doesNotMatch(position.textContent, /Metadata only/);
  for (const n of [2, 3]) {
    button('Next for this event').onclick();
    assert.equal(select.value, select.options[n].value);
    assert.ok(position.textContent.startsWith(select.options[n].text + '\n'));
    assert.match(position.textContent, /JST.*#13.*訂正.*Metadata only/);
    assert.ok(position.textContent.includes('Saved bulletin ' + n + ' of 3'));
  }
  select.value = cancellation.source;
  select.onchange();
  assert.match(position.textContent, /取消.*Metadata only/);
  assert.match(position.textContent, /Event ID or publication status unavailable/);
  assert.doesNotMatch(position.textContent, /#13|訂正/);
  select.value = '';
  select.onchange();
  assert.ok(position.hidden);
  assert.equal(position.textContent, '');
  assert.equal(lastRequest(), undefined);
});

test('filters shared wind periods by their JST start and reveals unchanged pairs independently', async () => {
  const { select, get, compare, lastRequest } = await openConsole([previous, current]);
  select.value = current.source;
  select.onchange();
  const early = forecast(previous, '2020-12-31T18:00:00+09:00', [98, 0, ...Array(37).fill(5), 6]);
  const late = forecast(current, '2020-12-31T12:00:00Z', [10, ...Array(37).fill(5), 0, 99]);
  await compare(late, early);
  const request = lastRequest();
  const day = get('wind-day');
  const include = get('wind-unchanged');
  const rows = () => get('wind-differences').children;
  const choose = i => { day.value = day.children[i].value; day.onchange(); };
  assert.equal(day.children.length, 7);
  assert.equal(include.checked, false);
  assert.equal(rows().length, 2);
  choose(1);
  assert.match(day.value, /31 Dec 2020/);
  assert.match(get('wind-counts').textContent, /^1 of 1 shared/);
  assert.match(rows()[0].children[0].textContent, /21:00.*1 Jan 2021.*00:00/);
  assert.deepEqual(rows()[0].children.slice(1).map(cell => cell.textContent), ['0%', '10%']);
  choose(2);
  assert.match(get('wind-counts').textContent, /^0 of 8 shared/);
  assert.equal(rows().length, 0);
  assert.equal(get('wind-changes').hidden, true);
  include.checked = true;
  include.onchange();
  assert.equal(get('wind-changes').hidden, false);
  assert.equal(rows().length, 8);
  assert.match(get('wind-caption').textContent, /Shared/);
  assert.deepEqual(rows()[0].children.slice(1).map(cell => cell.textContent), ['5%', '5%']);
  choose(6);
  assert.match(get('wind-counts').textContent, /^1 of 6 shared/);
  assert.equal(rows().length, 6);
  assert.deepEqual(rows().at(-1).children.slice(1).map(cell => cell.textContent), ['6%', '0%']);
  choose(0);
  assert.equal(rows().length, 39);
  assert.equal(get('forecast-intervals').children.length, 40);
  assert.equal(get('forecast-day').value, '');
  assert.equal(lastRequest(), request);
  choose(2);
  await compare(late, early);
  assert.equal(day.value, '');
  assert.equal(include.checked, false);
  assert.equal(rows().length, 2);
  assert.match(get('wind-caption').textContent, /Changed/);
  await compare(late, { ...early, archiveId: 'other' });
  assert.equal(day.children.length, 0);
  assert.equal(day.onchange, null);
  assert.equal(include.onchange, null);
  assert.equal(get('wind-counts').textContent, '');
  assert.equal(rows().length, 0);
});

test('finds ties for the largest change in either direction per JST date and excludes single coverage', async () => {
  const { select, get, compare, lastRequest } = await openConsole([previous, current]);
  select.value = current.source;
  select.onchange();
  const early = forecast(previous, '2020-12-31T18:00:00+09:00', [100, 0, 10, 3, ...Array(36).fill(5)]);
  const late = forecast(current, '2020-12-31T12:00:00Z', [10, 0, 4, ...Array(35).fill(5), 4, 100]);
  await compare(late, early);
  const request = lastRequest();
  const day = get('wind-day');
  const include = get('wind-unchanged');
  const largest = get('wind-largest');
  const rows = () => get('wind-differences').children;
  const counts = () => get('wind-counts').textContent;
  const choose = i => { day.value = day.children[i].value; day.onchange(); };
  include.checked = true;
  include.onchange();
  largest.checked = true;
  largest.onchange();
  assert.equal(include.disabled, true);
  assert.match(counts(), /4 of 39 shared periods changed. 2 higher, 2 lower. Largest difference was 10 percentage points. Showing 2/);
  assert.equal(rows().length, 2);
  assert.deepEqual(rows()[0].children.slice(1).map(cell => cell.textContent), ['0%', '10%']);
  assert.deepEqual(rows()[1].children.slice(1).map(cell => cell.textContent), ['10%', '0%']);
  choose(2);
  assert.equal(rows().length, 1);
  assert.match(counts(), /2 of 8 shared/);
  choose(3);
  assert.equal(rows().length, 0);
  assert.equal(get('wind-changes').hidden, true);
  assert.doesNotMatch(counts(), /Largest difference/);
  choose(6);
  assert.match(counts(), /1 percentage point\. Showing 1/);
  largest.checked = false;
  largest.onchange();
  assert.equal(include.disabled, false);
  assert.equal(rows().length, 6);
  assert.equal(lastRequest(), request);
  largest.checked = true;
  largest.onchange();
  select.onchange();
  assert.equal(largest.checked, false);
  assert.equal(largest.onchange, null);
  assert.equal(include.disabled, false);
});

test('filters shared increases and decreases by an inclusive minimum without changing the baseline', async () => {
  const { select, get, compare, lastRequest } = await openConsole([previous, current]);
  select.value = current.source;
  select.onchange();
  const early = forecast(previous, '2020-12-31T18:00:00+09:00', [100, 0, 10, 3, ...Array(36).fill(5)]);
  const late = forecast(current, '2020-12-31T12:00:00Z', [10, 0, 4, ...Array(35).fill(5), 4, 100]);
  await compare(late, early);
  const request = lastRequest();
  const minimum = get('wind-minimum');
  const day = get('wind-day');
  const include = get('wind-unchanged');
  const largest = get('wind-largest');
  const rows = () => get('wind-differences').children;
  const enter = value => { minimum.value = value; minimum.oninput(); };
  include.checked = true;
  include.onchange();
  enter('10');
  assert.equal(include.disabled, true);
  assert.match(get('wind-counts').textContent, /4 of 39 shared periods changed.*Showing 2/);
  assert.match(get('wind-caption').textContent, /^Changed/);
  assert.deepEqual(rows().map(row => row.children.slice(1).map(c => c.textContent)), [['0%', '10%'], ['10%', '0%']]);
  enter('1');
  assert.equal(rows().length, 4);
  largest.checked = true;
  largest.onchange();
  assert.equal(rows().length, 2);
  enter('100');
  assert.equal(rows().length, 0);
  assert.equal(get('wind-changes').hidden, true);
  assert.match(get('wind-counts').textContent, /Showing 0/);
  day.value = day.children[2].value;
  day.onchange();
  assert.equal(rows().length, 0);
  enter('10');
  assert.equal(rows().length, 1);
  for (const value of ['0', '-1', '1.5', '101', 'bad']) {
    enter(value);
    assert.equal(rows().length, 0);
    assert.equal(minimum.ariaInvalid, 'true');
    assert.match(get('wind-counts').textContent, /whole number from 1 to 100/);
  }
  minimum.validity = { badInput: true };
  enter('');
  assert.equal(rows().length, 0);
  minimum.validity.badInput = false;
  enter('');
  assert.equal(rows().length, 1);
  assert.equal(include.disabled, true);
  largest.checked = false;
  largest.onchange();
  assert.equal(include.disabled, false);
  assert.equal(rows().length, 8);
  assert.equal(lastRequest(), request);
  enter('2');
  select.onchange();
  assert.equal(minimum.oninput, null);
  assert.equal(minimum.value, '');
});

test('crossing a chosen probability requires one value below and one at or above it', async () => {
  const {select,get,compare,downloads,lastRequest} = await openConsole([previous,current]);
  select.value=current.source;
  select.onchange();
  const start='2020-12-31T12:00:00Z';
  await compare(forecast(current,start,[30,29,75,80,100,...Array(35).fill(0)]),
    forecast(previous,start,[28,30,30,100,77,...Array(35).fill(0)]));
  const request=lastRequest();
  const field=get('wind-crossing');
  const include=get('wind-unchanged');
  const largest=get('wind-largest');
  const direction=get('wind-direction');
  const save=get('wind-save');
  const rows=()=>get('wind-differences').children.length;
  const enter=value=>{field.value=value;field.oninput();};
  const record=async()=>{
    save.onclick();
    return JSON.parse(await downloads.at(-1).file.text());
  };
  include.checked=true;
  include.onchange();
  assert.equal(rows(),40);
  const stale=save.onclick;
  enter('30');
  stale();
  assert.equal(downloads.length,0);
  assert.equal(include.disabled,true);
  const pair=await record();
  assert.deepEqual(pair.periods.map(p=>p.changePoints),[2,-1]);
  assert.equal(pair.filters.crossingPercent,30);
  assert.equal(pair.countsBeforeChangeFilters.shared,40);
  largest.checked=true;
  largest.onchange();
  assert.deepEqual((await record()).periods.map(p=>p.changePoints),[2]);
  direction.value='lower';
  direction.onchange();
  assert.deepEqual((await record()).periods.map(p=>p.changePoints),[-1]);
  enter('100');
  assert.deepEqual((await record()).periods.map(p=>p.changePoints),[-20]);
  for(const value of ['0','101','1.5']){
    enter(value);
    assert.equal(field.ariaInvalid,'true');
    assert.equal(rows(),0);
    assert.equal(save.disabled,true);
    assert.equal(get('wind-file').disabled,true);
  }
  enter('1');
  assert.equal(rows(),0);
  assert.equal(field.ariaInvalid,null);
  enter('');
  direction.value='both';
  direction.onchange();
  largest.checked=false;
  largest.onchange();
  assert.equal(rows(),40);
  assert.equal((await record()).filters.crossingPercent,undefined);
  assert.equal(lastRequest(),request);
  enter('30');
  select.onchange();
  assert.equal(field.value,'');
  assert.equal(field.oninput,null);
});

test('filters direction before ranking ties and restores both directions on reset', async () => {
  const {select, get, compare, downloads, lastRequest} = await openConsole([previous,current]);
  select.value = current.source;
  select.onchange();
  const start = '2020-12-31T12:00:00Z';
  await compare(forecast(current, start, [15,8,8,9,...Array(36).fill(10)]),
    forecast(previous, start, Array(40).fill(10)));
  const request = lastRequest();
  const direction = get('wind-direction');
  const include = get('wind-unchanged');
  const largest = get('wind-largest');
  const min = get('wind-minimum');
  const save = get('wind-save');
  const count = () => get('wind-differences').children.length;
  const choose = value => {
    direction.value = value;
    direction.onchange();
  };
  include.checked = true;
  include.onchange();
  assert.equal(count(),40);
  const old = save.onclick;
  choose('lower');
  assert.equal(include.disabled,true);
  assert.equal(count(),3);
  old();
  assert.equal(downloads.length,0);
  largest.checked = true;
  largest.onchange();
  assert.equal(count(),2);
  save.onclick();
  const lower = JSON.parse(await downloads[0].file.text());
  assert.equal(lower.filters.direction,'lower');
  assert.equal(lower.filters.includeUnchanged,false);
  assert.deepEqual(lower.periods.map(p=>p.changePoints),[-2,-2]);
  assert.deepEqual(lower.countsBeforeChangeFilters,{shared:40,higher:1,lower:3,unchanged:36});
  min.value = '3';
  min.oninput();
  assert.equal(count(),0);
  assert.equal(save.disabled,true);
  assert.equal(get('wind-file').disabled,true);
  choose('higher');
  assert.equal(count(),1);
  save.onclick();
  const higher = JSON.parse(await downloads[1].file.text());
  assert.match(get('wind-counts').textContent,/Showing 1 increase\./);
  assert.equal(higher.filters.direction,'higher');
  assert.deepEqual(higher.periods.map(p=>p.changePoints),[5]);
  min.value = '';
  min.oninput();
  largest.checked = false;
  largest.onchange();
  choose('both');
  assert.equal(include.disabled,false);
  assert.equal(count(),40);
  assert.equal(lastRequest(),request);
  choose('lower');
  select.onchange();
  assert.equal(direction.value,'both');
  assert.equal(direction.onchange,null);
});

test('exports only visible paired wind periods and retires stale downloads', async () => {
  const {select, get, compare, downloads, lastRequest} = await openConsole([previous,current]);
  select.value = current.source;
  select.onchange();
  get('secret').value = 'private-secret';
  const early = forecast(previous, '2020-12-31T18:00:00+09:00', [100,0,10,3,...Array(36).fill(5)]);
  const late = forecast(current, '2020-12-31T12:00:00Z', [10,0,4,...Array(35).fill(5),4,100]);
  late.forecast.unused = 'private-metadata';
  await compare(late,early);
  const request = lastRequest();
  const save = get('wind-save');
  const note = get('wind-save-note');
  const min = get('wind-minimum');
  const day = get('wind-day');
  const include = get('wind-unchanged');
  const largest = get('wind-largest');
  const stale = save.onclick;
  include.checked = true;
  include.onchange();
  save.onclick();
  assert.equal((JSON.parse(await downloads[0].file.text())).periods.length,39);
  assert.match(note.textContent,/39 shared periods/);
  min.value = '10';
  min.oninput();
  assert.equal(note.textContent,'');
  stale();
  assert.equal(downloads.length,1);
  largest.checked = true;
  largest.onchange();
  save.onclick();
  assert.equal(downloads[1].name,'daiboju-drill-wind-460031.json');
  assert.equal(downloads[1].file.type,'application/json');
  const text = await downloads[1].file.text();
  assert.doesNotMatch(text,/private|saved\.xml|new\.xml|original/);
  const record = JSON.parse(text);
  assert.equal(record.format,'daiboju.drill.wind-comparison.v1');
  assert.equal(record.areaCode,'460031');
  assert.deepEqual(record.earlier,{sourceSha256: previous.sourceSha256,forecastStart:'2020-12-31T09:00:00.000Z'});
  assert.deepEqual(record.selected,{sourceSha256: current.sourceSha256,forecastStart:'2020-12-31T12:00:00.000Z'});
  assert.deepEqual(record.filters,{dateJst:null,minimumChangePoints:10,largestOnly:true,includeUnchanged:false});
  assert.deepEqual(record.countsBeforeChangeFilters,{shared:39,higher:2,lower:2,unchanged:35});
  assert.deepEqual(record.periods,[
    {start:'2020-12-31T12:00:00.000Z',end:'2020-12-31T15:00:00.000Z',earlierPercent:0,selectedPercent:10,changePoints:10},
    {start:'2020-12-31T15:00:00.000Z',end:'2020-12-31T18:00:00.000Z',earlierPercent:10,selectedPercent:0,changePoints:-10},
  ]);
  day.value = day.children[2].value;
  day.onchange();
  save.onclick();
  const subset = JSON.parse(await downloads[2].file.text());
  assert.equal(subset.filters.dateJst,'2021-01-01');
  assert.equal(subset.countsBeforeChangeFilters.shared,8);
  assert.deepEqual(subset.periods,[record.periods[1]]);
  for (const value of ['11','101']) {
    min.value = value;
    min.oninput();
    assert.equal(save.disabled,true);
    assert.equal(save.onclick,null);
    assert.equal(note.textContent,'');
  }
  min.value = '';
  min.oninput();
  const last = save.onclick;
  select.onchange();
  last();
  assert.equal(save.disabled,true);
  assert.equal(save.onclick,null);
  assert.equal(downloads.length,3);
  assert.equal(lastRequest(),request);
});

test('summarizes all shared starts by JST day and jumps to a filtered date without a replay', async () => {
  const {select, get, compare, downloads, lastRequest} = await openConsole([previous,current]);
  select.value = current.source;
  select.onchange();
  const early = forecast(previous, '2020-12-31T18:00:00+09:00', [100,0,10,3,...Array(36).fill(5)]);
  const late = forecast(current, '2020-12-31T12:00:00Z', [10,0,4,...Array(35).fill(5),4,100]);
  await compare(late,early);
  const request = lastRequest();
  const groups = get('wind-day-list').children, day = get('wind-day');
  day.focus = () => {day.focused=true;};
  assert.equal(groups.length,6);
  const labels = groups.map(item=>item.children[1].textContent);
  assert.match(groups[0].children[0].textContent,/31 Dec 2020/);
  assert.match(labels[0],/^1 of 1 changed · 1 higher · 0 lower · 0 unchanged. Largest difference: 10 percentage points/);
  assert.match(labels[1],/^2 of 8 changed · 1 higher · 1 lower · 6 unchanged. Largest difference: 10 percentage points/);
  assert.equal(labels[2],'0 of 8 changed · 0 higher · 0 lower · 8 unchanged.');
  assert.match(labels.at(-1),/^1 of 6 changed · 0 higher · 1 lower · 5 unchanged. Largest difference: 1 percentage point\./);
  const min = get('wind-minimum');
  min.value = '10';
  min.oninput();
  get('wind-save').onclick();
  get('wind-file').files = [downloads[0].file];
  await get('wind-file').onchange();
  assert.match(get('wind-check-note').textContent,/Exact match/);
  const jump = groups[1].children[0].onclick;
  jump();
  assert.equal(day.value,day.children[2].value);
  assert.equal(day.focused,true);
  assert.equal(min.value,'10');
  assert.equal(get('wind-differences').children.length,1);
  assert.equal(get('wind-check-note').textContent,'');
  get('wind-save').onclick();
  const saved = JSON.parse(await downloads[1].file.text());
  assert.equal(saved.filters.dateJst,'2021-01-01');
  assert.equal(saved.periods[0].changePoints,-10);
  groups[2].children[0].onclick();
  assert.equal(get('wind-save').disabled,true);
  assert.deepEqual(groups.map(item=>item.children[1].textContent),labels);
  get('wind-days').open=true;
  select.onchange();
  assert.equal(get('wind-days').open,false);
  assert.equal(get('wind-day-list').children.length,0);
  day.focused=false;
  jump();
  assert.equal(day.focused,false);
  assert.equal(get('wind-save').disabled,true);
  assert.equal(lastRequest(),request);
});

test('checks only the current wind export bytes locally and ignores superseded file reads', async () => {
  const {select, get, compare, downloads, lastRequest} = await openConsole([previous,current]);
  select.value = current.source;
  select.onchange();
  const early = forecast(previous, '2020-12-31T18:00:00+09:00', [100,0,10,3,...Array(36).fill(5)]);
  const late = forecast(current, '2020-12-31T12:00:00Z', [10,0,4,...Array(35).fill(5),4,100]);
  await compare(late,early);
  const request = lastRequest();
  get('wind-save').onclick();
  const file = downloads[0].file;
  const picker = get('wind-file'), note = get('wind-check-note');
  const read = value => {
    picker.files = value ? [value] : [];
    return picker.onchange();
  };
  const text = await file.text();
  await read(file);
  assert.match(note.textContent,/Exact match/);
  assert.equal(picker.value,'');
  await read(new Blob([text.replace(previous.sourceSha256,'f'.repeat(64))]));
  assert.match(note.textContent,/Different/);
  await read(new Blob([text.trimEnd()]));
  assert.match(note.textContent,/Different/);
  let opened = false;
  await read({size:file.size+1,arrayBuffer() { opened = true; }});
  assert.equal(opened,false);
  assert.match(note.textContent,/Different/);
  await read({size:file.size,arrayBuffer() { throw Error('private'); }});
  assert.match(note.textContent,/Could not check/);
  assert.doesNotMatch(note.textContent,/private/);
  await read(null);
  assert.equal(note.textContent,'');
  const delayed = () => {
    const {promise,resolve,reject} = Promise.withResolvers();
    const done = read({size:file.size,arrayBuffer:()=>promise});
    return {done,resolve,reject};
  };
  const first = delayed();
  await read(file);
  first.reject(Error('late'));
  await first.done;
  assert.match(note.textContent,/Exact match/);
  const second = delayed();
  const old = picker.onchange;
  const min = get('wind-minimum');
  min.value = '10';
  min.oninput();
  await old();
  second.resolve(await file.arrayBuffer());
  await second.done;
  assert.equal(note.textContent,'');
  await read(file);
  assert.match(note.textContent,/Different/);
  for (const value of ['11','101']) {
    min.value = value;
    min.oninput();
    assert.equal(picker.disabled,true);
    assert.equal(picker.onchange,null);
    assert.equal(note.textContent,'');
  }
  min.value = '';
  min.oninput();
  assert.equal(picker.disabled,false);
  const third = delayed();
  select.onchange();
  third.resolve(await file.arrayBuffer());
  await third.done;
  assert.equal(picker.disabled,true);
  assert.equal(picker.onchange,null);
  assert.equal(note.textContent,'');
  assert.equal(downloads.length,1);
  assert.equal(lastRequest(),request);
});

test('a blocked download leaves the visible comparison available without another inspection', async () => {
  const { select, get, compare, lastRequest, downloads } = await openConsole([previous, current], {}, { blockDownload: true });
  select.value = current.source;
  select.onchange();
  const start = '2020-09-30T12:00:00Z';
  await compare(forecast(current, start, Array(40).fill(10)), forecast(previous, start, Array(40).fill(20)));
  const request = lastRequest();
  get('wind-save').onclick();
  assert.match(get('wind-save-note').textContent, /Could not save/);
  assert.equal(get('wind-save').disabled, false);
  assert.equal(get('wind-differences').children.length, 40);
  assert.equal(downloads.length, 0);
  assert.equal(lastRequest(), request);
});

test('limits date choices to the actual overlap when the selected forecast starts earlier', async () => {
  const { select, get, compare } = await openConsole([previous, current]);
  select.value = current.source;
  select.onchange();
  await compare(forecast(current, '2020-12-31T12:00:00Z', Array(40).fill(0)),
    forecast(previous, '2021-01-01T00:00:00+09:00', Array(40).fill(0)));
  const day = get('wind-day');
  assert.equal(day.children.length, 6);
  assert.match(day.children[1].value, /1 Jan 2021/);
  assert.match(get('wind-counts').textContent, /^0 of 39 shared/);
  const include = get('wind-unchanged');
  include.checked = true;
  include.onchange();
  assert.equal(get('wind-differences').children.length, 39);
  select.onchange();
  assert.equal(include.checked, false);
  assert.equal(day.children.length, 0);
  assert.equal(get('wind-differences').children.length, 0);
});

const oldest = { ...previous, source: 'first.xml', issuedAt: '2020-09-30T01:00:00Z',
  serial: '12', sourceSha256: 'c'.repeat(64) };

test('selects an earlier archived forecast, resets stale results and checks both documents', async () => {
  const { select, baseline, get, compare, lastRequest } = await openConsole([
    oldest, { ...previous, source: 'other.xml', eventId: 'B' }, previous, current,
  ]);
  select.value = current.source;
  select.onchange();
  assert.deepEqual(baseline.options.map(o => o.value), [previous.source, oldest.source]);
  assert.equal(baseline.value, previous.source);
  baseline.value = oldest.source;
  baseline.onchange();
  assert.equal(lastRequest(), undefined);
  const latest = forecast(current, '2020-09-30T15:00:00+09:00', Array(40).fill(0));
  const first = forecast(oldest, '2020-09-30T09:00:00+09:00', Array(40).fill(1));
  await compare(latest, first);
  assert.equal(lastRequest().bulletinId, oldest.source);
  assert.match(get('wind-counts').textContent, /^38 of 38 shared/);
  assert.ok(get('wind-baseline').textContent.includes(oldest.sourceSha256));
  baseline.value = previous.source;
  baseline.onchange();
  assert.equal(get('wind-comparison').hidden, true);
  assert.equal(get('wind-baseline').textContent, '');
  assert.equal(lastRequest().bulletinId, oldest.source);
  await compare(latest, first);
  assert.match(get('status').textContent, /did not match/);
  select.value = previous.source;
  select.onchange();
  assert.equal(baseline.value, oldest.source);
  select.value = current.source;
  select.onchange();
  assert.equal(baseline.value, previous.source);
});

test('earlier choices stop at each intervening notice, storm change or ambiguous time', async () => {
  for (const barrier of [{ infoType: '訂正' }, { infoType: '取消' }, { eventId: null },
    { status: null }, { noticeOnly: true }, { storm: 'OTHER' }, { issuedAt: previous.issuedAt }]) {
    const middle = { ...previous, source: 'middle.xml', issuedAt: '2020-09-30T02:00:00Z', ...barrier };
    const { select, baseline, button, lastRequest } = await openConsole([oldest, middle, previous, current]);
    select.value = current.source;
    select.onchange();
    assert.deepEqual(baseline.options.map(o => o.value), [previous.source]);
    baseline.value = oldest.source;
    button('Compare with previous saved forecast').onclick();
    assert.equal(lastRequest(), undefined);
  }
});
