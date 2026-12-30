import { test } from 'node:test';
import assert from 'node:assert/strict';
import { html, runConsole } from './drill-console.js';
import { setImmediate } from 'node:timers/promises';

// Exercise the actual console script with a local archive and no network or timers.
async function mountConsole(catalog = { scenarios: {} }, download = null, { clock = Date, initialRows } = {}) {
  const controls = new Map([...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) =>
    [id, { replaceChildren() { this.textContent = ''; }, removeAttribute(name) { delete this[name]; } }]));
  const get = id => controls.get(id);
  for (const id of ['joint-back', 'joint-count', 'joint-rain-selected', 'joint-rain-file', 'joint-landslide-selected', 'joint-landslide-file']) {
    get(id).focus = function () { this.focused = true; };
  }
  for (const id of ['joint-list', 'joint-jumps', 'joint-pairs', 'follow-absent-list', 'follow-current-list', 'follow-omissions-list', 'follow-sequence-list']) {
    if (get(id)) get(id).replaceChildren = function (...items) { this.items = items; };
  }
  const select = {
    options: [], selectedIndex: -1,
    replaceChildren(...items) { this.options = items; this.selectedIndex = items.length ? 0 : -1; },
    add(item) { this.options.push(item); },
    get value() { return this.options[this.selectedIndex]?.value ?? ''; },
    set value(id) { this.selectedIndex = this.options.findIndex(row => row.value === id); },
    focus() { this.focused = true; },
  };
  get('scen').append = function (group) {
    for (const control of group.children) if (control.id) controls.set(control.id, control);
  };
  controls.set('follow-bulletin', select);
  controls.set('joint-day', { options: [], value: '', replaceChildren(...items) { this.options = items; this.value = ''; } });
  controls.set('follow-omission-date', {
    options: [], value: '',
    replaceChildren(...items) { this.options = items; this.value = ''; },
  });
  controls.set('follow-day', {
    options: [], value: '',
    replaceChildren() { this.options = []; this.value = ''; },
    add(item) { this.options.push(item); },
  });
  get('follow-refresh').focus = function () { this.focused = true; };
  for (const lane of ['s1', 's2']) {
    get(lane).insertAdjacentHTML = function (_, html) { this.textContent += html; };
  }
  const issued = { id: 'a', issuedAt: '2026-11-27T10:00:00Z', status: '発表', level: 3 };
  const updated = { id: 'update', issuedAt: '2026-11-27T10:30:00Z', status: '継続', level: 4 };
  const cancelled = { id: 'b', issuedAt: '2026-11-27T11:00:00Z', status: '解除', level: null };
  let rows = initialRows === undefined ? [issued] : initialRows;
  let unlistedReports = 0;
  let queue = { pendingDownloads: 0, retryPending: 0 };
  let start = '2026-11-27', end = '2026-11-28';
  let followId = 'original';
  let refresh, replay, visibility;
  const calls = [];
  await runConsole({
    Date: clock, window: {}, URL: download?.urls ?? URL, Blob, setTimeout: download?.schedule, location: { href: 'https://daiboju.test/demo' }, document: { getElementById: get,
      addEventListener(name, fn) {
        if (name === 'visibilitychange') visibility = hidden => {
          this.hidden = hidden;
          return fn();
        };
      }, querySelectorAll: () => [], createElement: tag => tag === 'a' && download ? download.link : tag === 'select' ? {
      setAttribute(name, value) { this[name] = value; },
      options: [],
      replaceChildren() { this.options = []; this.value = ''; },
      add(item) { this.options.push(item); if (this.options.length === 1) this.value = item.value; },
    } : ({
      tag, children: [], focus() { this.focused = true; }, append(...items) { this.child = items.at(-1); this.children.push(...items); },
      setAttribute(name, value) { this[name] = value; },
    }) }, AbortSignal,
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    setInterval(fn) { refresh = fn; },
    async fetch(url, options) {
      calls.push(options.method ?? 'GET');
      if (options.method === 'POST') {
        const reply = await replay(JSON.parse(options.body));
        return reply instanceof Response ? reply : Response.json(reply);
      }
      if (url === '/api/drill') return Response.json({ ...catalog,
        municipalFollow: { followId, hazard: 'rain', areaCode: '4720900' } });
      if (rows instanceof Response) return rows;
      if (!rows) return new Response(null, { status: 503 });
      return Response.json({ followId, hazard: 'rain', bulletins: await rows, start, end, unlistedReports, ...queue, areaCode: '4720900' });
    },
  });
  await setImmediate();
  return { get, calls, select, issued, updated, cancelled, refresh, visibility,
    setRange(from, through) { start = from; end = through; },
    setQueue(value) { queue = value; },
    setUnlisted(value) { unlistedReports = value; },
    setRows(value) { rows = value; },
    setFollowId(value) { followId = value; },
    setReplay(handler) { replay = handler; },
  };
}

test('reported change filters grouped areas and issues without replaying or inferring changes', async () => {
  const north = { code: '1000001', name: 'North' };
  const south = { code: '1000002', name: 'South' };
  const east = { code: '1000003', name: 'East' };
  const entry = (id, level, previousLevel, status = '発表') =>
    ({ id, issuedAt: '2026-02-17T0' + id + ':00:00+09:00', level, previousLevel, status });
  const first = [entry('1', 2, null), entry('2', 4, null), entry('3', 4, 4, '継続'),
    entry('4', 3, null, '危険警報から警報'), entry('5', null, null, '発表警報・注意報はなし')];
  const second = [entry('1', 3, 2), entry('2', 4, 3), entry('3', 2, 4, '危険警報から注意報'),
    entry('4', null, 2, '解除')];
  const { get, calls, setReplay } = await mountConsole({
    scenarios: { sample: 'Replay example' },
    municipalTimelines: { sample: [{ areas: [north], bulletins: first }, { areas: [east, south], bulletins: second }] },
    bulletins: { sample: first.map(row => ({ ...row, municipality: north })) },
  });
  const filter = get('sample-change'), area = get('sample-municipality'), issue = get('sample-bulletin');
  const choose = (control, value) => { control.value = value; control.onchange(); };
  const values = control => Array.from(control.options, option => option.value);
  assert.equal(area.value, north.code);
  assert.deepEqual(Array.from(filter.options, o => o.text), ['All bulletins (3)', 'Any change (2)', 'Level rose (2)', 'Level fell (2)', 'Cancelled (2)']);
  const initial = calls.length;
  get('s1').textContent = 'previous result';
  choose(filter, 'escalation');
  assert.equal(get('s1').textContent, '');
  assert.deepEqual(values(area), [south.code, east.code]);
  assert.deepEqual(values(issue), ['1', '2']);
  choose(area, east.code);
  choose(issue, '2');
  choose(filter, 'all');
  assert.equal(issue.value, '2');
  assert.equal(area.value, east.code);
  assert.deepEqual(values(issue), ['1', '2', '3', '4']);
  choose(filter, 'downgrade');
  assert.deepEqual(values(issue), ['3']);
  assert.match(get('sample-selection').textContent, /East .*03:00:00.*Level 2 \(from level 4\)/);
  choose(filter, 'cancellation');
  assert.match(get('sample-selection').textContent, /East .*04:00:00.*Cancelled/);
  assert.deepEqual(values(area), [south.code, east.code]);
  assert.deepEqual(values(issue), ['4']);
  assert.equal(calls.length, initial);
  let selection;
  setReplay(body => { selection = body; return new Response(null, { status: 401 }); });
  await get('sample-preview').onclick();
  const expectedIssue = { ...second[3], municipality: east };
  assert.deepEqual(selection, { scenario: 'sample', areaCode: east.code, bulletinId: '4', expectedIssue });
  const jump = get('sample-preceding');
  jump.onclick();
  assert.equal(filter.value, 'all');
  assert.equal(area.value, east.code);
  await get('sample-preview').onclick();
  assert.deepEqual(selection, { scenario: 'sample', areaCode: east.code, bulletinId: '3',
    expectedIssue: { ...second[2], municipality: east } });
  jump.onclick();
  assert.equal(filter.value, 'cancellation');
  await get('sample-preview').onclick();
  assert.deepEqual(selection, { scenario: 'sample', areaCode: east.code, bulletinId: '4', expectedIssue });
  for (const stale of [null, { ...expectedIssue, level: 3 }, { ...expectedIssue, municipality: south },
    { ...expectedIssue, issuedAt: 'changed' }, { ...expectedIssue, sourceSha256: 'changed' }]) {
    setReplay(() => ({ ok: true, ms: 5, deliveries: [], events: [], bulletin: stale,
      previews: [{ stage: 1, pref: '00', lang: 'en', text: 'wrong replay' }] }));
    await get('sample-preview').onclick();
    assert.match(get('status').textContent, /Reload the drill console/);
    assert.equal(get('bulletin-detail').hidden, true);
    assert.equal(get('s1').textContent, '');
  }
  setReplay(() => ({ ok: true, ms: 5, deliveries: [], events: [], bulletin: expectedIssue, previews: [] }));
  await get('sample-preview').onclick();
  assert.equal(get('bulletin-detail').hidden, false);
  assert.match(get('bulletin-detail').textContent, /East .*cancellation/);
});

for (const hazard of ['rain', 'landslide']) {
  test('fixed ' + hazard + ' history filters issues locally and rejects a stale reply', async () => {
    const { default: archive } = await import('../api/_lib/jma-nago-' + hazard + '-history.json', { with: { type: 'json' } });
    const rows = archive.bulletins.map(row => ({ ...row, municipality: archive.municipality }));
    const { get, calls, setReplay } = await mountConsole({
      scenarios: { sample: 'Replay saved history' }, bulletins: { sample: rows },
    });
    const filter = get('sample-change'), issue = get('sample-bulletin');
    assert.equal(get('sample-municipality'), undefined);
    const initial = calls.length;
    const choose = value => { filter.value = value; filter.onchange(); };
    const counts = hazard === 'rain' ? [13, 4, 2, 1, 1] : [11, 3, 1, 1, 1];
    assert.deepEqual(Array.from(filter.options, o => o.text), ['All bulletins', 'Any change', 'Level rose', 'Level fell', 'Cancelled']
      .map((label, i) => label + ' (' + counts[i] + ')'));
    for (const [index, kind] of ['all', 'any', 'escalation', 'downgrade', 'cancellation'].entries()) {
      choose(kind);
      assert.equal(issue.options.length, counts[index]);
    }
    assert.match(issue.options[0].text, /^11-2[78] [0-9]{2}:[0-9]{2} · Cancelled$/);
    const cancellation = rows.find(row => row.status === '解除');
    const previous = get('sample-preceding');
    const sources = get('sample-sources');
    const [summary, selected, prior] = sources.children;
    assert.equal(sources.hidden, false);
    assert.match(summary.textContent, /Source XML/);
    assert.ok(selected.textContent.includes(cancellation.sourceSha256));
    const preceding = rows[rows.indexOf(cancellation) - 1];
    assert.ok(prior.textContent.includes(preceding.sourceSha256));
    assert.ok(prior.textContent.includes(preceding.issuedAt));
    assert.equal(previous.hidden, false);
    previous.onclick();
    assert.equal(filter.value, 'all');
    assert.equal(issue.value, rows[rows.indexOf(cancellation) - 1].id);
    assert.ok(selected.textContent.includes(preceding.sourceSha256));
    assert.ok(!prior.textContent.includes(cancellation.sourceSha256));
    assert.match(previous.textContent, /^Return to bulletin /);
    previous.onclick();
    assert.equal(filter.value, 'cancellation');
    assert.equal(issue.value, cancellation.id);
    assert.equal(issue.options.length, 1);
    choose('all');
    assert.equal(issue.value, cancellation.id);
    assert.match(get('sample-selection').textContent, /名護市 .*Cancelled/);
    assert.equal(calls.length, initial);
    let request;
    setReplay(body => {
      request = body;
      return { ok: true, bulletin: { ...cancellation, warning: 'different' }, previews: [], events: [], deliveries: [] };
    });
    await get('sample-preview').onclick();
    assert.deepEqual(request, { scenario: 'sample', bulletinId: cancellation.id, expectedIssue: cancellation });
    assert.match(get('status').textContent, /Reload the drill console/);
    assert.equal(get('bulletin-detail').hidden, true);
    setReplay(() => ({ ok: true, ms: 1, bulletin: cancellation, previews: [], events: [], deliveries: [] }));
    await get('sample-preview').onclick();
    assert.match(get('bulletin-detail').textContent, /名護市 .*cancellation/);
    assert.ok(get('bulletin-detail').textContent.includes(cancellation.sourceSha256));
    const after = calls.length;
    previous.onclick();
    assert.equal(get('bulletin-detail').hidden, true);
    assert.equal(calls.length, after);
    choose('any');
    assert.doesNotMatch(previous.textContent, /Return to bulletin/);
  });
}

test('source details follow the original area and clear missing or malformed digests', async () => {
  const area = { code: '1000001', name: 'North' };
  const row = (id, sourceSha256) => ({ id, issuedAt: '2026-02-17T0' + id + ':00:00+09:00',
    status: '発表', level: 3, previousLevel: 2, sourceSha256 });
  const prior = row('1', 'a'.repeat(64));
  const selected = row('2', 'b'.repeat(64));
  const { get, calls } = await mountConsole({
    scenarios: { sample: 'Archived reports' },
    municipalTimelines: { sample: [
      { areas: [area], bulletins: [prior, selected] },
      { areas: [{code: '1000002', name: 'East'}], bulletins: [row('1', '<bad>'), selected] },
      { areas: [{code: '1000003', name: 'West'}], bulletins: [row('2', 'c'.repeat(63))] },
    ] },
    bulletins: {sample: [prior, selected].map(r => ({...r, municipality: area}))},
  });
  const count = calls.length;
  const sources = get('sample-sources');
  const [, current, previous] = sources.children;
  assert.equal(previous.hidden, true);
  assert.ok(current.textContent.includes(prior.sourceSha256));
  const choose = (field, value) => { const el = get('sample-' + field); el.value = value; el.onchange(); };
  choose('bulletin', '2');
  assert.equal(previous.hidden, false);
  assert.ok(previous.textContent.includes(prior.sourceSha256));
  choose('municipality', '1000002');
  assert.ok(current.textContent.includes(selected.sourceSha256));
  assert.match(previous.textContent, /unavailable/);
  assert.ok(!previous.textContent.includes(prior.sourceSha256));
  assert.ok(!previous.textContent.includes('<bad>'));
  choose('municipality', '1000003');
  assert.equal(sources.hidden, true);
  assert.equal(current.textContent, '');
  assert.equal(previous.textContent, '');
  assert.equal(calls.length, count);
});

test('previous-level review counts areas or bulletins without inventing reported changes', async () => {
  const north = { code: '1000001', name: 'North' };
  const south = { code: '1000002', name: 'South' };
  const east = { code: '1000003', name: 'East' };
  const row = (id, status, level, previousLevel) => ({
    id, status, level, previousLevel, issuedAt: '2026-02-17T0' + id + ':00:00+09:00',
  });
  const rows = [
    row('1', '継続', 2, 2),
    row('2', '継続', 3, 3),
    row('3', '発表', 4, null),
    row('4', '解除', null, 3),
    row('5', '継続', 2, 2),
    row('6', '継続', 4, 4),
  ];
  const fixed = rows.map(entry => ({ ...entry, municipality: north }));
  const { get, calls } = await mountConsole({
    scenarios: { grouped: 'Areas', fixed: 'Single' },
    municipalTimelines: { grouped: [
      { areas: [south, north], bulletins: rows },
      { areas: [east], bulletins: [row('1', '発表', 3, null), rows[1]] },
    ] },
    bulletins: { grouped: fixed, fixed },
  });
  const before = calls.length;
  const choose = (el, value) => { el.value = value; el.onchange(); };
  const values = el => Array.from(el.options, o => o.value);
  for (const [key, count] of [['grouped', 2], ['fixed', 3]]) {
    const filter = get(key + '-change'), select = get(key + '-bulletin');
    const jump = get(key + '-preceding');
    assert.equal(filter.options.at(-1).text, 'Level mismatch (' + count + ')');
    choose(filter, 'any');
    assert.deepEqual(values(select), ['4']);
    choose(filter, 'mismatch');
    if (key === 'grouped') {
      const area = get(key + '-municipality');
      assert.deepEqual(values(area), [north.code, south.code]);
      choose(area, south.code);
    }
    assert.deepEqual(values(select), ['2', '4', '6']);
    choose(select, '4');
    assert.match(get(key + '-context').textContent, /4 of 6.*Level 4.*previous level 3/);
    assert.match(get('status').textContent, /archive/i);
    jump.onclick();
    assert.equal(filter.value, 'all');
    assert.equal(select.value, '3');
    jump.onclick();
    assert.equal(filter.value, 'mismatch');
    assert.equal(select.value, '4');
    if (key === 'grouped') assert.equal(get(key + '-municipality').value, south.code);
  }
  assert.equal(calls.length, before);
});

test('change context uses the preceding saved row for the selected area even when it is filtered out', async () => {
  const north = { code: '1000001', name: 'North' };
  const east = { code: '1000002', name: 'East' };
  const row = (id, status, level, previousLevel) => ({
    id, status, level, previousLevel, issuedAt: '2026-02-17T0' + id + ':00:00+09:00',
  });
  const rows = [
    row('1', '発表', 3, 2),
    row('2', '継続', 3, 3),
    row('3', '警報から注意報', 2, null),
    row('4', '発表', 4, 3),
    row('5', '発表警報・注意報はなし', null, null),
    row('6', '解除', null, 4),
  ];
  const { get, calls } = await mountConsole({
    scenarios: { sample: 'Local exercise' },
    municipalTimelines: { sample: [
      { areas: [north], bulletins: rows },
      { areas: [east], bulletins: [row('1', '継続', 3, null), rows[3]] },
    ] },
    bulletins: { sample: rows.map(r => ({ ...r, municipality: north })) },
  });
  const before = calls.length;
  const change = (field, value) => { const el = get('sample-' + field); el.value = value; el.onchange(); };
  const context = () => get('sample-context').textContent;
  change('change', 'any');
  assert.deepEqual(Array.from(get('sample-bulletin').options, o => o.value), ['1', '4', '6']);
  const back = get('sample-preceding');
  assert.equal(back.hidden, true);
  assert.match(context(), /1 of 6.*No earlier/);
  change('bulletin', '4');
  assert.match(context(), /4 of 6.*03:00:00.*Level 2/);
  assert.match(context(), /previous level 3.*incomplete/);
  back.onclick();
  assert.equal(get('sample-bulletin').value, '3');
  assert.equal(get('sample-change').value, 'all');
  assert.equal(get('sample-municipality').value, north.code);
  back.onclick();
  assert.equal(get('sample-bulletin').value, '4');
  assert.equal(get('sample-change').value, 'any');
  change('municipality', east.code);
  assert.match(context(), /2 of 2.*01:00:00.*Level 3/);
  back.onclick();
  assert.equal(get('sample-bulletin').value, '1');
  assert.equal(get('sample-municipality').value, east.code);
  assert.equal(back.hidden, false);
  assert.match(back.textContent, /Return to bulletin 2/);
  back.onclick();
  assert.equal(get('sample-bulletin').value, '4');
  assert.equal(get('sample-municipality').value, east.code);
  back.onclick();
  change('municipality', north.code);
  assert.equal(back.hidden, true);
  change('bulletin', '4');
  back.onclick();
  change('bulletin', '2');
  assert.equal(back.textContent, 'Select preceding bulletin');
  assert.match(context(), /2 of 6/);
  assert.doesNotMatch(context(), /incomplete/);
  change('municipality', north.code);
  change('change', 'cancellation');
  assert.match(context(), /6 of 6.*05:00:00.*No warning or advisory/);
  assert.doesNotMatch(context(), /incomplete/);
  change('change', 'all');
  assert.equal(get('sample-bulletin').value, '6');
  assert.equal(calls.length, before);
});

test('fixed issues within one minute keep distinct full timestamps', async () => {
  const rows = ['01', '30'].map(second => ({
    id: second, issuedAt: '2026-11-27T12:30:' + second + '+09:00', status: '解除', level: null,
    municipality: { name: 'Example', code: '1000001' }, sourceSha256: second,
  }));
  const { get } = await mountConsole({ scenarios: { sample: 'History' }, bulletins: { sample: rows } });
  const options = get('sample-bulletin').options;
  for (const [index, row] of rows.entries()) assert.ok(options[index].text.startsWith(row.issuedAt));
});

test('following municipal reports preserves selection and never replays on navigation', async () => {
  const { get, calls, select, issued, updated, cancelled, refresh, setRows, setFollowId } = await mountConsole();
  const position = () => get('follow-position').textContent;
  const previous = get('follow-previous');
  const next = get('follow-next');
  const latest = get('follow-latest');
  assert.equal(previous.hidden, true);
  assert.equal(next.hidden, true);
  next.onclick();
  previous.onclick();
  assert.match(position(), /Latest saved: .*19:00 JST.*発表/);
  assert.equal(select.value, '');
  latest.onclick();
  assert.equal(select.value, 'a');
  assert.equal(latest.hidden, true);
  get('s1').textContent = 'old preview';
  setRows([issued, updated, cancelled]);
  await refresh();
  assert.equal(select.value, 'a');
  assert.equal(get('s1').textContent, 'old preview');
  assert.match(position(), /1 of 3 .*2 newer saved bulletins$/);
  assert.equal(latest.hidden, false);
  latest.onclick();
  assert.equal(select.value, 'b');
  assert.equal(select.focused, true);
  assert.equal(get('s1').textContent, '');
  assert.match(position(), /3 of 3 .*Latest saved bulletin/);
  assert.equal(next.hidden, true);
  next.onclick();
  assert.equal(select.value, 'b');
  assert.equal(previous.hidden, false);
  get('s1').textContent = 'cancellation preview';
  select.focused = false;
  previous.onclick();
  assert.equal(select.value, 'update');
  assert.equal(select.focused, true);
  assert.equal(get('s1').textContent, '');
  assert.match(position(), /2 of 3 .*1 newer saved bulletin$/);
  assert.equal(latest.hidden, true);
  assert.equal(next.hidden, false);
  previous.onclick();
  assert.equal(previous.hidden, true);
  previous.onclick();
  assert.equal(select.value, 'a');
  next.onclick();
  assert.equal(select.value, 'update');
  setRows([updated, cancelled]);
  await refresh();
  assert.equal(select.value, 'update');
  assert.equal(previous.hidden, true);
  next.onclick();
  assert.equal(select.value, 'b');
  setRows(null);
  await get('follow-refresh').onclick();
  assert.equal(get('follow-choices').hidden, true);
  assert.equal(position(), '');
  assert.equal(previous.hidden, true);
  assert.equal(next.hidden, true);
  next.onclick();
  previous.onclick();
  assert.equal(select.selectedIndex, -1);
  setRows([]);
  await refresh();
  assert.equal(latest.hidden, true);
  setRows([cancelled]);
  await refresh();
  assert.equal(select.value, '');
  assert.match(position(), /20:00 JST.*解除/);
  latest.onclick();
  setFollowId('changed');
  await refresh();
  assert.equal(select.value, '');
  assert.equal(get('follow-choices').hidden, true);
  assert.match(get('follow-status').textContent, /Reload/);
  await refresh();
  assert.deepEqual(calls, Array(8).fill('GET'));
});

test('only displays a replay that matches the selected saved bulletin and municipality', async () => {
  const { get, calls, issued, setReplay, refresh, setRows } = await mountConsole();
  const bulletin = { ...issued, municipality: { code: '4720900', name: 'Sample' } };
  const valid = { ok: true, ms: 1, events: [], deliveries: [], previews: [], bulletin };
  const replay = get('follow-replay');
  const replies = [
    { bulletin: null }, { ok: false }, { forecastNotice: issued },
    ...[{ id: 'other' }, { issuedAt: '2026-11-27T11:00:00Z' }, { status: '解除' },
      { level: 4 }, { previousLevel: 2 }, { municipality: { code: '4720100' } }].map(change => ({ bulletin: { ...bulletin, ...change } })),
  ];
  const requests = [];
  for (const change of replies) {
    get('follow-latest').onclick();
    setReplay(body => { requests.push(body); return { ...valid, ...change }; });
    replay.onclick();
    await setImmediate();
    assert.match(get('status').textContent, /did not match/);
    assert.equal(get('follow-choices').hidden, true);
    const count = calls.length;
    replay.onclick();
    assert.equal(calls.length, count);
    assert.equal(get('bulletin-detail').hidden, true);
    assert.equal(get('s1').textContent, '');
    assert.equal(get('s2').textContent, '');
    await refresh();
  }
  assert.equal(requests.length, replies.length);
  for (const body of requests) assert.deepEqual(body, {
    scenario: 'jma-follow-municipality', bulletinId: 'a', followId: 'original', expectedIssue: issued, expectedPrevious: null,
  });
  get('follow-latest').onclick();
  setReplay(() => valid);
  replay.onclick();
  await setImmediate();
  assert.equal(get('bulletin-detail').hidden, false);
  assert.match(get('bulletin-detail').textContent, /Sample .*4720900/);
  assert.match(get('bulletin-detail').textContent, /No event stages/);
  assert.doesNotMatch(get('bulletin-detail').textContent, /below the alert threshold/);
  setRows([{ ...issued, level: 4 }]);
  await refresh();
  assert.equal(get('bulletin-detail').hidden, true);
  assert.equal(calls.filter(method => method === 'POST').length, replies.length + 1);
});

test('a late preceding bulletin retires a pending replay but keeps the current selection', async () => {
  const { get, select, issued, updated, cancelled, setReplay, refresh, setRows } = await mountConsole();
  const end = { ...cancelled, previousLevel: 4 };
  setRows([issued, end]);
  await refresh();
  get('follow-latest').onclick();
  assert.equal(get('follow-mismatch').hidden, false);
  let resolve, sent;
  const delayed = new Promise(done => { resolve = done; });
  setReplay(request => { sent = request; return delayed; });
  get('follow-replay').onclick();
  assert.deepEqual(sent.expectedPrevious, issued);
  setRows([issued, updated, end]);
  await refresh();
  assert.equal(select.value, end.id);
  assert.equal(get('follow-mismatch').hidden, true);
  const reply = { ok: true, ms: 1, events: [], deliveries: [], previews: [],
    bulletin: { ...end, municipality: { code: '4720900', name: 'Sample' } } };
  resolve(reply);
  await setImmediate();
  assert.equal(get('bulletin-detail').hidden, true);
  assert.match(get('status').textContent, /preceding saved bulletin changed/);
  setReplay(request => { sent = request; return reply; });
  get('follow-replay').onclick();
  await setImmediate();
  assert.deepEqual(sent.expectedPrevious, updated);
  assert.equal(get('bulletin-detail').hidden, false);
  // An unrelated earlier addition cannot invalidate the reviewed pair.
  setRows([{ ...issued, id: 'older', issuedAt: '2026-11-27T09:00:00Z' }, issued, updated, end]);
  await refresh();
  assert.equal(get('bulletin-detail').hidden, false);
  setRows([issued, { ...updated, level: 2 }, end]);
  await refresh();
  assert.equal(get('bulletin-detail').hidden, true);
});

test('a refresh invalidates a pending replay when the issue changes or becomes ambiguous', async () => {
  const { get, calls, issued, setReplay, refresh, setRows } = await mountConsole();
  let resolve;
  const delayed = new Promise(done => { resolve = done; });
  setReplay(() => delayed);
  get('follow-latest').onclick();
  get('follow-replay').onclick();
  setRows([{ ...issued, level: 4 }]);
  await refresh();
  resolve({ ok: true, ms: 1, events: [], deliveries: [], previews: [],
    bulletin: { ...issued, municipality: { code: '4720900', name: 'Sample' } } });
  await setImmediate();
  assert.equal(get('bulletin-detail').hidden, true);
  assert.match(get('status').textContent, /no longer available/);
  setRows([issued, { ...issued, level: 4 }]);
  await refresh();
  assert.equal(get('follow-choices').hidden, true);
  get('follow-replay').onclick();
  assert.deepEqual(calls, ['GET', 'GET', 'POST', 'GET', 'GET']);
});

test('moves only to reported level changes and cancellations without launching a replay', async () => {
  const { get, calls, select, refresh, setRows, setUnlisted, issued } = await mountConsole();
  const change = get('follow-change');
  const { default: history } = await import('../api/_lib/jma-nago-rain-history.json', { with: { type: 'json' } });
  const saved = history.bulletins;
  setRows(saved);
  setUnlisted(2);
  await refresh();
  assert.match(get('follow-status').textContent, /2 reports omitted this area/);
  assert.equal(change.hidden, true);
  select.selectedIndex = 1;
  select.onchange();
  assert.equal(change.hidden, false);
  get('s1').textContent = 'older preview';
  change.onclick();
  assert.equal(select.value, saved[4].id);
  assert.match(select.options[select.selectedIndex].text, /Level 3 → 4/);
  assert.equal(get('s1').textContent, '');
  assert.equal(select.focused, true);
  change.onclick();
  assert.equal(select.value, saved[11].id);
  assert.match(select.options[select.selectedIndex].text, /Level 4 → 2/);
  change.onclick();
  assert.equal(select.value, saved[12].id);
  assert.match(select.options[select.selectedIndex].text, /解除/);
  assert.equal(change.hidden, true);
  change.onclick();
  assert.equal(select.value, saved[12].id);

  setRows([issued, { ...issued, id: 'gap', issuedAt: '2026-11-27T11:00:00Z', previousLevel: null, level: 5 },
    { ...issued, id: 'none', issuedAt: '2026-11-27T12:00:00Z', previousLevel: null, level: null, status: '発表警報・注意報はなし' }]);
  setUnlisted(0);
  await refresh();
  select.selectedIndex = 1;
  select.onchange();
  assert.equal(change.hidden, true);
  assert.doesNotMatch(get('follow-status').textContent, /omitted this area/);
  setRows([issued, { ...issued, id: 'later', issuedAt: '2026-11-27T12:00:00Z', previousLevel: 3, level: 4 }]);
  await refresh();
  assert.equal(change.hidden, false);
  change.onclick();
  assert.equal(select.value, 'later');
  assert.deepEqual(calls, ['GET', 'GET', 'GET', 'GET', 'GET']);
});

test('cycles reported changes by kind without inferring missing levels or replaying stale entries', async () => {
  const { get, calls, select, refresh, setRows, setFollowId, issued, updated, cancelled } = await mountConsole();
  const panel = get('follow-movements');
  const rise = get('follow-rise'), fall = get('follow-fall'), stop = get('follow-cancelled');
  assert.equal(panel.hidden, true);
  const rows = [
    { ...issued, previousLevel: 2 },
    updated, // No previous level, even though the preceding report has one.
    { ...cancelled, previousLevel: 4 },
    { ...issued, id: 'lower', issuedAt: '2026-11-27T11:30:00Z', previousLevel: 4 },
    { ...updated, id: 'higher', issuedAt: '2026-11-27T12:00:00Z', previousLevel: 2 },
  ];
  setRows(rows);
  await refresh();
  assert.equal(panel.hidden, false);
  assert.equal(get('follow-movement-counts').textContent, 'Increases 2 · Decreases 1 · Cancellations 1');
  panel.open = true;
  const stale = rise.onclick;
  rise.onclick();
  assert.equal(select.value, issued.id);
  rise.onclick();
  assert.equal(select.value, 'higher');
  rise.onclick();
  assert.equal(select.value, issued.id);
  fall.onclick();
  assert.equal(select.value, 'lower');
  stop.onclick();
  assert.equal(select.value, cancelled.id);
  assert.equal(select.focused, true);
  setRows([updated, cancelled]);
  await refresh();
  assert.equal(panel.open, true);
  assert.equal(rise.hidden, true);
  assert.equal(fall.onclick, null);
  // The cancellation lost its previousLevel field, so it needs a fresh selection.
  assert.equal(select.value, '');
  stale();
  assert.equal(select.value, '');
  stop.onclick();
  assert.equal(select.value, cancelled.id);
  setRows(null);
  await refresh();
  assert.equal(panel.hidden, true);
  assert.equal(panel.open, false);
  assert.equal(stop.onclick, null);
  assert.equal(get('follow-movement-counts').textContent, '');
  setRows(rows);
  await refresh();
  assert.equal(panel.hidden, false);
  setFollowId('other');
  await refresh();
  assert.equal(panel.hidden, true);
  assert.equal(rise.onclick, null);
  assert.ok(calls.every(method => method === 'GET'));
});

test('checks exact changes bytes locally and ignores superseded reads and revised archives', async () => {
  let blob;
  const download = {
    urls: { createObjectURL(value) { blob = value; return 'blob:local'; } },
    link: { click() {} }, schedule() {},
  };
  const { get, calls, select, setRows, issued, cancelled, refresh } = await mountConsole(undefined, download);
  const picker = get('follow-change-file');
  const result = get('follow-change-result');
  const check = file => {
    picker.files = [file];
    return picker.onchange();
  };
  setRows([issued, cancelled]);
  await refresh();
  select.value = issued.id;
  get('follow-save-movements').onclick();
  await check(blob);
  assert.match(result.textContent, /Exact match/);
  assert.equal(picker.value, '');
  await refresh();
  assert.match(result.textContent, /Exact match/);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  bytes[bytes.length - 1] = 32;
  await check(new Blob([bytes]));
  assert.match(result.textContent, /Different/);
  let opened = false;
  await check({ size: blob.size + 1, arrayBuffer() { opened = true; } });
  assert.equal(opened, false);
  assert.match(result.textContent, /Different/);
  await check({ size: blob.size, arrayBuffer() { throw Error('private'); } });
  assert.equal(result.textContent, 'Cannot check this file. Try again.');
  let finish;
  const slow = () => check({ size: blob.size, arrayBuffer: () => new Promise(resolve => { finish = resolve; }) });
  const first = slow();
  await check(new Blob([bytes]));
  finish(await blob.arrayBuffer());
  await first;
  assert.match(result.textContent, /Different/);
  const second = slow();
  setRows([issued, { ...cancelled, previousLevel: 3 }]);
  await refresh();
  finish(await blob.arrayBuffer());
  await second;
  assert.equal(result.textContent, '');
  assert.equal(select.value, issued.id);
  await check(blob);
  assert.match(result.textContent, /Different/);
  setRows(null);
  await refresh();
  assert.equal(picker.onchange, null);
  assert.equal(result.textContent, '');
  assert.ok(calls.every(method => method === 'GET'));
});

test('identifies the other changes format only by exact bytes and clears old issuance advice', async () => {
  let blob;
  const download = {
    urls: { createObjectURL(value) { blob = value; return 'blob:local'; } },
    link: { click() {} }, schedule() {},
  };
  const { get, calls, select, issued, updated, setRows, setUnlisted, setQueue, refresh } =
    await mountConsole(undefined, download);
  setRows([issued, { ...updated, previousLevel: 3 }]);
  setQueue({ omissionTimes: [] });
  await refresh();
  select.value = issued.id;
  const option = get('follow-include-trace'), picker = get('follow-change-file');
  const choose = traced => { option.checked = traced; option.onchange(); };
  const check = file => { picker.files = [file]; return picker.onchange(); };
  const result = get('follow-change-result');
  const save = () => { get('follow-save-movements').onclick(); return blob; };
  const plain = save();
  choose(true);
  const traced = save();
  await check(plain);
  assert.match(result.textContent, /Different.*matches version 1.*Turn off/);
  assert.equal(option.checked, true);
  choose(false);
  await check(traced);
  assert.match(result.textContent, /Different.*matches version 2.*Turn on/);
  assert.equal(option.checked, false);
  const altered = new Uint8Array(await traced.arrayBuffer());
  altered[0] = 32;
  await check(new Blob([altered]));
  assert.equal(result.textContent, 'Different from the current changes export.');
  await check(traced);
  setUnlisted(1);
  setQueue({ omissionTimes: [{ issuedAt: '2026-11-27T19:15:00+09:00', count: 1 }] });
  await refresh();
  assert.equal(result.textContent, '');
  await check(traced);
  assert.equal(result.textContent, 'Different from the current changes export.');
  const revised = save();
  await check(revised);
  assert.match(result.textContent, /Exact match/);
  setUnlisted(0);
  setQueue({ omissionTimes: [] });
  await refresh();
  assert.match(result.textContent, /Exact match/);
  let finish;
  const pending = check({ size: traced.size, arrayBuffer: () => new Promise(resolve => { finish = resolve; }) });
  choose(true);
  finish(await traced.arrayBuffer());
  await pending;
  assert.equal(result.textContent, '');
  assert.equal(select.value, issued.id);
  assert.ok(calls.every(method => method === 'GET'));
});

test('traced changes preserve boundaries and invalidate checks on omission-only revisions', async () => {
  let blob;
  const download = {
    urls: { createObjectURL(value) { blob = value; return 'blob:local'; } },
    link: { click() {} }, schedule() {},
  };
  const { get, calls, setQueue, setUnlisted, setRows, issued, updated, cancelled, refresh } =
    await mountConsole(undefined, download);
  const option = get('follow-include-trace'), picker = get('follow-change-file');
  const result = get('follow-change-result');
  const check = file => { picker.files = [file]; return picker.onchange(); };
  const save = async () => {
    get('follow-save-movements').onclick();
    const text = await blob.text();
    assert.doesNotMatch(text, /private|archivePath|followId/);
    return JSON.parse(text);
  };
  const issue = { ...issued, previousLevel: 2, archivePath: 'private' };
  const rise = { ...updated, previousLevel: 3 };
  const stop = { ...cancelled, previousLevel: 4 };
  const post = { ...rise, id: 'post', issuedAt: '2026-11-27T11:10:00Z' };
  const clear = { id: 'clear', status: '発表警報・注意報はなし', issuedAt: '2026-11-27T11:20:00Z', level: null };
  setRows([issue, rise, stop, post, clear, { ...post, id: 'next', issuedAt: '2026-11-27T11:30:00Z' }]);
  setQueue({ omissionTimes: [] });
  await refresh();
  const original = await save();
  const v1 = blob;
  await check(v1);
  assert.match(result.textContent, /Exact match/);
  option.checked = true;
  option.onchange();
  assert.equal(result.textContent, '');
  assert.equal(get('follow-save-note').textContent, '');
  const traced = await save();
  assert.equal(traced.version, 2);
  assert.equal(download.link.download, 'daiboju-drill-changes-rain-4720900-v2.json');
  assert.deepEqual(traced.changes.slice(0, 3), original.changes.slice(0, 3).map(change =>
    ({ ...change, issuanceId: issued.id, issuancePosition: 1 })));
  assert.deepEqual(traced.changes.slice(3).map(row => row.issuanceGap), [
    { reason: 'after_cancellation', position: 3, bulletinId: stop.id },
    { reason: 'no_warning', position: 5, bulletinId: clear.id },
  ]);
  await check(v1);
  assert.match(result.textContent, /Different/);
  await check(blob);
  await refresh();
  assert.match(result.textContent, /Exact match/);
  setUnlisted(1);
  setQueue({ omissionTimes: [{ issuedAt: '2026-11-27T19:15:00+09:00', count: 1 }] });
  await refresh();
  assert.equal(result.textContent, '');
  const omitted = await save();
  for (const row of omitted.changes.slice(1, 3)) {
    assert.equal(row.issuanceId, null);
    assert.deepEqual(row.issuanceGap, { reason: 'area_omitted', position: 2, bulletinId: rise.id });
  }
  setQueue({});
  await refresh();
  assert.equal((await save()).changes[2].issuanceGap.reason, 'incomplete_omission_evidence');
  let finish;
  const pending = check({ size: blob.size, arrayBuffer: () => new Promise(resolve => { finish = resolve; }) });
  option.checked = false;
  option.onchange();
  finish(await blob.arrayBuffer());
  await pending;
  assert.equal(result.textContent, '');
  await check(v1);
  assert.match(result.textContent, /Exact match/);
  setRows(null);
  await refresh();
  assert.equal(option.onchange, null);
  assert.ok(calls.every(method => method === 'GET'));
});

test('exports only the current reported movements and checks previous levels against the full list', async () => {
  let blob, clicks = 0, cleanup, revoked;
  const download = {
    urls: {
      createObjectURL(value) { blob = value; return 'blob:local'; },
      revokeObjectURL(value) { revoked = value; },
    },
    link: { click() { clicks++; } },
    schedule(fn) { cleanup = fn; },
  };
  const { get, calls, select, refresh, setRows, issued, updated, cancelled } = await mountConsole(undefined, download);
  const save = get('follow-save-movements');
  assert.equal(save.onclick, null);
  setRows([{ ...issued, previousLevel: 2, archivePath: 'private' }, updated,
    { ...cancelled, previousLevel: 4, secret: 'private' }]);
  await refresh();
  const old = save.onclick;
  old();
  assert.equal(clicks, 1);
  assert.equal(blob.type, 'application/json');
  assert.equal(download.link.download, 'daiboju-drill-changes-rain-4720900.json');
  assert.equal(download.link.href, 'blob:local');
  const text = await blob.text();
  assert.doesNotMatch(text, /private|archivePath|secret|followId/);
  assert.deepEqual(JSON.parse(text), {
    kind: 'municipal-drill-changes', version: 1, hazard: 'rain', areaCode: '4720900', savedBulletins: 3,
    counts: { escalation: 1, downgrade: 0, cancellation: 1 },
    changes: [
      { position: 1, type: 'escalation', bulletin: { ...issued, previousLevel: 2 }, previousLevelMismatch: null },
      { position: 3, type: 'cancellation', bulletin: { ...cancelled, previousLevel: 4 }, previousLevelMismatch: false },
    ],
  });
  cleanup();
  assert.equal(revoked, 'blob:local');
  assert.equal(select.value, '');
  setRows([{ ...issued, previousLevel: 4 }, cancelled]);
  await refresh();
  old();
  assert.equal(clicks, 1);
  save.onclick();
  assert.equal(clicks, 2);
  const revised = JSON.parse(await blob.text());
  assert.equal(revised.counts.downgrade, 1);
  assert.equal(revised.changes[1].bulletin.previousLevel, null);
  download.urls.createObjectURL = () => { throw Error('private'); };
  save.onclick();
  assert.match(get('follow-save-note').textContent, /Could not start/);
  setRows(null);
  await refresh();
  assert.equal(save.onclick, null);
  assert.equal(get('follow-save-note').textContent, '');
  assert.ok(calls.every(method => method === 'GET'));
});

test('steps backwards through explicit changes and cancellations as the archive refreshes', async () => {
  const { get, calls, select, refresh, setRows, issued, cancelled } = await mountConsole();
  const back = get('follow-previous-change');
  const forward = get('follow-change');
  const start = { ...issued, previousLevel: 2 };
  const repeated = { ...issued, id: 'repeat', issuedAt: '2026-11-27T10:15:00Z', previousLevel: 3 };
  const gap = { ...issued, id: 'gap', issuedAt: '2026-11-27T10:30:00Z', previousLevel: null, level: 5 };
  const latest = { ...issued, id: 'latest', issuedAt: '2026-11-27T12:00:00Z', previousLevel: null };
  setRows([start, repeated, gap, cancelled, latest]);
  await refresh();
  assert.equal(back.hidden, true);
  back.onclick();
  assert.equal(select.value, '');
  get('follow-latest').onclick();
  assert.equal(back.hidden, false);
  back.onclick();
  assert.equal(select.value, cancelled.id);
  assert.equal(forward.hidden, true);
  get('s1').textContent = 'stale preview';
  select.focused = false;
  back.onclick();
  assert.equal(select.value, start.id);
  assert.equal(select.focused, true);
  assert.equal(get('s1').textContent, '');
  assert.equal(back.hidden, true);
  back.onclick();
  assert.equal(select.value, start.id);
  forward.onclick();
  assert.equal(select.value, cancelled.id);
  setRows([repeated, gap, cancelled, latest]);
  await refresh();
  assert.equal(select.value, cancelled.id);
  assert.equal(back.hidden, true);
  setRows([start, gap, cancelled, latest]);
  await refresh();
  assert.equal(back.hidden, false);
  back.onclick();
  assert.equal(select.value, start.id);
  assert.deepEqual(calls, ['GET', 'GET', 'GET', 'GET', 'GET']);
});

test('shows retries within the product backlog even when the selected bulletin stays unchanged', async () => {
  const { get, calls, select, refresh, setQueue, setRows } = await mountConsole();
  const status = () => get('follow-status').textContent;
  get('follow-latest').onclick();
  setQueue({ pendingDownloads: 5, retryPending: 2, oldestRetryAttemptMs: Date.parse('2026-11-27T15:08:00Z') });
  await refresh();
  assert.match(status(), /5 pending for this product \(including 2 awaiting retry\)/);
  assert.equal(select.value, 'a');
  assert.match(status(), /oldest retry last attempted 28 Nov 2026(?:,| at) 00:08 JST/);
  setQueue({ pendingDownloads: 3, retryPending: 0 });
  await refresh();
  assert.doesNotMatch(status(), /awaiting retry|oldest retry last attempted/);
  assert.equal(select.value, 'a');
  setRows([]);
  setQueue({ pendingDownloads: 1, retryPending: 1, oldestRetryAttemptMs: Number.MAX_SAFE_INTEGER });
  await refresh();
  assert.doesNotMatch(status(), /oldest retry last attempted/);
  assert.match(status(), /0 saved for this area · 1 pending for this product \(including 1 awaiting retry\)/);
  assert.deepEqual(calls, ['GET', 'GET', 'GET', 'GET', 'GET']);
});

test('repeated read failures restore only the same issue at its new position without replaying', async () => {
  const { get, calls, select, issued, updated, cancelled, refresh, setRows } = await mountConsole();
  setRows([updated, cancelled]);
  await refresh();
  select.value = updated.id;
  select.onchange();
  for (const failed of [null, null, [updated, updated], [{ ...updated, id: '' }], [{ ...updated, issuedAt: 'invalid' }]]) {
    setRows(failed);
    await refresh();
    assert.equal(get('follow-choices').hidden, true);
    assert.equal(select.value, '');
    assert.equal(get('follow-position').textContent, '');
    get('follow-replay').onclick();
  }
  setRows([issued, updated, cancelled]);
  await get('follow-refresh').onclick();
  assert.equal(select.value, updated.id);
  assert.match(get('follow-position').textContent, /2 of 3/);
  assert.match(get('follow-status').textContent, /Selection restored/);
  assert.equal(get('follow-choices').hidden, false);
  assert.equal(get('bulletin-detail').textContent || '', '');
  get('follow-previous').onclick();
  await refresh();
  assert.equal(select.value, issued.id);
  assert.doesNotMatch(get('follow-status').textContent, /Selection restored/);
  assert.ok(calls.every(method => method === 'GET'));
});

test('a changed or missing municipal issue ends recovery even when the old ID later returns', async () => {
  for (const change of [null, { id: 'new' }, { issuedAt: '2026-11-27T11:30:00Z' },
    { status: '継続' }, { level: 4 }, { previousLevel: 2 }]) {
    for (const interrupted of [false, true]) {
      const { get, calls, select, issued, refresh, setRows } = await mountConsole();
      get('follow-latest').onclick();
      if (interrupted) {
        setRows(null);
        await refresh();
      }
      setRows(change ? [{ ...issued, ...change }] : []);
      await refresh();
      assert.equal(select.value, '');
      assert.match(get('follow-status').textContent, /changed or disappeared/);
      setRows([issued]);
      await refresh();
      assert.equal(select.value, '');
      get('follow-replay').onclick();
      assert.ok(calls.every(method => method === 'GET'));
    }
  }
});

test('a changed reader response expires an interrupted selection and stops refreshes', async () => {
  const { get, calls, select, issued, refresh, setRows } = await mountConsole();
  get('follow-latest').onclick();
  assert.equal(select.value, issued.id);
  setRows(null);
  await refresh();
  setRows(new Response(null, { status: 409 }));
  await refresh();
  assert.equal(get('follow-refresh').hidden, true);
  assert.equal(select.value, '');
  assert.match(get('follow-status').textContent, /Reload/);
  const count = calls.length;
  setRows([issued]);
  await refresh();
  assert.equal(calls.length, count);
  assert.ok(!calls.includes('POST'));
});

test('restoring a selection never revives an in-flight result and a different archive expires it', async () => {
  const { get, calls, select, issued, refresh, setRows, setReplay, setFollowId } = await mountConsole();
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  setReplay(() => pending);
  get('follow-latest').onclick();
  get('follow-replay').onclick();
  setRows(null);
  await refresh();
  setRows([issued]);
  await refresh();
  assert.equal(select.value, issued.id);
  finish({ ok: true, ms: 1, deliveries: [], previews: [], events: [],
    bulletin: { ...issued, municipality: { code: '4720900', name: 'Sample' } } });
  await setImmediate();
  assert.equal(get('bulletin-detail').hidden, true);
  assert.match(get('status').textContent, /replay was cleared/);
  setRows(null);
  await refresh();
  setFollowId('new-reader');
  setRows([issued]);
  await refresh();
  assert.equal(get('follow-refresh').hidden, true);
  assert.equal(select.value, '');
  assert.match(get('follow-status').textContent, /Reload/);
  assert.equal(calls.filter(method => method === 'POST').length, 1);
});

test('a contradictory status anywhere in the archive suspends selection and replay', async () => {
  const { get, calls, select, issued, updated, refresh, setRows } = await mountConsole();
  get('follow-latest').onclick();
  for (const change of [
    { status: '解除' }, { status: 'unknown' }, { level: '4' }, { level: null },
    { previousLevel: 6 }, { status: '危険警報から警報', level: 3, previousLevel: 5 },
    { status: '発表警報・注意報はなし', level: null, previousLevel: 3 },
  ]) {
    setRows([issued, { ...updated, ...change }]);
    await refresh();
    assert.equal(get('follow-choices').hidden, true);
    assert.equal(select.options.length, 0);
    assert.equal(get('follow-position').textContent, '');
    assert.match(get('follow-status').textContent, /could not be read/);
    get('follow-replay').onclick();
    setRows([issued, { ...updated, status: '危険警報から警報', level: 3 }]);
    await refresh();
    assert.equal(select.value, issued.id);
    assert.equal(select.options.length, 3);
  }
  assert.ok(calls.every(method => method === 'GET'));
});

test('rejects ambiguous timelines before restoring a bulletin and orders timestamps across time zones', async () => {
  const { get, calls, select, issued, updated, refresh, setRows } = await mountConsole();
  get('follow-latest').onclick();
  for (const invalid of [
    '',
    [updated, issued],
    [issued, { ...updated, issuedAt: '2026-11-31T10:30:00Z' }],
    [issued, { ...updated, issuedAt: '2026-11-27T24:00:00Z' }],
    [issued, { ...updated, issuedAt: '2026-11-28Z' }],
    [issued, { ...updated, issuedAt: '2026-11-27T19:00:00+09:00' }],
    [issued, { ...updated, issuedAt: '2026-11-27T10:30:00' }],
    [issued, { ...updated, id: issued.id }],
  ]) {
    setRows(invalid);
    await refresh();
    assert.equal(get('follow-choices').hidden, true);
    assert.equal(get('follow-forget').hidden, false);
    assert.equal(get('follow-position').textContent, '');
    get('follow-replay').onclick();
  }
  setRows([issued, { ...updated, issuedAt: '2026-11-27T05:30:00-05:00' }]);
  await refresh();
  assert.equal(select.value, issued.id);
  assert.equal(get('follow-forget').hidden, true);
  assert.match(get('follow-position').textContent, /1 newer saved bulletin/);
  assert.ok(calls.every(method => method === 'GET'));
});

test('forgetting during a read prevents restoration without replay or another request', async () => {
  const { get, calls, select, issued, refresh, setRows } = await mountConsole();
  const forget = get('follow-forget');
  setRows(null);
  await refresh();
  assert.equal(forget.hidden, true);
  setRows([issued]);
  await refresh();
  get('follow-latest').onclick();
  setRows(null);
  await refresh();
  assert.equal(forget.hidden, false);
  setRows([issued]);
  const pending = refresh();
  const before = calls.slice();
  forget.onclick();
  assert.equal(get('follow-refresh').focused, true);
  assert.match(get('follow-status').textContent, /selection forgotten/);
  assert.equal(forget.hidden, true);
  await pending;
  assert.deepEqual(calls, before);
  assert.equal(select.value, '');
  assert.equal(get('follow-choices').hidden, false);
  assert.doesNotMatch(get('follow-status').textContent, /restored/);
  await refresh();
  assert.equal(select.value, '');
  get('follow-latest').onclick();
  assert.equal(select.value, issued.id);
  assert.ok(calls.every(method => method === 'GET'));
});

test('rejected replay needs a new read and explicit selection even if a previous refresh finishes late', async () => {
  for (const status of [400, 412, 503]) {
    const { get, calls, select, issued, refresh, setRows, setReplay } = await mountConsole();
    get('follow-latest').onclick();
    let finish;
    setRows(new Promise(resolve => { finish = resolve; }));
    const oldRead = refresh();
    setReplay(() => new Response(null, { status }));
    get('follow-replay').onclick();
    await setImmediate();
    assert.match(get('status').textContent, /could not be verified/);
    assert.equal(get('follow-choices').hidden, true);
    assert.equal(get('follow-forget').hidden, true);
    finish([issued]);
    await oldRead;
    assert.equal(get('follow-choices').hidden, true);
    get('follow-replay').onclick();
    setRows([issued]);
    await refresh();
    assert.equal(get('follow-choices').hidden, false);
    assert.equal(select.value, '');
    get('follow-replay').onclick();
    assert.deepEqual(calls, ['GET', 'GET', 'GET', 'POST', 'GET']);
    get('follow-latest').onclick();
    assert.equal(select.value, issued.id);
  }
});

test('an uncertain replay never displays transport details or permits a second send without reselection', async () => {
  for (const failure of [
    () => { throw Error('private-transport-detail'); },
    () => new Response('private-broken-json'),
    () => Response.json({ error: 'private-server-detail' }, { status: 500 }),
  ]) {
    const { get, calls, select, refresh, setReplay } = await mountConsole();
    get('follow-latest').onclick();
    setReplay(failure);
    get('follow-replay').onclick();
    await setImmediate();
    assert.doesNotMatch(get('status').textContent, /private-/);
    assert.match(get('status').textContent, /could not be confirmed/);
    assert.equal(get('bulletin-detail').hidden, true);
    assert.equal(get('follow-choices').hidden, true);
    assert.equal(select.value, '');
    get('follow-replay').onclick();
    await refresh();
    assert.equal(select.value, '');
    get('follow-replay').onclick();
    assert.deepEqual(calls, ['GET', 'GET', 'POST', 'GET']);
  }
});

test('partial replay results cannot leave a bulletin, delivery counts or a preview on screen', async () => {
  const { get, calls, issued, refresh, setReplay } = await mountConsole();
  const bulletin = { ...issued, municipality: { code: '4720900', name: 'Sample' } };
  const invalid = [
    { previews: null }, { events: '1' }, { deliveries: [{ status: 'sent' }] },
    { ms: -1 }, { ms: '5' }, { previews: [{ stage: 2 }] },
    { events: [{ stage: 1, hazard: 'rain', drill: false }] },
  ];
  for (const change of invalid) {
    get('follow-latest').onclick();
    setReplay(() => ({ ok: true, ms: 1, deliveries: [], previews: [], events: [], bulletin, ...change }));
    get('follow-replay').onclick();
    await setImmediate();
    assert.equal(get('bulletin-detail').hidden, true);
    assert.equal(get('bulletin-detail').textContent, '');
    assert.equal(get('s1').textContent, '');
    assert.equal(get('s2').textContent, '');
    assert.equal(get('follow-choices').hidden, true);
    assert.match(get('status').textContent, /could not be confirmed/);
    await refresh();
  }
  assert.equal(calls.filter(method => method === 'POST').length, invalid.length);
});

test('wrong secret keeps a valid selection and never echoes an error from the response', async () => {
  const { get, calls, select, issued, setReplay } = await mountConsole();
  get('follow-latest').onclick();
  setReplay(() => Response.json({ error: 'private-value' }, { status: 401 }));
  get('follow-replay').onclick();
  await setImmediate();
  assert.match(get('status').textContent, /Wrong drill secret/);
  assert.doesNotMatch(get('status').textContent, /private-value/);
  assert.equal(select.value, issued.id);
  assert.equal(get('follow-choices').hidden, false);
  assert.equal(get('bulletin-detail').hidden, true);
  assert.deepEqual(calls, ['GET', 'GET', 'POST']);
});

test('accepts both stages from the local drill API but clears incomplete or mixed previews', async (t) => {
  // Test files run in separate processes. Use in-memory storage and template previews only.
  process.env.DRILL_SECRET = 'local-test';
  process.env.CHANNELS_DRY_RUN = '1';
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.KV_REST_API_URL;
  delete process.env.GEMINI_API_KEY;
  const external = t.mock.method(globalThis, 'fetch', () => { throw Error('Unexpected network request'); });
  const local = await import('../api/drill.js?console-roundtrip');
  const { default: history } = await import('../api/_lib/jma-nago-rain-history.json', { with: { type: 'json' } });
  local.configureMunicipalFollow('rain', '4720900', async () => ({ history, start: '2026-11-27', end: '2026-11-28' }));
  const { followId, bulletins: [issue] } = await (await local.GET(new Request('https://daiboju.test/api/drill?follow=municipal'))).json();
  const response = await local.POST(new Request('https://daiboju.test/api/drill', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ secret: 'local-test', scenario: 'jma-follow-municipality', followId,
      bulletinId: issue.id, expectedIssue: issue }),
  }));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(external.mock.callCount(), 0);
  assert.equal(result.previews.length, 4);
  assert.deepEqual(result.deliveries, []);
  const { get, setRows, refresh, setReplay } = await mountConsole();
  setRows([issue]);
  const changePreview = (stage, update) => ({
    previews: result.previews.map(p => p.stage === stage && p.lang === 'ja' ? update(p) : p),
  });
  // Even when both IDs and every query field match, the two languages must
  // describe the same exercise. The console cannot choose an action itself.
  const mixedProviders = changePreview(2, p => ({
    ...p, by: 'model', ms: 321, guidance: { ...p.guidance, by: 'model', ms: 321 },
  }));
  for (const change of [null, mixedProviders,
    { bulletin: { ...result.bulletin, municipality: { code: '4720900' } } },
    { events: result.events.map(e => ({ ...e, areas: 2 })) },
    changePreview(1, p => ({ ...p, pref: 'Different' })),
    changePreview(2, p => ({ ...p, pref: '' })),
    changePreview(2, p => ({ ...p, action: 'different', guidance: { ...p.guidance, action: 'different' } })),
    changePreview(2, p => ({ ...p, guidance: { ...p.guidance, action: 'different' } })),
    changePreview(2, p => ({ ...p, by: 'other' })),
    changePreview(2, p => ({ ...p, by: 'model', guidance: { ...p.guidance, by: 'model' } })),
    changePreview(2, p => ({ ...p, link: p.link.replace('/go?', '/different/go?') })),
    changePreview(2, p => ({ ...p, link: p.link.replace('://', '://user@') })),
    { previews: result.previews.slice(1) },
    { previews: [result.previews[1], ...result.previews.slice(1)] },
    { events: [result.events[0]] },
    ...['?e=other', '&e=other', '&l=other', '&p=other', '&h=other'].map(suffix => ({
      previews: result.previews.map(preview => preview.stage === 2 ?
        { ...preview, link: preview.link + suffix } : preview),
    })),
    { previews: result.previews.map(preview => preview.stage === 2 ?
      { ...preview, link: preview.link.replace('e=jma-', 'e=wrong-') } : preview) },
    { events: [result.events[0], { ...result.events[1], id: 'different-run' }] },
    { events: [result.events[0], { ...result.events[1], drill: false }] },
  ]) {
    await refresh();
    get('follow-latest').onclick();
    setReplay(() => ({ ...result, ...change }));
    get('follow-replay').onclick();
    await setImmediate();
    if (!change || change === mixedProviders) {
      assert.match(get('status').textContent, /0 sent .*2 event stages/);
      assert.equal(get('bulletin-detail').hidden, false);
      for (const lane of ['s1', 's2']) assert.ok(get(lane).textContent.length);
    } else {
      assert.match(get('status').textContent, /could not be confirmed/);
      assert.equal(get('bulletin-detail').hidden, true);
      for (const lane of ['s1', 's2']) assert.equal(get(lane).textContent, '');
    }
  }
});

test('the wrapping selection summary repeats the full saved label and clears stale details', async () => {
  const { get, calls, select, issued, updated, cancelled, refresh, setRows } = await mountConsole();
  const position = () => get('follow-position').textContent;
  const reports = [issued, { ...updated, previousLevel: 3 }, cancelled];
  setRows(reports);
  await refresh();
  select.value = issued.id;
  select.onchange();
  assert.ok(position().startsWith(select.options[1].text + '\nSelected 1 of 3'));
  get('follow-change').onclick();
  assert.match(position(), /19:30 JST · 継続 · Level 3 → 4\nSelected 2 of 3/);
  setRows(null);
  await refresh();
  assert.equal(position(), '');
  setRows(reports);
  await refresh();
  assert.ok(position().startsWith(select.options[2].text + '\nSelected 2 of 3'));
  get('follow-next').onclick();
  assert.match(position(), /20:00 JST · 解除\nSelected 3 of 3/);
  assert.doesNotMatch(position(), /Level/);
  select.value = '';
  select.onchange();
  assert.match(position(), /^Latest saved: /);
  assert.doesNotMatch(position(), /Selected/);
  assert.ok(calls.every(method => method === 'GET'));
});

test('tracks additions at either end and revisions by issue instant until the operator resets', async () => {
  const { get, calls, select, issued, updated, cancelled, refresh, setRows, setQueue } = await mountConsole();
  const changes = get('follow-differences');
  const summary = get('follow-counts');
  const jump = get('follow-review');
  const detail = get('follow-difference');
  const baseline = get('follow-baseline');
  assert.equal(changes.hidden, true);
  const earlier = { ...issued, id: 'earlier', issuedAt: '2026-11-27T18:00:00+09:00' };
  const replacement = { ...issued, id: 'new-source', issuedAt: '2026-11-27T19:00:00+09:00', level: 2 };
  setRows([earlier, replacement, updated, cancelled]);
  await refresh();
  assert.equal(changes.hidden, false);
  assert.match(summary.textContent, /Added 3 · Revised 1 · No longer listed 0/);
  assert.equal(select.value, '');
  get('s1').textContent = 'old drill';
  jump.onclick();
  assert.equal(select.value, earlier.id);
  assert.match(detail.textContent, /Added.*before/i);
  assert.equal(get('s1').textContent, '');
  jump.onclick();
  assert.equal(select.value, replacement.id);
  assert.match(detail.textContent, /Revised.*document changed.*19:00 JST.*発表.*Level 3/);
  assert.doesNotMatch(detail.textContent, /new-source/);
  setQueue({ pendingDownloads: 4 });
  await refresh();
  assert.equal(select.value, replacement.id);
  assert.match(summary.textContent, /Added 3 · Revised 1/);
  jump.onclick();
  assert.equal(select.value, updated.id);
  assert.match(detail.textContent, /Added/);
  jump.onclick();
  assert.equal(select.value, cancelled.id);
  assert.match(get('follow-position').textContent, /解除/);
  jump.onclick();
  assert.equal(select.value, earlier.id);
  baseline.onclick();
  assert.equal(changes.hidden, true);
  assert.equal(detail.textContent, '');
  assert.equal(select.value, earlier.id);
  assert.equal(select.focused, true);
  await refresh();
  assert.equal(changes.hidden, true);
  assert.deepEqual(calls, ['GET', 'GET', 'GET', 'GET', 'GET']);
});

test('distinguishes absent issue times from cancellations and resets even with an empty list', async () => {
  const { get, calls, select, issued, cancelled, refresh, setRows } = await mountConsole();
  const jump = get('follow-review');
  const summary = get('follow-counts');
  setRows([]);
  await refresh();
  assert.equal(get('follow-choices').hidden, true);
  assert.equal(get('follow-differences').hidden, false);
  assert.match(summary.textContent, /Added 0 · Revised 0 · No longer listed 1/);
  assert.match(summary.textContent, /does not mean cancellation/);
  assert.equal(jump.hidden, true);
  get('follow-baseline').onclick();
  assert.equal(get('follow-refresh').focused, true);
  setRows([issued, cancelled]);
  await refresh();
  assert.match(summary.textContent, /Added 2 · Revised 0 · No longer listed 0/);
  get('follow-latest').onclick();
  assert.equal(select.value, cancelled.id);
  jump.onclick();
  assert.equal(select.value, issued.id);
  setRows([]);
  await refresh();
  assert.equal(get('follow-differences').hidden, true);
  assert.ok(calls.every(method => method === 'GET'));
});

test('forgets the comparison on failed reads, date rollover and reader expiry', async () => {
  const { get, issued, updated, refresh, setRows, setRange, setFollowId } = await mountConsole();
  const changes = get('follow-differences');
  const revise = async () => {
    setRows([{ ...issued, previousLevel: 2 }]);
    await refresh();
    assert.equal(changes.hidden, false);
    assert.match(get('follow-counts').textContent, /Added 0 · Revised 1/);
    get('follow-review').onclick();
    assert.equal(get('follow-review').hidden, true);
    assert.match(get('follow-difference').textContent, /Revised/);
  };
  await revise();
  setRows(null);
  await refresh();
  assert.equal(changes.hidden, true);
  assert.equal(get('follow-difference').textContent, '');
  setRows([issued]);
  await refresh();
  assert.equal(changes.hidden, true);
  await revise();
  setRange('2026-11-26', '2026-11-27');
  setRows([issued]);
  await refresh();
  assert.equal(changes.hidden, true);
  setRows([issued, updated]);
  await refresh();
  assert.equal(changes.hidden, false);
  setFollowId('replacement');
  await refresh();
  assert.equal(changes.hidden, true);
  assert.equal(get('follow-counts').textContent, '');
});

test('a source-only replacement clears selection and a rejected replay drops all differences', async () => {
  const { get, select, issued, setRows, refresh, setReplay } = await mountConsole();
  get('follow-latest').onclick();
  setRows([{ ...issued, id: 'replacement' }]);
  await refresh();
  assert.equal(select.value, '');
  assert.match(get('follow-counts').textContent, /Added 0 · Revised 1 · No longer listed 0/);
  get('follow-review').onclick();
  assert.equal(select.value, 'replacement');
  assert.match(get('follow-difference').textContent, /saved document changed/);
  setReplay(() => new Response(null, { status: 412 }));
  get('follow-replay').onclick();
  await setImmediate();
  assert.equal(get('follow-differences').hidden, true);
  assert.equal(get('follow-difference').textContent, '');
  assert.equal(get('follow-counts').textContent, '');
  setRows([issued]);
  await refresh();
  assert.equal(get('follow-differences').hidden, true);
});

test('lists missing baseline issues in time order without exposing a replay choice or treating revisions as missing', async () => {
  const { get, issued, updated, cancelled, refresh, setRows, calls, select } = await mountConsole();
  const absent = get('follow-absent');
  const list = get('follow-absent-list');
  const labels = () => list.items.map(item => item.textContent);
  assert.equal(absent.hidden, true);
  setRows([issued, { ...updated, previousLevel: 3 }, cancelled]);
  await refresh();
  get('follow-baseline').onclick();
  setRows([{ ...issued, id: 'revision', issuedAt: '2026-11-27T19:00:00+09:00' }]);
  await refresh();
  assert.equal(absent.hidden, false);
  assert.equal(list.items.length, 2);
  assert.ok(list.items.every(item => item.tag === 'li'));
  assert.match(labels()[0], /19:30 JST · 継続 · Level 3 → 4/);
  assert.match(labels()[1], /20:00 JST · 解除$/);
  assert.deepEqual(select.options.map(row => row.value), ['', 'revision']);
  assert.match(get('follow-counts').textContent, /Revised 1 · No longer listed 2/);
  absent.open = true;
  setRows([issued, updated]);
  await refresh();
  assert.equal(absent.open, true);
  assert.equal(list.items.length, 1);
  assert.match(labels()[0], /20:00 JST · 解除$/);
  setRows([issued, updated, cancelled]);
  await refresh();
  assert.equal(absent.hidden, true);
  assert.equal(absent.open, false);
  assert.deepEqual(labels(), []);
  assert.ok(calls.every(method => method === 'GET'));
});

test('clears historical labels on reset, read failure, range change or reader replacement', async () => {
  for (const reason of ['reset', 'read', 'range', 'expired']) {
    const { get, setRows, refresh, setRange, setFollowId } = await mountConsole();
    setRows([]);
    await refresh();
    const absent = get('follow-absent');
    absent.open = true;
    assert.equal(get('follow-absent-list').items.length, 1);
    if (reason === 'read') setRows(null);
    if (reason === 'range') setRange('2026-11-28', '2026-11-29');
    if (reason === 'expired') setFollowId('different');
    if (reason === 'reset') get('follow-baseline').onclick();
    else await refresh();
    assert.equal(absent.hidden, true, reason);
    assert.equal(absent.open, false, reason);
    assert.deepEqual(get('follow-absent-list').items, [], reason);
  }
});

test('explains every saved revision against the original issue even when the document also changed', async () => {
  const { get, issued, setRows, refresh, calls } = await mountConsole();
  const changed = {
    id: 'private-source', issuedAt: '2026-11-27T19:00:00+09:00',
    status: '解除', level: null, previousLevel: 3,
  };
  setRows([changed]);
  await refresh();
  get('follow-review').onclick();
  const detail = get('follow-difference');
  assert.match(detail.textContent, /saved document changed/);
  assert.match(detail.textContent, /Timestamp text · was 2026-11-27T10:00:00Z · now 2026-11-27T19:00:00\+09:00/);
  assert.match(detail.textContent, /Status · was 発表 · now 解除/);
  assert.match(detail.textContent, /Reported level · was 3 · now none/);
  assert.match(detail.textContent, /Previous level field · was not supplied · now 3/);
  assert.doesNotMatch(detail.textContent, /private-source/);
  setRows([{ ...issued, previousLevel: 3 }]);
  await refresh();
  assert.equal(detail.textContent, '');
  get('follow-review').onclick();
  assert.match(detail.textContent, /Previous level field · was not supplied · now 3/);
  assert.doesNotMatch(detail.textContent, /Timestamp text|Status ·|Reported level|document changed|解除/);
  setRows([issued]);
  await refresh();
  assert.equal(detail.textContent, '');
  assert.ok(calls.every(method => method === 'GET'));
});

test('identifies revisions hidden by an identical issue label without inventing a level change', async () => {
  const { get, issued, setRows, refresh, calls } = await mountConsole();
  setRows([{ ...issued, previousLevel: null }]);
  await refresh();
  get('follow-baseline').onclick();
  setRows([{ ...issued, previousLevel: 3, issuedAt: '2026-11-27T10:00:00.000Z' }]);
  await refresh();
  get('follow-review').onclick();
  const detail = get('follow-difference');
  assert.match(detail.textContent, /Timestamp text · was 2026-11-27T10:00:00Z · now 2026-11-27T10:00:00.000Z/);
  assert.match(detail.textContent, /Previous level field · was none · now 3/);
  assert.doesNotMatch(detail.textContent, /→|Reported level|Status ·/);
  assert.equal(get('follow-change').hidden, true);
  get('follow-baseline').onclick();
  assert.equal(detail.textContent, '');
  assert.ok(calls.every(method => method === 'GET'));
});

test('compares every current change in order without selecting a bulletin or clearing an unchanged preview', async () => {
  const { get, calls, select, issued, updated, cancelled, refresh, setRows } = await mountConsole();
  const panel = get('follow-current');
  const list = get('follow-current-list');
  assert.equal(panel.hidden, true);
  const early = { ...issued, id: 'private-early', issuedAt: '2026-11-27T09:00:00Z' };
  setRows([issued, updated]);
  await refresh();
  get('follow-baseline').onclick();
  select.value = updated.id;
  select.onchange();
  get('s1').textContent = 'existing drill';
  const replaced = { ...issued, id: 'private-revision', level: 4, previousLevel: 3 };
  setRows([early, replaced, updated, cancelled]);
  await refresh();
  assert.equal(panel.hidden, false);
  assert.equal(panel.open, false);
  panel.open = true;
  const rows = list.items;
  assert.equal(rows.length, 3);
  assert.match(rows[0].textContent, /18:00 JST.*発表[\s\S]*Added.*before/);
  assert.match(rows[1].textContent, /19:00 JST.*Level 3 → 4[\s\S]*Revised.*document changed/);
  assert.match(rows[1].textContent, /Reported level · was 3 · now 4/);
  assert.match(rows[2].textContent, /20:00 JST.*解除[\s\S]*Added/);
  for (const row of rows) {
    assert.equal(row.tag, 'li');
    assert.doesNotMatch(row.textContent, /private-|19:30 JST/);
  }
  await refresh();
  assert.equal(panel.open, true);
  assert.equal(list.items, rows);
  assert.equal(select.value, updated.id);
  assert.equal(get('s1').textContent, 'existing drill');
  setRows([replaced, updated]);
  await refresh();
  assert.equal(list.items.length, 1);
  assert.equal(panel.open, true);
  get('follow-baseline').onclick();
  assert.equal(panel.open, false);
  assert.equal(panel.hidden, true);
  assert.equal(list.items.length, 0);
  assert.equal(select.value, updated.id);
  assert.ok(calls.every(method => method === 'GET'));
});

test('a change shortcut resolves the current entry after an index shift and rejects a lookalike replacement', async () => {
  const { get, calls, select, issued, updated, cancelled, refresh, setRows } = await mountConsole();
  const list = get('follow-current-list');
  setRows([issued, updated, cancelled]);
  await refresh();
  const jump = list.items[1].child;
  assert.equal(jump.type, 'button');
  assert.match(jump['aria-label'], /Select saved bulletin.*20:00 JST.*解除/);
  select.value = updated.id;
  select.onchange();
  get('s1').textContent = 'old preview';
  setRows([updated, cancelled]);
  await refresh();
  assert.equal(list.items[1].child, jump);
  jump.onclick();
  assert.equal(select.value, cancelled.id);
  assert.equal(select.focused, true);
  assert.equal(get('s1').textContent, '');
  get('s1').textContent = 'current preview';
  select.focused = false;
  jump.onclick();
  assert.equal(select.focused, true);
  assert.equal(get('s1').textContent, 'current preview');

  setRows([updated, { ...cancelled, id: 'replacement' }]);
  await refresh();
  jump.onclick();
  assert.equal(select.value, '');
  const replacement = list.items[1].child;
  assert.notEqual(replacement, jump);
  replacement.onclick();
  assert.equal(select.value, 'replacement');
  get('follow-baseline').onclick();
  select.value = updated.id;
  replacement.onclick();
  assert.equal(select.value, updated.id);
  assert.ok(calls.every(method => method === 'GET'));
});

test('clears current changes on missing-only lists, read errors, date changes and expiry', async () => {
  for (const reset of ['missing', 'error', 'range', 'reader']) {
    const { get, issued, updated, refresh, setRows, setRange, setFollowId } = await mountConsole();
    setRows([issued, updated]);
    await refresh();
    const panel = get('follow-current');
    const list = get('follow-current-list');
    assert.equal(list.items.length, 1);
    panel.open = true;
    if (reset === 'missing') setRows([]);
    if (reset === 'error') setRows(null);
    if (reset === 'range') setRange('2026-11-28', '2026-11-29');
    if (reset === 'reader') setFollowId('replacement');
    await refresh();
    assert.equal(panel.hidden, true, reset);
    assert.equal(panel.open, false, reset);
    assert.equal(list.items.length, 0, reset);
    if (reset === 'missing') assert.equal(get('follow-absent-list').items.length, 1);
  }
});

test('an omission shortcut selects only the matching current issue and never replays it', async () => {
  const { get, select, calls, refresh, setRows, setUnlisted, setQueue, issued, updated } = await mountConsole();
  const items = () => get('follow-omissions-list').items;
  setUnlisted(2);
  setQueue({ pendingDownloads: 0, omissionTimes: [
    { issuedAt: '2026-11-27T19:15:00+09:00', count: 1 },
    { issuedAt: '2026-11-27T19:30:00+09:00', count: 1 },
  ] });
  setRows([issued, updated]);
  await refresh();
  assert.equal(items()[0].children.length, 2);
  assert.ok(items()[0].children.every(button => !button.textContent.includes('matching')));
  const old = items()[1].child;
  assert.equal(old['aria-label'], 'Select matching bulletin · 2026-11-27 19:30:00 JST');
  select.selectedIndex = 1;
  get('status').textContent = 'previous preview';
  old.onclick();
  assert.equal(select.value, updated.id);
  assert.equal(select.focused, true);
  assert.equal(get('status').textContent, '');
  get('status').textContent = 'matching preview';
  old.onclick();
  assert.equal(get('status').textContent, 'matching preview');
  setRows([issued, { ...updated, id:'revised' }]);
  await refresh();
  select.selectedIndex = 1;
  old.onclick();
  assert.equal(select.value, issued.id);
  const current = items()[1].child;
  current.onclick();
  assert.equal(select.value, 'revised');
  setRows(null);
  await refresh();
  current.onclick();
  assert.equal(select.value, '');
  assert.ok(calls.every(method => method === 'GET'));
});

test('matching omissions track exact instants, selected date, late reports and invalidation', async () => {
  const { get, select, calls, issued, setRows, setQueue, setUnlisted, refresh } = await mountConsole();
  const all = get('follow-omission-all'), matched = get('follow-matched');
  const date = get('follow-omission-date'), list = get('follow-omissions-list');
  const counts = get('follow-omission-counts');
  const first = { issuedAt: '2026-11-27T19:00:00+09:00', count: 2 };
  const second = { issuedAt: '2026-11-28T00:00:00.000001+09:00', count: 3 };
  setUnlisted(5);
  setQueue({ pendingDownloads: 0, omissionTimes: [first, second] });
  await refresh();
  get('follow-latest').onclick();
  get('s1').textContent = 'preview';
  const before = calls.length;
  matched.checked = true;
  matched.onchange();
  assert.equal(counts.textContent, 'Showing 1 of 2 issue times · 2 of 5 reports');
  assert.equal(list.items[0].child.textContent, 'Select matching bulletin');
  date.value = '2026-11-28';
  date.onchange();
  assert.equal(list.hidden, true);
  assert.equal(get('s1').textContent, 'preview');
  assert.equal(select.value, issued.id);
  assert.equal(calls.length, before);
  setRows([issued, { ...issued, id: 'near', issuedAt: '2026-11-27T15:00:00Z' }]);
  await refresh();
  assert.equal(counts.textContent, 'Showing 0 of 2 issue times · 0 of 5 reports');
  setRows([issued, { ...issued, id: 'match', issuedAt: '2026-11-27T15:00:00.0000010Z' }]);
  await refresh();
  assert.equal(matched.checked, true);
  assert.equal(counts.textContent, 'Showing 1 of 2 issue times · 3 of 5 reports');
  assert.equal(list.hidden, false);
  assert.match(list.items[0].textContent, /000001 JST/);
  setUnlisted(4);
  await refresh();
  assert.equal(matched.checked, false);
  assert.equal(matched.onchange, null);
  assert.equal(all.checked, true);
  assert.equal(all.onchange, null);
  assert.equal(counts.textContent, '');
  assert.ok(calls.every(method => method === 'GET'));
});

test('filtering unmatched times counts reports separately, follows refresh and clears on invalid data', async () => {
  const { get, select, calls, refresh, setRows, setUnlisted, setQueue, issued, updated } = await mountConsole();
  const filter = get('follow-unmatched');
  const counts = get('follow-omission-counts');
  const list = get('follow-omissions-list');
  const first = { issuedAt: '2026-11-27T19:00:00+09:00', count: 3 };
  const last = { issuedAt: '2026-11-27T19:30:00+09:00', count: 2 };
  setUnlisted(5);
  setQueue({ pendingDownloads: 0, omissionTimes: [first, last] });
  await refresh();
  select.selectedIndex = 1;
  select.onchange();
  const before = calls.length;
  assert.equal(counts.textContent, 'Showing 2 of 2 issue times · 5 of 5 reports');
  filter.checked = true;
  filter.onchange();
  assert.equal(calls.length, before);
  assert.equal(select.value, issued.id);
  assert.equal(list.items.length, 1);
  assert.match(list.items[0].textContent, /19:30/);
  assert.equal(counts.textContent, 'Showing 1 of 2 issue times · 2 of 5 reports');
  setRows([issued, updated]);
  await refresh();
  assert.equal(list.hidden, true);
  assert.equal(list.items.length, 0);
  assert.match(counts.textContent, /Showing 0 of 2 issue times · 0 of 5 reports/);
  assert.equal(select.value, issued.id);
  setRows([updated]);
  await refresh();
  assert.equal(list.hidden, false);
  assert.equal(counts.textContent, 'Showing 1 of 2 issue times · 3 of 5 reports');
  filter.checked = false;
  filter.onchange();
  assert.equal(list.items.length, 2);
  filter.checked = true;
  filter.onchange();
  setUnlisted(6);
  await refresh();
  assert.equal(filter.checked, false);
  assert.equal(filter.onchange, null);
  assert.equal(counts.textContent, '');
  assert.equal(list.items.length, 0);
  setUnlisted(1);
  setQueue({ pendingDownloads: 0, omissionTimes: [{ ...last, count: 1 }] });
  await refresh();
  assert.equal(counts.textContent, 'Showing 1 of 1 issue time · 1 of 1 report');
  assert.ok(calls.every(method => method === 'GET'));
});

test('same-time coverage uses the exact instant and never changes a replay or the comparison', async () => {
  const { get, select, calls, refresh, setRows, setUnlisted, setQueue, issued } = await mountConsole();
  const entries = () => get('follow-omissions-list').items.map(item => item.textContent);
  const row = { ...issued, issuedAt: '2026-11-27T10:00:00.1234500Z' };
  setRows([row]);
  await refresh();
  get('follow-baseline').onclick();
  select.selectedIndex = 1;
  select.onchange();
  const group = issuedAt => ({ issuedAt: '2026-11-27T19:00:00.' + issuedAt + '+09:00', count: 1 });
  setUnlisted(3);
  setQueue({ pendingDownloads: 0, omissionTimes: ['123449', '123450', '123451'].map(group) });
  await refresh();
  assert.deepEqual(entries().map(text => text.includes('lists this area')), [false, true, false]);
  assert.equal(get('follow-differences').hidden, true);
  assert.equal(select.value, row.id);
  assert.equal(select.options.length, 2);
  setRows([]);
  await refresh();
  assert.equal(entries().some(text => text.includes('lists this area')), false);
  assert.equal(entries().length, 3);
  assert.ok(calls.every(method => method === 'GET'));
});

test('omission times remain separate from saved bulletins, baseline changes and cancellations', async () => {
  const { get, select, calls, refresh, setRows, setUnlisted, setQueue, setFollowId, issued } = await mountConsole();
  const panel = get('follow-omissions');
  const entries = () => get('follow-omissions-list').items.map(item => item.textContent);
  const first = { issuedAt: '2026-11-27T19:00:00+09:00', count: 2 };
  const last = { issuedAt: '2026-11-28T00:00:00+09:00', count: 1 };
  setUnlisted(3);
  setQueue({ pendingDownloads: 0, omissionTimes: [first, last] });
  select.selectedIndex = 1;
  select.onchange();
  await refresh();
  assert.equal(panel.hidden, false);
  assert.deepEqual(entries(), ['2026-11-27 19:00:00 JST · 2 reports · Another saved report lists this area', '2026-11-28 00:00:00 JST · 1 report']);
  assert.equal(select.value, issued.id);
  assert.equal(select.options.length, 2);
  assert.equal(get('follow-change').hidden, true);
  panel.open = true;
  setRows([]);
  await refresh();
  assert.equal(panel.open, true);
  assert.equal(get('follow-choices').hidden, true);
  assert.equal(entries().length, 2);
  get('follow-baseline').onclick();
  assert.equal(entries().length, 2);
  setRows(null);
  await refresh();
  assert.equal(panel.hidden, true);
  assert.equal(panel.open, false);
  assert.deepEqual(entries(), []);
  setRows([issued]);
  await refresh();
  assert.equal(panel.hidden, false);
  setFollowId('replacement');
  await refresh();
  assert.equal(panel.hidden, true);
  assert.deepEqual(entries(), []);
  assert.ok(calls.every(method => method === 'GET'));
});

test('a missing or inconsistent omission breakdown never leaves misleading times on screen', async () => {
  const { get, refresh, setUnlisted, setQueue, setRange } = await mountConsole();
  const row = { issuedAt: '2026-11-27T11:00:00+09:00', count: 1 };
  setUnlisted(1);
  for (const bad of [undefined, [], [{...row, count: 2}], [{...row, count: -1}], [null],
    [{...row, issuedAt: '2026-99-27T10:00:00+09:00'}],
    [{...row, issuedAt: '2026-11-27T26:00:00+09:00'}], [{...row, issuedAt: '<img>'}]]) {
    setQueue({ pendingDownloads: 0, omissionTimes: [row] });
    await refresh();
    assert.equal(get('follow-omissions').hidden, false);
    setQueue({ pendingDownloads: 0, omissionTimes: bad });
    await refresh();
    assert.equal(get('follow-omissions').hidden, true);
    assert.deepEqual(get('follow-omissions-list').items, []);
    assert.match(get('follow-status').textContent, /1 report omitted/);
  }
  setQueue({ pendingDownloads: 0, omissionTimes: [row, null] });
  await refresh();
  assert.equal(get('follow-omissions').hidden, true);
  setUnlisted(2);
  setQueue({ pendingDownloads: 0, omissionTimes: [row, row] });
  await refresh();
  assert.equal(get('follow-omissions').hidden, true);
  setUnlisted(1);
  setRange('2026-11-28', '2026-11-29');
  setQueue({ pendingDownloads: 0, omissionTimes: [row] });
  await refresh();
  assert.equal(get('follow-omissions').hidden, true);
});

test('unmatched times inspect nearest listed neighbors in either direction without replaying', async () => {
  const { get, select, calls, refresh, setRows, setUnlisted, setQueue, issued, updated, cancelled } = await mountConsole();
  const list = () => get('follow-omissions-list').items;
  const stamps = ['18:59:59', '19:00:00.000001', '19:29:59.999999', '19:30:00', '20:00:01'];
  setUnlisted(stamps.length);
  setQueue({ pendingDownloads: 0, omissionTimes: stamps.map(t => ({
    issuedAt: '2026-11-27T' + t + '+09:00', count: 1,
  })) });
  setRows([issued, updated, cancelled]);
  await refresh();
  assert.equal(select.value, '');
  const choices = item => Array.from(item.children, button => button.textContent.split(' · ')[0]);
  assert.deepEqual(Array.from(list(), choices), [
    ['Select later bulletin'],
    ['Select earlier bulletin', 'Select later bulletin'],
    ['Select earlier bulletin', 'Select later bulletin'],
    ['Select matching bulletin'],
    ['Select earlier bulletin'],
  ]);
  const filter = get('follow-unmatched');
  filter.checked = true;
  filter.onchange();
  assert.equal(list().length, 4);
  const [before, after] = list()[1].children;
  assert.equal(before.textContent, 'Select earlier bulletin · 2026-11-27 19:00:00 JST');
  assert.equal(after.textContent, 'Select later bulletin · 2026-11-27 19:30:00 JST');
  assert.match(before['aria-label'], /omission at 2026-11-27 19:00:00.000001 JST/);
  assert.notEqual(after['aria-label'], list()[2].children[1]['aria-label']);
  const requests = calls.length;
  after.onclick();
  assert.equal(select.value, updated.id);
  get('status').textContent = 'preview';
  list()[2].children[1].onclick();
  assert.equal(get('status').textContent, 'preview');
  before.onclick();
  assert.equal(select.value, issued.id);
  assert.equal(get('status').textContent, '');
  list()[3].children[0].onclick();
  assert.equal(select.value, cancelled.id);
  assert.equal(calls.length, requests);
  setRows([issued, cancelled]);
  await refresh();
  after.onclick();
  assert.equal(select.value, cancelled.id);
  list()[0].children[0].onclick();
  assert.equal(select.value, issued.id);
  setRows([]);
  await refresh();
  assert.ok(list().every(item => !item.children.length));
  assert.equal(select.value, '');
  assert.ok(calls.every(method => method === 'GET'));
});

test('refresh distinguishes separate issue instants within one millisecond from offset-only revisions', async () => {
  const { get, calls, select, issued, setRows, refresh } = await mountConsole();
  const change = async issuedAt => {
    setRows([{ ...issued, issuedAt }]);
    await refresh();
  };
  const summary = get('follow-counts');
  const current = () => get('follow-current-list').items[0].textContent;
  const absent = () => get('follow-absent-list').items;
  await change('2026-11-27T10:00:00.123450Z');
  get('follow-baseline').onclick();
  await change('2026-11-27T19:00:00.123449+09:00');
  assert.match(summary.textContent, /Added 1 · Revised 0 · No longer listed 1/);
  assert.match(current(), /19:00:00\.123449 JST/);
  assert.match(current(), /issued before the last entry/);
  assert.match(absent()[0].textContent, /19:00:00\.123450 JST/);
  await change('2026-11-27T05:00:00.123451-05:00');
  assert.match(summary.textContent, /Added 1 · Revised 0 · No longer listed 1/);
  assert.match(current(), /19:00:00\.123451 JST/);
  assert.doesNotMatch(current(), /issued before the last entry/);
  await change('2026-11-27T19:00:00.12345+09:00');
  assert.match(summary.textContent, /Added 0 · Revised 1 · No longer listed 0/);
  assert.match(current(), /Timestamp text · was .*123450Z · now .*12345\+09:00/);
  assert.equal(absent().length, 0);
  assert.equal(select.value, '');
  assert.ok(calls.every(method => method === 'GET'));
});

test('one municipal snapshot can contain distinct issue times in the same millisecond', async () => {
  const { get, calls, select, issued, updated, refresh, setRows } = await mountConsole();
  const first = { ...issued, issuedAt: '2026-11-27T10:00:00.123449Z' };
  const next = { ...updated, issuedAt: '2026-11-27T19:00:00.12345+09:00' };
  setRows([first, next]);
  await refresh();
  assert.equal(select.options.length, 3);
  assert.match(select.options[1].text, /19:00:00\.123449 JST/);
  assert.match(select.options[2].text, /19:00:00\.12345 JST/);
  get('follow-latest').onclick();
  assert.equal(select.value, next.id);
  get('follow-previous').onclick();
  assert.equal(select.value, first.id);
  for (const issuedAt of ['2026-11-27T05:00:00.1234490-05:00', '2026-11-27T10:00:00.123448Z']) {
    setRows([first, { ...next, issuedAt }]);
    await refresh();
    assert.equal(select.options.length, 0);
    assert.equal(get('follow-choices').hidden, true);
  }
  assert.ok(calls.every(method => method === 'GET'));
});

test('visible-only archive checks resume once and leave manual pause and selection intact', async () => {
  const {get,calls,select,issued,updated,refresh,setRows,visibility} = await mountConsole();
  const choice = get('follow-visible-only');
  const pause = get('follow-pause');
  assert.equal(choice.checked,false);
  await visibility(true);
  await refresh();
  await visibility(false);
  assert.equal(calls.length,3);
  get('follow-latest').onclick();
  choice.checked = true;
  choice.onchange();
  setRows([issued,updated]);
  await visibility(true);
  await refresh();
  await refresh();
  assert.equal(calls.length,3);
  await visibility(false);
  await visibility(false);
  assert.equal(calls.length,4);
  assert.equal(select.value,'a');
  assert.match(get('follow-position').textContent,/1 of 2/);
  pause.onclick();
  await visibility(true);
  await refresh();
  await visibility(false);
  assert.equal(calls.length,4);
  await get('follow-refresh').onclick();
  await pause.onclick();
  assert.deepEqual(calls, Array(6).fill('GET'));
});

test('returning to the archive coalesces with an active check and cannot revive an expired reader', async () => {
  const {get,calls,issued,refresh,setRows,visibility,setFollowId} = await mountConsole();
  const choice = get('follow-visible-only');
  choice.checked = true;
  choice.onchange();
  let finish;
  setRows(new Promise(resolve => { finish=resolve; }));
  const pending = refresh();
  await visibility(true);
  await visibility(false);
  assert.equal(calls.length,3);
  finish([issued]);
  await pending;
  await visibility(true);
  setFollowId('replaced');
  await visibility(false);
  assert.equal(choice.checked,false);
  assert.equal(get('follow-visibility').hidden,true);
  assert.equal(get('follow-visibility-help').hidden,true);
  await visibility(true);
  await visibility(false);
  await refresh();
  assert.deepEqual(calls,Array(4).fill('GET'));
});

test('pausing automatic checks preserves selection and allows manual checks and resume', async () => {
  const { get, calls, select, issued, updated, cancelled, refresh, setRows } = await mountConsole();
  const pause = get('follow-pause');
  const status = get('follow-pause-status');
  get('follow-latest').onclick();
  pause.onclick();
  assert.equal(pause.textContent, 'Resume automatic refresh');
  setRows([issued, updated]);
  await refresh();
  await refresh();
  assert.equal(calls.length, 2);
  assert.equal(select.value, 'a');
  assert.match(get('follow-position').textContent, /1 of 1/);
  await get('follow-refresh').onclick();
  assert.match(get('follow-position').textContent, /1 of 2/);
  assert.match(status.textContent, /Automatic refresh paused/);
  setRows([issued, updated, cancelled]);
  await refresh();
  assert.equal(calls.length, 3);
  await pause.onclick();
  assert.equal(pause.textContent, 'Pause automatic refresh');
  assert.equal(status.textContent, '');
  assert.match(get('follow-position').textContent, /1 of 3/);
  assert.equal(select.value, 'a');
  await refresh();
  assert.deepEqual(calls, Array(5).fill('GET'));
});

test('a pending read can finish across pause and resume without concurrent checks', async () => {
  const { get, calls, issued, updated, refresh, setRows } = await mountConsole();
  const pause = get('follow-pause');
  let finish;
  setRows(new Promise(resolve => { finish = resolve; }));
  const pending = refresh();
  pause.onclick();
  await pause.onclick();
  await refresh();
  pause.onclick();
  finish([issued, updated]);
  await pending;
  assert.match(get('follow-status').textContent, /2 saved/);
  await refresh();
  assert.deepEqual(calls, Array(3).fill('GET'));
});

test('manual refresh while paused still invalidates an expired archive', async () => {
  const { get, calls, select, refresh, setRows } = await mountConsole();
  const pause = get('follow-pause');
  get('follow-latest').onclick();
  pause.onclick();
  setRows(new Response(null, { status: 409 }));
  await get('follow-refresh').onclick();
  assert.equal(select.value, '');
  assert.equal(pause.hidden, true);
  assert.equal(get('follow-pause-status').textContent, '');
  assert.match(get('follow-status').textContent, /Reload/);
  await pause.onclick();
  await refresh();
  assert.deepEqual(calls, Array(3).fill('GET'));
});

test('jump to the first saved issue on a JST date, including late additions across midnight', async () => {
  const { get, calls, select, issued, updated, cancelled, refresh, setRows } = await mountConsole();
  const day = get('follow-day');
  const jump = get('follow-first');
  assert.equal(get('follow-days').hidden, true);
  const late = { ...updated, issuedAt: '2026-11-27T14:59:59.999999Z' };
  const midnight = { ...updated, id: 'midnight', issuedAt: '2026-11-28T00:00:00+09:00' };
  const last = { ...cancelled, issuedAt: '2026-11-27T15:00:00.000001Z' };
  setRows([issued, late, last]);
  await refresh();
  assert.equal(get('follow-days').hidden, false);
  assert.deepEqual(day.options.map(item => item.text), ['Choose a date', '2026-11-27 · 2 saved', '2026-11-28 · 1 saved']);
  assert.equal(jump.disabled, true);
  get('follow-latest').onclick();
  get('s1').textContent = 'prior preview';
  day.value = '2026-11-28';
  day.onchange();
  assert.equal(jump.disabled, false);
  jump.onclick();
  assert.equal(select.value, 'b');
  assert.equal(get('s1').textContent, 'prior preview');
  setRows([issued, late, midnight, last]);
  await refresh();
  assert.equal(day.value, '2026-11-28');
  assert.equal(day.options[2].text, '2026-11-28 · 2 saved');
  assert.equal(select.value, 'b');
  select.focused = false;
  jump.onclick();
  assert.equal(select.value, 'midnight');
  assert.equal(select.focused, true);
  assert.equal(get('s1').textContent, '');
  setRows([issued, late]);
  await refresh();
  assert.equal(get('follow-days').hidden, true);
  assert.equal(day.value, '');
  assert.equal(jump.disabled, true);
  jump.onclick();
  assert.equal(select.value, '');
  assert.deepEqual(calls, Array(5).fill('GET'));
});

test('archive failure and expiry retire saved date shortcuts', async () => {
  const { get, calls, select, issued, updated, refresh, setRows } = await mountConsole();
  const rows = [issued, { ...updated, issuedAt: '2026-11-28T00:00:00Z' }];
  for (const failure of [null, new Response(null, { status: 409 })]) {
    setRows(rows);
    await refresh();
    const day = get('follow-day');
    day.value = '2026-11-27';
    day.onchange();
    setRows(failure);
    await refresh();
    assert.equal(day.options.length, 0);
    assert.equal(get('follow-days').hidden, true);
    assert.equal(get('follow-day-summary').textContent, '');
    assert.equal(get('follow-last').hidden, true);
    assert.equal(get('follow-day-change').hidden, true);
    get('follow-first').onclick();
    get('follow-last').onclick();
    get('follow-day-change').onclick();
    assert.equal(select.value, '');
  }
  assert.deepEqual(calls, Array(6).fill('GET'));
});

test('follow evidence downloads only the selected pair and refreshes it without replay', async () => {
  const { get, issued, updated, cancelled, calls, setRows, refresh, select } = await mountConsole();
  const link = get('follow-download'), panel = get('follow-evidence');
  const snapshot = () => JSON.parse(decodeURIComponent(link.href.split(',')[1]));
  assert.equal(panel.hidden, true);
  assert.equal(link.href, undefined);
  get('follow-latest').onclick();
  assert.equal(panel.hidden, false);
  panel.open = true;
  assert.match(get('follow-prior-entry').textContent, /No earlier saved/);
  assert.deepEqual(snapshot(), {
    kind: 'municipal-drill-comparison', version: 1, hazard: 'rain', areaCode: '4720900', position: 1,
    precedingBulletin: null, bulletin: { ...issued, previousLevel: null }, previousLevelMismatch: null,
  });
  const end = { ...cancelled, previousLevel: 4 };
  const earlier = { ...issued, id: '先行 #%&', issuedAt: '2026-11-27T10:00:00.123456Z' };
  setRows([{ ...earlier, secret: 'private' }, { ...end, sourceUrl: 'private' }]);
  await refresh();
  get('follow-latest').onclick();
  assert.match(get('follow-selected-entry').textContent, /解除.*[\s\S]*reported previous level 4/);
  assert.match(get('follow-prior-entry').textContent, /19:00:00.123456 JST/);
  assert.equal(link.download, 'daiboju-drill-rain-4720900-2.json');
  assert.deepEqual(snapshot(), {
    kind: 'municipal-drill-comparison', version: 1, hazard: 'rain', areaCode: '4720900', position: 2,
    precedingBulletin: { ...earlier, previousLevel: null }, bulletin: end, previousLevelMismatch: true,
  });
  assert.match(get('follow-evidence-note').textContent, /differ/);
  panel.open = true;
  setRows([earlier, updated, end]);
  await refresh();
  assert.equal(panel.open, true);
  assert.equal(select.value, end.id);
  assert.equal(snapshot().position, 3);
  assert.equal(snapshot().previousLevelMismatch, false);
  assert.equal(snapshot().precedingBulletin.id, updated.id);
  assert.match(get('follow-evidence-note').textContent, /matches/);
  setRows([earlier, { ...cancelled, id: 'middle', issuedAt: updated.issuedAt }, end]);
  await refresh();
  assert.equal(snapshot().previousLevelMismatch, null);
  assert.match(get('follow-evidence-note').textContent, /cannot be compared/);
  assert(calls.every(method => method === 'GET'));
});

test('failed or replaced readers discard downloadable evidence and visible IDs', async () => {
  for (const reason of ['read failure', 'new reader', 'no rows']) {
    const { get, setRows, setFollowId, refresh } = await mountConsole();
    get('follow-latest').onclick();
    const panel = get('follow-evidence');
    panel.open = true;
    if (reason === 'new reader') setFollowId('another');
    else setRows(reason === 'no rows' ? [] : null);
    await refresh();
    assert.equal(panel.hidden, true);
    assert.equal(panel.open, false);
    assert.equal(get('follow-download').href, undefined);
    for (const id of ['follow-selected-entry', 'follow-prior-entry', 'follow-evidence-note'])
      assert.equal(get(id).textContent, '');
  }
});

test('compares reported previous levels with adjacent saved evidence without inferring a change', async () => {
  const { get, calls, select, issued, updated, cancelled, setRows, refresh } = await mountConsole();
  const jump = get('follow-next-mismatch');
  const detail = get('follow-mismatch');
  const earlier = { ...issued, previousLevel: 5, issuedAt: '2026-11-27T10:00:00.123456Z' };
  const steady = { ...updated, previousLevel: 4 };
  const end = { ...cancelled, previousLevel: 2 };
  const after = { ...issued, id: 'after', issuedAt: '2026-11-27T12:00:00Z', previousLevel: 5 };
  setRows([earlier, steady, end, after]);
  await refresh();
  assert.equal(select.value, '');
  assert.equal(detail.hidden, true);
  assert.match(jump.textContent, /2 total/);
  get('s1').textContent = 'prior preview';
  jump.onclick();
  assert.equal(select.value, 'update');
  assert.equal(select.focused, true);
  assert.equal(get('s1').textContent, '');
  assert.match(detail.textContent, /previous level 4.*level 3 at 2026-11-27 19:00:00.123456 JST/);
  assert.doesNotMatch(get('follow-position').textContent, /→/);
  jump.onclick();
  assert.equal(select.value, 'b');
  assert.match(detail.textContent, /previous level 2.*level 4 at/);
  jump.onclick();
  assert.equal(select.value, 'update');
  const late = { ...updated, id: 'late', issuedAt: '2026-11-27T10:15:00Z', previousLevel: 3 };
  setRows([earlier, late, steady, end, after]);
  await refresh();
  assert.equal(select.value, 'update');
  assert.equal(detail.hidden, true);
  assert.equal(detail.textContent, '');
  assert.equal(jump.textContent, 'Select previous-level mismatch');
  jump.onclick();
  assert.equal(select.value, 'b');
  assert.equal(jump.hidden, true);
  get('follow-next').onclick();
  assert.equal(select.value, 'after');
  assert.equal(detail.hidden, true);
  assert.equal(jump.hidden, false);
  assert.deepEqual(calls, Array(4).fill('GET'));
});

test('an absent previous level, read failure or reader change retires mismatch navigation', async () => {
  const { get, calls, select, issued, updated, setRows, refresh } = await mountConsole();
  const jump = get('follow-next-mismatch');
  const detail = get('follow-mismatch');
  for (const replacement of [[issued, updated], [issued, { ...updated, previousLevel: null }], null,
    new Response(null, { status: 409 })]) {
    setRows([issued, { ...updated, previousLevel: 2 }]);
    await refresh();
    jump.onclick();
    assert.equal(detail.hidden, false);
    setRows(replacement);
    await refresh();
    assert.equal(jump.hidden, true);
    assert.equal(detail.hidden, true);
    assert.equal(detail.textContent, '');
    jump.onclick();
    assert.equal(select.value, '');
  }
  assert.deepEqual(calls, Array(10).fill('GET'));
});

test('follow coverage counts adjacent pairs once and visits unknowns without replay', async () => {
  const { get, calls, select, issued, updated, cancelled, setRows, refresh } = await mountConsole();
  const coverage = get('follow-coverage'), jump = get('follow-next-unknown');
  assert.equal(coverage.hidden, true);
  assert.equal(jump.hidden, true);
  const rows = [
    issued, updated, { ...cancelled, previousLevel: 4 },
    { ...issued, id: 'restart', issuedAt: '2026-11-27T12:00:00Z', previousLevel: 2 },
    { ...updated, id: 'last', issuedAt: '2026-11-27T13:00:00Z', previousLevel: 5 },
  ];
  setRows(rows);
  await refresh();
  assert.equal(coverage.hidden, false);
  assert.match(coverage.textContent, /Matching 1 · Different 1 · Cannot compare 2/);
  assert.match(jump.textContent, /2 total/);
  get('s1').textContent = 'old preview';
  for (const id of ['update', 'restart', 'update']) {
    jump.onclick();
    assert.equal(select.value, id);
    assert.equal(select.focused, true);
    assert.equal(get('s1').textContent, '');
    const evidence = JSON.parse(decodeURIComponent(get('follow-download').href.split(',')[1]));
    assert.match(get('follow-unavailable').textContent, /cannot be checked/);
    assert.equal(evidence.previousLevelMismatch, null);
    assert.equal(evidence.bulletin.id, id);
    assert.equal(get('follow-mismatch').hidden, true);
  }
  setRows([issued, { ...updated, previousLevel: 3 }, ...rows.slice(2)]);
  await refresh();
  assert.match(coverage.textContent, /Matching 2 · Different 1 · Cannot compare 1/);
  jump.onclick();
  assert.equal(select.value, 'restart');
  assert.equal(jump.hidden, true);
  get('follow-next-mismatch').onclick();
  assert.equal(select.value, 'last');
  assert.equal(get('follow-unavailable').textContent, '');
  assert.equal(jump.hidden, false);
  assert(calls.every(method => method === 'GET'));
});

test('unknown pair navigation and coverage disappear with an invalid or shorter archive', async () => {
  for (const reason of ['failed', 'expired', 'shorter', 'empty']) {
    const { get, issued, updated, setRows, setFollowId, refresh } = await mountConsole();
    setRows([issued, updated]);
    await refresh();
    const jump = get('follow-next-unknown');
    assert.equal(jump.hidden, false);
    if (reason === 'expired') setFollowId('new-reader');
    else setRows(reason === 'failed' ? null : reason === 'empty' ? [] : [issued]);
    await refresh();
    assert.equal(get('follow-coverage').hidden, true);
    assert.equal(get('follow-coverage').textContent, '');
    assert.equal(jump.hidden, true);
    jump.onclick();
    assert.equal(get('follow-download').href, undefined);
  }
});

test('a saved municipal comparison reopens only the matching displayed pair regardless of position', async () => {
  const { get, select, calls, issued, updated, cancelled, setRows, refresh } = await mountConsole();
  const input = get('follow-file'), result = get('follow-file-result');
  const download = () => JSON.parse(decodeURIComponent(get('follow-download').href.split(',')[1]));
  const check = async snapshot => {
    input.files = [{ size: 1024, text: async () => JSON.stringify(snapshot) }];
    await input.onchange();
  };
  get('follow-latest').onclick();
  const first = download();
  const end = { ...cancelled, previousLevel: 4 };
  setRows([updated, end]);
  await refresh();
  get('follow-latest').onclick();
  const saved = download();
  setRows([issued, updated, end]);
  await refresh();
  await check(first);
  assert.equal(select.value, issued.id);
  assert.equal(get('follow-evidence').open, true);
  assert.match(result.textContent, /matched the displayed/);
  get('s1').textContent = 'previous result';
  await check({ ...saved, secret: 'ignored', bulletin: { ...saved.bulletin, note: 'ignored' } });
  assert.equal(get('s1').textContent, '');
  assert.equal(select.focused, true);
  assert.equal(select.value, end.id);
  assert.deepEqual(download(), { ...saved, position: 3 });
  assert.match(result.textContent, /new position.*Extra fields were ignored/);
  await refresh();
  assert.match(result.textContent, /new position/);
  get('follow-previous').onclick();
  assert.equal(result.textContent, '');
  const old = download();
  for (const change of [
    null, {}, { ...saved, version: 2 }, { ...saved, position: 0 },
    { ...saved, hazard: 'landslide' }, { ...saved, areaCode: '0000000' },
    { ...saved, bulletin: { ...saved.bulletin, previousLevel: 3 } },
    { ...saved, precedingBulletin: null }, { ...saved, previousLevelMismatch: true },
    { ...saved, precedingBulletin: { ...saved.precedingBulletin, issuedAt: issued.issuedAt } },
  ]) {
    await check(change);
    assert.match(result.textContent, /Selection unchanged/);
    assert.deepEqual(download(), old);
  }
  setRows([issued, end]);
  await refresh();
  assert.equal(result.textContent, '');
  await check(saved);
  assert.match(result.textContent, /preceding report/);
  assert.equal(select.value, '');
  assert(calls.every(method => method === 'GET'));
});

test('optional comparison field checks cover the pair and envelope without exposing file data', async () => {
  const { get, select, calls, issued, updated, setRows, refresh } = await mountConsole();
  setRows([issued, updated]);
  await refresh();
  const toggle = get('follow-known-fields'), input = get('follow-file');
  const link = get('follow-download'), result = get('follow-file-result');
  const read = async snapshot => {
    input.files = [{ size: 512, text: async () => JSON.stringify(snapshot) }];
    await input.onchange();
    assert.doesNotMatch(result.textContent, /PRIVATE|constructor|__proto__/);
    return result.textContent;
  };
  get('follow-latest').onclick();
  const pair = JSON.parse(decodeURIComponent(link.href.split(',')[1]));
  get('follow-previous').onclick();
  const first = JSON.parse(decodeURIComponent(link.href.split(',')[1]));
  const before = link.href, initial = calls.length;
  toggle.checked = true;
  toggle.onchange();
  for (const bad of [
    { ...pair, PRIVATE: null },
    { ...pair, bulletin: { ...pair.bulletin, constructor: 'PRIVATE' } },
    { ...pair, precedingBulletin: { ...pair.precedingBulletin, ['__proto__']: { PRIVATE: true } } },
  ]) {
    assert.match(await read(bad), /extra fields.*Selection unchanged/);
    assert.equal(select.value, issued.id);
    assert.equal(link.href, before);
  }
  const moved = Object.fromEntries(Object.entries({ ...pair, position: 9 }).reverse());
  assert.match(await read(moved), /matched at a new position/);
  assert.equal(select.value, updated.id);
  assert.match(await read(first), /matched the displayed archive/);
  assert.equal(select.value, issued.id);
  toggle.checked = false;
  toggle.onchange();
  assert.equal(result.textContent, '');
  assert.equal(select.value, issued.id);
  assert.match(await read({ ...pair, PRIVATE: 'PRIVATE' }), /Extra fields were ignored/);
  assert.equal(select.value, updated.id);
  assert.doesNotMatch(decodeURIComponent(link.href), /PRIVATE/);
  assert.equal(calls.length, initial);
});

test('comparison reads reject repeated names in one object, including escaped equivalents', async () => {
  const { get, select, calls, issued, updated, setRows, refresh } = await mountConsole();
  setRows([issued, updated]);
  await refresh();
  get('follow-latest').onclick();
  const link = get('follow-download');
  const pair = JSON.parse(decodeURIComponent(link.href.split(',')[1]));
  get('follow-previous').onclick();
  const before = link.href;
  const check = async text => {
    const file = get('follow-file');
    file.files = [{ size: text.length, text: async () => text }];
    await file.onchange();
    return get('follow-file-result').textContent;
  };
  const source = JSON.stringify(pair);
  for (const text of [
    '{"hazard":"PRIVATE",' + source.slice(1),
    '{"\\u0070osition":1,' + source.slice(1),
    source.replace('"bulletin":{', '"bulletin":{"id":"PRIVATE",'),
    source.replace('"precedingBulletin":{', '"precedingBulletin":{"le\\u0076el":99,'),
    '{"other":[{"PRIVATE":1,"PRIVATE":1}],' + source.slice(1),
  ]) {
    const message = await check(text);
    assert.match(message, /repeated field.*Selection unchanged/);
    assert.doesNotMatch(message, /PRIVATE/);
    assert.equal(select.value, issued.id);
    assert.equal(link.href, before);
  }
  const valid = { ...pair, notes: [{ id: '"id":1, "id":2 } {' }, { id: '\\' }] };
  assert.match(await check(JSON.stringify(valid, null, 2)), /matched/);
  assert.equal(select.value, updated.id);
  assert(calls.every(method => method === 'GET'));
});

test('late municipal comparison reads cannot change a newer selection, file or archive', async () => {
  for (const event of ['selection', 'file', 'failed', 'expired', 'changed', 'fields']) {
    const { get, select, issued, updated, setRows, setFollowId, refresh } = await mountConsole();
    const input = get('follow-file'), result = get('follow-file-result');
    get('follow-latest').onclick();
    const saved = decodeURIComponent(get('follow-download').href.split(',')[1]);
    setRows([issued, updated]);
    await refresh();
    get('follow-latest').onclick();
    let finish;
    input.files = [{ size: 400, text: () => new Promise(resolve => { finish = resolve; }) }];
    const pending = input.onchange();
    if (event === 'selection') {
      get('follow-previous').onclick();
      get('follow-next').onclick();
    } else if (event === 'file') {
      input.files = [{ size: 1, text: async () => '{' }];
      await input.onchange();
      assert.match(result.textContent, /Cannot read/);
    } else if (event === 'fields') {
      get('follow-known-fields').checked = true;
      get('follow-known-fields').onchange();
    } else {
      if (event === 'expired') setFollowId('another');
      else setRows(event === 'failed' ? null : [issued, { ...updated, level: 3 }]);
      await refresh();
    }
    const current = [select.value, result.textContent];
    finish(saved);
    await pending;
    assert.deepEqual([select.value, result.textContent], current);
  }
});

test('rejects an oversized comparison before opening it', async () => {
  const { get } = await mountConsole();
  let read = false;
  const input = get('follow-file');
  input.files = [{ size: 65537, text: async () => { read = true; } }];
  await input.onchange();
  assert.equal(read, false);
  assert.match(get('follow-file-result').textContent, /64 KiB/);
});

test('comparison diagnostics distinguish the two reports and a conflicting result without echoing file data', async () => {
  const { get, select, calls, issued, updated, setRows, refresh } = await mountConsole();
  const input = get('follow-file');
  const read = () => JSON.parse(decodeURIComponent(get('follow-download').href.split(',')[1]));
  const check = async (saved, reason) => {
    const previous = read();
    input.files = [{ size: 1024, text: async () => JSON.stringify(saved) }];
    await input.onchange();
    const message = get('follow-file-result').textContent;
    assert.match(message, reason);
    assert.match(message, /Selection unchanged/);
    assert.doesNotMatch(message, /PRIVATE/);
    assert.deepEqual(read(), previous);
  };
  get('follow-latest').onclick();
  const first = read();
  await check({ ...first, precedingBulletin: updated }, /no preceding report/);
  await check({ ...first, previousLevelMismatch: false }, /cannot be compared/);
  setRows([issued, { ...updated, previousLevel: 3 }]);
  await refresh();
  get('follow-latest').onclick();
  const pair = read();
  get('follow-previous').onclick();
  await check({ ...pair, bulletin: { ...pair.bulletin, id: 'PRIVATE' } }, /absent/);
  await check({ ...pair, bulletin: { ...pair.bulletin, issuedAt: 'PRIVATE', status: 'PRIVATE', previousLevel: 2 } },
    /Selected report differences: issue time, status, reported previous level/);
  await check({ ...pair, precedingBulletin: null }, /Only the displayed archive/);
  await check({ ...pair, precedingBulletin: { ...pair.precedingBulletin, id: 'PRIVATE', level: 2, PRIVATE: true } },
    /preceding report differs in these fields: bulletin ID, level/);
  await check({ ...pair, previousLevelMismatch: true }, /previous levels match/);
  setRows([issued, { ...updated, previousLevel: 2 }]);
  await refresh();
  await check({ ...pair, bulletin: { ...pair.bulletin, previousLevel: 2 } }, /previous levels differ/);
  assert.equal(select.value, issued.id);
  assert(calls.every(method => method === 'GET'));
});

test('a comparison counts strictly intervening omitted reports by precise time without changing replay evidence', async () => {
  const { get, calls, refresh, setRows, setUnlisted, setQueue, issued, updated, cancelled } = await mountConsole();
  const context = get('follow-between');
  const entry = (time, count = 1) => ({ issuedAt: '2026-11-27T' + time + '+09:00', count });
  setRows([issued, updated, cancelled]);
  await refresh();
  get('follow-latest').onclick();
  const download = get('follow-download').href;
  assert.equal(context.hidden, true);
  const omissionTimes = [
    entry('18:59:59'), entry('19:00:00'), entry('19:00:00.000001', 2), entry('19:29:59.999999'),
    entry('19:30:00'), entry('19:55:00'), entry('20:00:00'), entry('20:00:01'),
  ];
  setUnlisted(9);
  setQueue({ pendingDownloads: 0, omissionTimes });
  await refresh();
  assert.equal(context.hidden, false);
  assert.match(context.textContent, /1 saved report omitted.*19:55:00 JST/);
  assert.equal(get('follow-download').href, download);
  get('follow-previous').onclick();
  assert.match(context.textContent, /3 saved reports omitted.*2 issue times.*19:00:00.000001 JST.*19:29:59.999999 JST/);
  assert.match(context.textContent, /does not establish a level change or cancellation/);
  get('follow-previous').onclick();
  assert.equal(context.hidden, true);
  assert.equal(context.textContent, '');
  get('follow-next').onclick();
  assert.equal(context.hidden, false);
  setUnlisted(8);
  await refresh();
  assert.equal(context.hidden, true);
  assert.equal(context.textContent, '');
  setUnlisted(9);
  await refresh();
  assert.equal(context.hidden, false);
  setRows(null);
  await refresh();
  assert.equal(context.textContent, '');
  assert.equal(context.hidden, true);
  assert(calls.every(method => method === 'GET'));
});

test('an inserted saved bulletin splits the interval even if the selection remains', async () => {
  const { get, refresh, setRows, setUnlisted, setQueue, issued, updated, cancelled } = await mountConsole();
  const context = get('follow-between');
  setRows([issued, cancelled]);
  setUnlisted(1);
  setQueue({ pendingDownloads: 0, omissionTimes: [{ issuedAt: '2026-11-27T19:10:00+09:00', count: 1 }] });
  await refresh();
  get('follow-latest').onclick();
  assert.equal(context.hidden, false);
  setRows([issued, updated, cancelled]);
  await refresh();
  assert.equal(context.hidden, true);
  get('follow-previous').onclick();
  assert.match(context.textContent, /19:10:00 JST/);
});

test('the stage plan finds both drill paths and clears stale shortcuts on refresh', async () => {
  const { get, calls, select, issued, updated, cancelled, refresh, setRows, setQueue, setFollowId } = await mountConsole();
  const both = get('follow-with-stages');
  const none = get('follow-without-stages');
  const note = get('follow-stage-note');
  const plan = get('follow-plan');
  assert.equal(plan.hidden, true);
  const rows = [issued, updated, cancelled];
  const entries = rows.map(({ id }, i) => ({ id, stages: i ? [] : [1, 2] }));
  setRows(rows);
  setQueue({ replayPlan: entries });
  await refresh();
  assert.equal(plan.hidden, false);
  assert.equal(note.hidden, true);
  assert.equal(get('follow-plan-count').textContent, '3 saved · 1 with both stages\n2 without stages');
  both.onclick();
  assert.equal(select.value, issued.id);
  assert.equal(select.focused, true);
  assert.match(note.textContent, /stages 1 and 2/);
  assert.equal(both.hidden, true);
  get('s1').textContent = 'old preview';
  none.onclick();
  assert.equal(select.value, updated.id);
  assert.equal(get('s1').textContent, '');
  assert.match(note.textContent, /continuation/);
  none.onclick();
  assert.match(note.textContent, /cancellation/);
  none.onclick();
  assert.equal(select.value, updated.id);
  for (const invalid of [undefined, entries.slice(1), entries.slice().reverse(),
    [{ id: issued.id, stages: [2] }, ...entries.slice(1)],
    [entries[0], { id: updated.id, stages: [1, 2] }, entries[2]]]) {
    setQueue({ replayPlan: invalid });
    await refresh();
    assert.equal(plan.hidden, true);
    assert.equal(note.textContent, '');
    both.onclick();
    none.onclick();
    assert.equal(select.value, updated.id);
  }
  setRows([issued]);
  setQueue({ replayPlan: entries.slice(0, 1) });
  await refresh();
  assert.equal(none.hidden, true);
  assert.equal(both.hidden, false);
  both.onclick();
  assert.equal(select.value, issued.id);
  setFollowId('new reader');
  await refresh();
  assert.equal(plan.hidden, true);
  assert.equal(note.textContent, '');
  assert.ok(calls.every(method => method === 'GET'));
});

test('compares stages only for current changes and aligns revised entries by issue time', async () => {
  const { get, calls, select, issued, updated, cancelled, refresh, setRows, setQueue } = await mountConsole();
  const list = get('follow-current-list');
  const summary = get('follow-change-plan');
  const load = async rows => {
    setRows(rows);
    setQueue({ replayPlan: rows.map(({ id, status }) => ({ id, stages: status === '発表' ? [1, 2] : [] })) });
    await refresh();
  };
  await load([issued, updated, cancelled]);
  get('follow-baseline').onclick();
  assert.equal(summary.hidden, true);
  const early = { ...issued, id: 'backfill', issuedAt: '2026-11-27T09:30:00Z' };
  const revised = { ...updated, id: 'replacement', issuedAt: issued.issuedAt };
  const escalation = { ...issued, id: 'new', issuedAt: updated.issuedAt };
  const rows = [early, revised, escalation];
  await load(rows);
  assert.equal(summary.hidden, false);
  assert.match(summary.textContent, /2 with both stages · 1 without stages/);
  assert.equal(list.items.length, 3);
  assert.match(list.items[0].textContent, /Drill preview · stages 1 and 2$/);
  assert.match(list.items[1].textContent, /stages 1 and 2 → no stages/);
  assert.match(list.items[2].textContent, /no stages → stages 1 and 2/);
  assert.equal(select.value, '');
  setQueue({ replayPlan: [{ id: early.id, stages: [1, 2] }] });
  await refresh();
  assert.equal(summary.hidden, true);
  assert.equal(summary.textContent, '');
  assert.ok(list.items.every(item => !item.textContent.includes('Drill preview')));
  await load(rows);
  assert.match(list.items[1].textContent, /stages 1 and 2 → no stages/);
  get('follow-baseline').onclick();
  assert.equal(summary.hidden, true);
  assert.equal(summary.textContent, '');
  await load([early]);
  assert.equal(summary.hidden, true);
  assert.equal(list.items.length, 0);
  assert.ok(calls.every(method => method === 'GET'));
});

test('inspect a saved issuance only through matching levels and a complete omission breakdown', async () => {
  const { get, select, calls, refresh, setRows, setUnlisted, setQueue, issued, updated, cancelled } = await mountConsole();
  const note = get('follow-origin'), jump = get('follow-select-origin');
  const rows = [issued, { ...updated, previousLevel: 3 }, { ...cancelled, previousLevel: 4 }];
  const queue = omissionTimes => setQueue({ pendingDownloads: 0, omissionTimes });
  setRows(rows);
  queue([]);
  await refresh();
  get('follow-latest').onclick();
  assert.equal(jump.hidden, false);
  assert.match(note.textContent, /19:00:00 JST.*bulletin 1/);
  const download = get('follow-download').href;
  const stale = jump.onclick;
  const before = calls.length;
  jump.onclick();
  assert.equal(select.value, issued.id);
  assert.equal(select.focused, true);
  assert.equal(jump.hidden, true);
  assert.equal(note.hidden, true);
  assert.equal(calls.length, before);
  get('follow-latest').onclick();
  for (const time of ['19:00:00', '19:29:59.999999', '19:30:00', '20:00:00']) {
    setUnlisted(1);
    queue([{ issuedAt: '2026-11-27T' + time + '+09:00', count: 1 }]);
    await refresh();
    assert.equal(jump.hidden, true);
    assert.equal(jump.onclick, null);
    assert.match(note.textContent, /No continuous link/);
    stale();
    assert.equal(select.value, cancelled.id);
    assert.equal(get('follow-download').href, download);
  }
  queue([{ issuedAt: '2026-11-27T20:00:00.000001+09:00', count: 1 }]);
  await refresh();
  assert.equal(jump.hidden, false);
  setUnlisted(2);
  await refresh();
  assert.equal(jump.hidden, true);
  queue([]);
  setUnlisted(0);
  for (const previousLevel of [null, 2]) {
    setRows([issued, { ...updated, previousLevel }, rows[2]]);
    await refresh();
    assert.equal(jump.hidden, true);
  }
  const downgrade = { ...updated, status: '警報から注意報', level: 2, previousLevel: 3 };
  setRows([issued, downgrade, { ...cancelled, previousLevel: 2 }]);
  await refresh();
  get('follow-latest').onclick();
  assert.match(note.textContent, /bulletin 1/);
  get('follow-previous').onclick();
  assert.match(note.textContent, /bulletin 1/);
  setRows([issued, { ...updated, status: '発表' }, rows[2]]);
  await refresh();
  get('follow-latest').onclick();
  assert.match(note.textContent, /bulletin 2/);
  assert.equal(jump.hidden, false);
  setRows(null);
  await refresh();
  assert.equal(note.hidden, true);
  assert.equal(jump.onclick, null);
  assert.ok(calls.every(method => method === 'GET'));
});

test('inspect the first unverified update until a fresh issuance or a closed sequence', async () => {
  const { get, select, calls, refresh, setRows, setUnlisted, setQueue, issued, updated, cancelled } = await mountConsole();
  const note = get('follow-origin'), inspect = get('follow-select-break');
  const end = { ...cancelled, previousLevel: 4 };
  const middle = { ...updated, previousLevel: 3 };
  const queue = omissionTimes => setQueue({ pendingDownloads: 0, omissionTimes });
  setRows([issued, { ...updated, previousLevel: 2 }, end]);
  queue([]);
  await refresh();
  get('follow-latest').onclick();
  assert.match(note.textContent, /bulletin 2.*previous level differs/);
  assert.equal(inspect.hidden, false);
  const before = calls.length;
  inspect.onclick();
  assert.equal(select.value, updated.id);
  assert.equal(select.focused, true);
  assert.equal(inspect.hidden, true);
  assert.equal(inspect.onclick, null);
  assert.equal(calls.length, before);
  get('follow-latest').onclick();
  setRows([issued, middle, end]);
  setUnlisted(1);
  queue([{ issuedAt: '2026-11-27T19:30:00+09:00', count: 1 }]);
  await refresh();
  assert.match(note.textContent, /bulletin 2.*shares a time with bulletin 2/);
  const stale = inspect.onclick;
  queue([{ issuedAt: '2026-11-27T19:45:00+09:00', count: 1 }]);
  await refresh();
  stale();
  assert.equal(select.value, cancelled.id);
  assert.match(note.textContent, /bulletin 3.*between bulletins 2 and 3/);
  assert.equal(inspect.onclick, null);
  queue([]);
  await refresh();
  assert.match(note.textContent, /breakdown is incomplete/);
  setUnlisted(0);
  for (const [rows, reason] of [
    [[issued, updated, end], /bulletin 2.*missing/],
    [[middle, end], /bulletin 1.*window begins/],
    [[issued, { ...middle, level: null, status: '解除' }, end], /bulletin 3.*cancellation/],
    [[issued, { ...updated, previousLevel: null, level: null, status: '発表警報・注意報はなし' }, end], /bulletin 3.*no warnings/],
  ]) {
    setRows(rows);
    await refresh();
    get('follow-latest').onclick();
    assert.match(note.textContent, reason);
    assert.equal(get('follow-select-origin').onclick, null);
  }
  setRows([updated, { ...issued, issuedAt: '2026-11-27T10:45:00Z', level: 4 }, end]);
  await refresh();
  get('follow-latest').onclick();
  assert.match(note.textContent, /Linked to.*bulletin 2/);
  assert.equal(inspect.onclick, null);
  setRows([updated, end]);
  await refresh();
  get('follow-latest').onclick();
  assert.equal(inspect.hidden, false);
  setRows(null);
  await refresh();
  assert.equal(inspect.onclick, null);
  assert.equal(note.textContent, '');
  assert.ok(calls.every(method => method === 'GET'));
});

test('return once from an issuance or break without restoring stale comparison evidence', async () => {
  const { get, select, calls, refresh, setRows, setQueue, setUnlisted, issued, updated, cancelled } = await mountConsole();
  const middle = { ...updated, previousLevel: 3 };
  const end = { ...cancelled, previousLevel: 4 };
  const back = get('follow-return');
  setRows([issued, middle, end]);
  setQueue({ pendingDownloads: 0, omissionTimes: [] });
  await refresh();
  get('follow-latest').onclick();
  const comparison = get('follow-download').href;
  get('follow-select-origin').onclick();
  assert.equal(back.hidden, false);
  assert.match(back.textContent, /Return to bulletin 3.*20:00:00 JST/);
  await refresh();
  const before = calls.length;
  back.onclick();
  assert.equal(calls.length, before);
  assert.equal(select.value, cancelled.id);
  assert.equal(select.focused, true);
  assert.equal(get('follow-download').href, comparison);
  assert.equal(back.hidden, true);
  assert.equal(back.onclick, null);
  setUnlisted(1);
  setQueue({ pendingDownloads: 0, omissionTimes: [{ issuedAt: '2026-11-27T19:15:00+09:00', count: 1 }] });
  await refresh();
  get('follow-select-break').onclick();
  assert.equal(select.value, middle.id);
  setUnlisted(0);
  setQueue({ pendingDownloads: 0, omissionTimes: [] });
  await refresh();
  back.onclick();
  assert.equal(select.value, end.id);
  assert.match(get('follow-origin').textContent, /Linked to/);
  get('follow-select-origin').onclick();
  const detached = back.onclick;
  get('follow-next').onclick();
  assert.equal(back.onclick, null);
  get('follow-previous').onclick();
  detached();
  assert.equal(select.value, issued.id);
  get('follow-latest').onclick();
  get('follow-select-origin').onclick();
  setRows([issued, middle, { ...end, previousLevel: 2 }]);
  await refresh();
  assert.equal(back.onclick, null);
  assert.equal(back.textContent, '');
  get('follow-next').onclick();
  get('follow-select-origin').onclick();
  setRows(null);
  await refresh();
  assert.equal(back.hidden, true);
  assert.equal(back.onclick, null);
  assert.ok(calls.every(method => method === 'GET'));
});

test('cycle unlinked changes using the full sequence and current omission evidence', async () => {
  const { get, select, calls, refresh, setRows, setQueue, setUnlisted, issued, updated, cancelled } = await mountConsole();
  const note = get('follow-trace-counts'), next = get('follow-unlinked');
  const rows = [
    { ...issued, previousLevel: 2 },
    { ...updated, id: 'equal', issuedAt: '2026-11-27T10:15:00Z', previousLevel: 3, level: 3 },
    { ...updated, previousLevel: 3 },
    { ...cancelled, previousLevel: 4 },
  ];
  setRows(rows);
  setQueue({ pendingDownloads: 0, omissionTimes: [] });
  await refresh();
  assert.match(note.textContent, /saved issuance 3.*verified issuance 0/);
  assert.equal(next.hidden, true);
  assert.equal(next.onclick, null);
  const totals = get('follow-movement-counts').textContent;
  setUnlisted(1);
  setQueue({ pendingDownloads: 0, omissionTimes: [{ issuedAt: '2026-11-27T19:10:00+09:00', count: 1 }] });
  await refresh();
  assert.equal(next.hidden, false);
  assert.equal(get('follow-movement-counts').textContent, totals);
  assert.match(note.textContent, /saved issuance 1.*verified issuance 2/);
  const before = calls.length;
  next.onclick();
  assert.equal(select.value, updated.id);
  assert.equal(get('follow-evidence').open, true);
  assert.match(get('follow-origin').textContent, /bulletin 2.*between bulletins 1 and 2/);
  next.onclick();
  assert.equal(select.value, cancelled.id);
  next.onclick();
  assert.equal(select.value, updated.id);
  assert.equal(select.focused, true);
  assert.equal(calls.length, before);
  const stale = next.onclick;
  setUnlisted(0);
  setQueue({ pendingDownloads: 0, omissionTimes: [] });
  await refresh();
  stale();
  assert.equal(select.value, updated.id);
  assert.equal(next.onclick, null);
  setRows([rows[1], rows[3]]);
  await refresh();
  assert.match(note.textContent, /saved issuance 0.*verified issuance 1/);
  next.onclick();
  assert.equal(select.value, cancelled.id);
  setRows(null);
  await refresh();
  assert.equal(next.onclick, null);
  assert.equal(note.textContent, '');
  assert.ok(calls.every(method => method === 'GET'));
});

test('group changes by their first interruption and retire stale shortcuts on refresh', async () => {
  const { get, select, calls, refresh, setRows, setQueue, issued, updated, cancelled } = await mountConsole();
  const group = get('follow-gaps');
  const mismatch = get('follow-gap-mismatch'), after = get('follow-gap-cancel');
  const earlier = { ...updated, id: 'first', issuedAt: '2026-11-27T10:10:00Z', previousLevel: 2, level: 2 };
  const last = { ...updated, id: 'after', issuedAt: '2026-11-27T11:30:00Z', previousLevel: 3 };
  setQueue({pendingDownloads: 0, omissionTimes: []});
  setRows([issued, earlier, {...updated, previousLevel: 2}, {...cancelled, previousLevel: 4}, last]);
  await refresh();
  assert.equal(group.hidden, false);
  assert.equal(mismatch.textContent, 'Previous level differs (2)');
  assert.equal(after.textContent, 'After cancellation (1)');
  assert.equal(get('follow-gap-start').hidden, true);
  const before = calls.length;
  mismatch.onclick();
  assert.equal(select.value, updated.id);
  assert.equal(get('follow-evidence').open, true);
  assert.match(get('follow-origin').textContent, /bulletin 2.*differs/);
  mismatch.onclick();
  assert.equal(select.value, cancelled.id);
  after.onclick();
  assert.equal(select.value, last.id);
  mismatch.onclick();
  assert.equal(select.value, updated.id);
  assert.equal(calls.length, before);
  const stale = mismatch.onclick;
  setRows([issued, {...updated, previousLevel: 3}, {...cancelled, previousLevel: 4}]);
  await refresh();
  assert.equal(group.hidden, true);
  assert.equal(mismatch.onclick, null);
  assert.equal(select.value, ''); // The same ID now has different previous-level evidence.
  stale();
  assert.equal(select.value, '');
  setRows([last]);
  await refresh();
  assert.equal(get('follow-gap-start').textContent, 'No initial issuance in window (1)');
  setRows(null);
  await refresh();
  assert.equal(group.hidden, true);
  assert.equal(get('follow-gap-start').onclick, null);
  assert.equal(get('follow-gap-start').textContent, '');
  assert.ok(calls.every(method => method === 'GET'));
});

test('trace labels distinguish missing levels, no warnings, tied omissions and incomplete evidence', async () => {
  const { get, refresh, setRows, setQueue, setUnlisted, issued, updated, cancelled } = await mountConsole();
  const change = {...updated, previousLevel: 3};
  setQueue({pendingDownloads: 0, omissionTimes: []});
  setRows([issued, updated, {...cancelled, previousLevel: 4}]);
  await refresh();
  assert.equal(get('follow-gap-unknown').textContent, 'Missing level (1)');
  setRows([{...issued, status: '発表警報・注意報はなし', level: null}, change]);
  await refresh();
  assert.equal(get('follow-gap-clear').textContent, 'After a no-warning report (1)');
  setRows([issued, change]);
  setUnlisted(1);
  setQueue({pendingDownloads: 0, omissionTimes: [{issuedAt: '2026-11-27T19:00:00+09:00', count: 1}]});
  await refresh();
  assert.equal(get('follow-gap-omitted').textContent, 'Area omitted (1)');
  setQueue({pendingDownloads: 0});
  await refresh();
  assert.equal(get('follow-gap-omitted').hidden, true);
  assert.equal(get('follow-gap-incomplete').textContent, 'Incomplete omission evidence (1)');
});

test('visit each interrupted sequence once even when its first update reports no change', async () => {
  const { get, select, calls, refresh, setRows, setQueue, issued, updated, cancelled } = await mountConsole();
  const next = get('follow-interruption'), note = get('follow-origin');
  const first = { ...updated, id: 'same', issuedAt: '2026-11-27T10:10:00Z', previousLevel: 2, level: 2 };
  const second = { ...updated, id: 'after', issuedAt: '2026-11-27T11:30:00Z', previousLevel: 3 };
  setQueue({ pendingDownloads: 0, omissionTimes: [] });
  setRows([issued, first, { ...updated, previousLevel: 2 }, { ...cancelled, previousLevel: 4 }, second]);
  await refresh();
  assert.equal(next.hidden, false);
  assert.equal(next.textContent, 'Next interrupted sequence (2)');
  const before = calls.length;
  next.onclick();
  assert.equal(select.value, first.id);
  assert.equal(select.focused, true);
  assert.equal(get('follow-evidence').open, true);
  assert.match(note.textContent, /bulletin 2.*level differs.*interrupted sequence · 2/);
  next.onclick();
  assert.equal(select.value, second.id);
  assert.match(note.textContent, /bulletin 5.*cancellation.*interrupted sequence · 1/);
  next.onclick();
  assert.equal(select.value, first.id);
  assert.equal(calls.length, before);
  const stale = next.onclick;
  setRows([first, { ...issued, issuedAt: updated.issuedAt, previousLevel: 2 }]);
  await refresh();
  assert.equal(next.hidden, true);
  assert.equal(next.onclick, null);
  const current = select.value;
  stale();
  assert.equal(select.value, current);
  setRows(null);
  await refresh();
  assert.equal(next.onclick, null);
  assert.ok(calls.every(method => method === 'GET'));
});

test('cycle changes only within the selected verified or interrupted sequence', async () => {
  const { get, select, calls, refresh, setRows, setQueue, setUnlisted, issued, updated, cancelled } = await mountConsole();
  const move = get('follow-sequence-change'), back = get('follow-return');
  const rows = [
    { ...issued, previousLevel: 2 },
    { ...updated, previousLevel: 3 },
    { ...updated, id: 'level', issuedAt: '2026-11-27T10:35:00Z', level: 4, previousLevel: 4 },
    { ...updated, id: 'down', issuedAt: '2026-11-27T10:45:00Z', level: 3, previousLevel: 4 },
    { ...cancelled, previousLevel: 3 },
    { ...issued, id: 'new', issuedAt: '2026-11-27T11:05:00Z', previousLevel: 2 },
  ];
  setRows(rows);
  setUnlisted(1);
  setQueue({ pendingDownloads: 0, omissionTimes: [{ issuedAt: '2026-11-27T19:35:00+09:00', count: 1 }] });
  await refresh();
  assert.equal(move.hidden, true);
  get('follow-rise').onclick();
  const before = calls.length;
  for (const n of [2, 1]) {
    assert.equal(move.textContent, 'Next change in this sequence · bulletin ' + n);
    move.onclick();
    assert.equal(select.value, rows[n - 1].id);
  }
  back.onclick();
  assert.equal(select.value, updated.id);
  get('follow-interruption').onclick();
  assert.equal(select.value, 'level');
  for (const id of ['down', cancelled.id, 'down']) {
    move.onclick();
    assert.equal(select.value, id);
    assert.equal(select.focused, true);
  }
  const stale = move.onclick;
  get('follow-latest').onclick();
  assert.equal(select.value, 'new');
  assert.equal(move.hidden, true);
  assert.equal(move.onclick, null);
  stale();
  assert.equal(select.value, 'new');
  assert.equal(calls.length, before);
  get('follow-interruption').onclick();
  const old = move.onclick;
  setRows(null);
  await refresh();
  old();
  assert.equal(move.onclick, null);
  assert.equal(move.textContent, '');
  assert.ok(calls.every(method => method === 'GET'));
});

test('local archive read history survives failures, ignores pauses and clears at expiry', async () => {
  let now = Date.parse('2026-11-27T14:59:00Z');
  class Clock extends Date { static now() { return now; } }
  const { get, calls, refresh, setRows, setFollowId, issued } =
    await mountConsole(undefined, null, { clock: Clock, initialRows: null });
  const checks = () => get('follow-checks').textContent;
  assert.match(checks(), /Last failed check 27 Nov 2026(?:,| at) 23:59:00 JST\nNo successful archive read yet\nLocal archive only/);
  setRows([issued]);
  now += 61000;
  await refresh();
  const success = checks();
  assert.match(success, /^Last successful archive read 28 Nov 2026(?:,| at) 00:00:01 JST\nLocal archive only$/);
  let complete;
  setRows(new Promise(resolve => { complete = resolve; }));
  const pending = refresh();
  assert.match(checks(), /Checking saved bulletins/);
  assert.ok(checks().includes(success));
  await refresh();
  now += 61000;
  complete([issued, issued]);
  await pending;
  assert.match(checks(), /Last failed check .*00:01:02 JST\nLast successful archive read .*00:00:01 JST/);
  setRows(null);
  now += 61000;
  await refresh();
  assert.match(checks(), /00:02:03 JST\nLast successful archive read .*00:00:01 JST\n2 consecutive failed checks/);
  const failed = checks();
  get('follow-pause').onclick();
  await refresh();
  assert.equal(checks(), failed);
  setRows([]);
  now += 61000;
  await get('follow-refresh').onclick();
  assert.match(checks(), /^Last successful archive read .*00:03:04 JST\nLocal archive only$/);
  setFollowId('replacement');
  await get('follow-refresh').onclick();
  assert.equal(checks(), '');
  assert.deepEqual(calls, Array(7).fill('GET'));
});

test('inspect the last saved row and counts without crossing a trace gap or a cancellation', async () => {
  const { get, select, calls, refresh, setRows, setQueue, issued, updated, cancelled } = await mountConsole();
  setQueue({ pendingDownloads: 0, omissionTimes: [] });
  const end = get('follow-sequence-end'), totals = get('follow-sequence-summary');
  const rows = [
    { ...issued, previousLevel: 2 },
    { ...updated, previousLevel: 3 },
    { ...updated, id: 'steady', issuedAt: '2026-11-27T10:35:00Z', previousLevel: 4 },
    { ...updated, id: 'gap', issuedAt: '2026-11-27T10:45:00Z', previousLevel: 5 },
    { ...cancelled, previousLevel: 4 },
    { ...updated, id: 'after', issuedAt: '2026-11-27T11:05:00Z', previousLevel: 4 },
  ];
  setRows(rows);
  await refresh();
  const before = calls.length;
  assert.equal(totals.hidden, true);
  get('follow-rise').onclick();
  assert.equal(totals.textContent, 'Saved bulletins 1–3 · 3 total. Reported increases 2 · decreases 0 · cancellations 0.');
  assert.match(end.textContent, /sequence · 3$/);
  const stale = end.onclick;
  end.onclick();
  assert.equal(select.value, 'steady');
  assert.equal(end.hidden, true);
  get('follow-return').onclick();
  assert.equal(select.value, issued.id);
  get('follow-interruption').onclick();
  assert.match(totals.textContent, /4–5 · 2 total.*increases 0 · decreases 1 · cancellations 1/);
  end.onclick();
  assert.equal(select.value, cancelled.id);
  get('follow-latest').onclick();
  assert.match(totals.textContent, /6–6 · 1 total/);
  assert.equal(calls.length, before);
  setRows(null);
  await refresh();
  stale();
  assert.equal(totals.textContent, '');
  assert.equal(end.onclick, null);
  assert.equal(select.value, '');
});

test('keep no-warning boundaries separate from earlier saved issuances and new issuances', async () => {
  const { get, select, refresh, setRows, issued, updated } = await mountConsole();
  const summary = get('follow-sequence-summary');
  const rows = [issued,
    { ...updated, id: 'none', status: '発表警報・注意報はなし', level: null },
    { ...updated, issuedAt: '2026-11-27T10:35:00Z', previousLevel: 3 },
    { ...issued, id: 'new', issuedAt: '2026-11-27T10:45:00Z' }];
  setRows(rows);
  await refresh();
  select.value = 'none';
  select.onchange();
  assert.match(summary.textContent, /2–3 · 2 total.*increases 1/);
  get('follow-sequence-end').onclick();
  assert.equal(select.value, updated.id);
  assert.match(get('follow-origin').textContent, /no warnings/);
  const back = get('follow-return').onclick;
  setRows(rows.slice(0, 2));
  await refresh();
  back();
  assert.equal(summary.hidden, true);
});

test('filters local change shortcuts by trace without filtering the timeline or either export', async () => {
  let blob;
  const download = {
    urls: { createObjectURL(value) { blob = value; return 'blob:local'; } },
    link: { click() {} }, schedule() {},
  };
  const { get, calls, select, issued, updated, cancelled, setRows, setQueue, refresh } =
    await mountConsole(undefined, download);
  setRows([
    { ...issued, previousLevel: 2 }, { ...updated, previousLevel: 3 },
    { ...cancelled, previousLevel: 4 },
    { ...updated, id: 'later', issuedAt: '2026-11-27T12:00:00Z', previousLevel: 5 },
    { ...cancelled, id: 'later-stop', issuedAt: '2026-11-27T13:00:00Z', previousLevel: 4 },
  ]);
  setQueue({ omissionTimes: [] });
  await refresh();
  const filter = get('follow-link-filter'), counts = get('follow-movement-counts');
  const rise = get('follow-rise'), fall = get('follow-fall'), stop = get('follow-cancelled');
  const scope = value => { filter.value = value; filter.onchange(); };
  const save = traced => {
    const option = get('follow-include-trace');
    option.checked = traced;
    option.onchange();
    get('follow-save-movements').onclick();
    return blob.text();
  };
  const before = calls.length;
  const plain = await save(false), traced = await save(true);
  assert.equal(JSON.parse(traced).changes.length, 5);
  scope('linked');
  assert.equal(counts.textContent, 'Increases 2 · Decreases 0 · Cancellations 1');
  assert.equal(fall.onclick, null);
  rise.onclick();
  assert.equal(select.value, issued.id);
  assert.equal(get('follow-evidence').open, true);
  rise.onclick();
  assert.equal(select.value, updated.id);
  rise.onclick();
  assert.equal(select.value, issued.id);
  const stale = stop.onclick;
  scope('unlinked');
  stale();
  assert.equal(select.value, issued.id);
  assert.equal(counts.textContent, 'Increases 0 · Decreases 1 · Cancellations 1');
  assert.equal(rise.hidden, true);
  fall.onclick();
  assert.equal(select.value, 'later');
  stop.onclick();
  assert.equal(select.value, 'later-stop');
  assert.equal(select.options.length, 6);
  assert.equal(await save(true), traced);
  assert.equal(await save(false), plain);
  scope('all');
  stop.onclick();
  assert.equal(select.value, cancelled.id);
  assert.equal(calls.length, before);
});

test('rebuilds issuance-filtered shortcuts when only omission evidence changes and clears detached handlers', async () => {
  const { get, select, issued, updated, cancelled, setRows, setQueue, setUnlisted, setFollowId, refresh } = await mountConsole();
  const rows = [issued, { ...updated, previousLevel: 3 }, { ...cancelled, previousLevel: 4 }];
  setRows(rows);
  setQueue({ omissionTimes: [] });
  await refresh();
  const filter = get('follow-link-filter'), stop = get('follow-cancelled');
  filter.value = 'unlinked';
  filter.onchange();
  assert.equal(get('follow-movement-counts').textContent, 'No reported changes match this filter.');
  assert.equal(stop.onclick, null);
  setUnlisted(1);
  setQueue({ omissionTimes: [{ issuedAt: '2026-11-27T19:30:00+09:00', count: 1 }] });
  await refresh();
  assert.equal(filter.value, 'unlinked');
  assert.equal(get('follow-movement-counts').textContent, 'Increases 1 · Decreases 0 · Cancellations 1');
  const old = filter.onchange, jump = stop.onclick;
  setUnlisted(0);
  setQueue({ omissionTimes: [] });
  await refresh();
  old();
  jump();
  assert.equal(select.value, '');
  assert.equal(stop.onclick, null);
  for (const reset of [[issued], null, rows]) {
    if (reset === rows) setFollowId('replacement');
    setRows(reset);
    await refresh();
    assert.equal(filter.value, 'all');
    assert.equal(filter.onchange, null);
    if (reset === rows) break;
    setRows(rows);
    await refresh();
    filter.value = 'linked';
    filter.onchange();
  }
});

test('compare all saved sequences including groups without reported changes and no-warning boundaries', async () => {
  const { get, calls, select, issued, updated, cancelled, setRows, setQueue, refresh } = await mountConsole();
  const list = get('follow-sequence-list');
  setQueue({ omissionTimes: [] });
  const noWarning = { ...updated, id: 'none', status: '発表警報・注意報はなし', level: null };
  setRows([issued, noWarning]);
  await refresh();
  assert.equal(get('follow-movements').hidden, true);
  assert.equal(get('follow-sequences').hidden, false);
  assert.equal(get('follow-sequence-count').textContent, 'Saved sequences · 2');
  assert.match(list.items[0].children[0].textContent, /^Saved issuance · Bulletins 1–1 · Increases 0/);
  assert.match(list.items[1].children[0].textContent, /^No-warning report · Bulletins 2–2/);
  const stale = list.items[1].child.onclick;
  setRows([issued, { ...updated, previousLevel: 3 }, { ...cancelled, previousLevel: 4 },
    { ...updated, id: 'later', issuedAt: '2026-11-27T12:00:00Z', previousLevel: 5 }]);
  await refresh();
  stale();
  assert.equal(select.value, '');
  assert.equal(list.items.length, 2);
  assert.match(list.items[0].children[0].textContent, /1–3 · Increases 1 · Decreases 0 · Cancellations 1$/);
  assert.match(list.items[1].children[0].textContent, /^After cancellation · Bulletins 4–4 .*Decreases 1/);
  const stable = list.items[1].child;
  await refresh();
  assert.equal(list.items[1].child, stable);
  const before = calls.length;
  get('follow-link-filter').value = 'linked';
  get('follow-link-filter').onchange();
  stable.onclick();
  assert.equal(select.value, 'later');
  assert.equal(select.focused, true);
  assert.equal(get('follow-evidence').open, true);
  assert.match(get('follow-sequence-summary').textContent, /4–4/);
  select.focused = false;
  stable.onclick();
  assert.equal(select.focused, true);
  assert.equal(calls.length, before);
});

test('rebuild sequence boundaries on omission changes alone and clear detached choices on failures or expiry', async () => {
  const { get, select, issued, updated, cancelled, setRows, setQueue, setUnlisted, setFollowId, refresh } = await mountConsole();
  const rows = [issued, { ...updated, previousLevel: 3 }, { ...cancelled, previousLevel: 4 }];
  const list = get('follow-sequence-list');
  setRows(rows);
  setQueue({ omissionTimes: [] });
  await refresh();
  const last = list.items[0].children.find(node => node.tag === 'button' && node.textContent.startsWith('Last ·'));
  assert.match(last.textContent, /^Last · bulletin 3/);
  const old = last.onclick;
  assert.equal(list.items.length, 1);
  setUnlisted(1);
  await refresh();
  assert.match(list.items[1].children[0].textContent, /^Incomplete omission evidence/);
  const incomplete = list.items[1].child.onclick;
  setQueue({ omissionTimes: [{ issuedAt: '2026-11-27T19:30:00+09:00', count: 1 }] });
  await refresh();
  assert.equal(list.items.length, 2);
  assert.match(list.items[1].children[0].textContent, /^Area omitted · Bulletins 2–3/);
  old();
  incomplete();
  assert.equal(select.value, '');
  for (const outcome of [[], null, 'expired']) {
    const detached = list.items[1].child.onclick;
    if (outcome === 'expired') setFollowId('different');
    else setRows(outcome);
    await refresh();
    detached();
    assert.equal(select.value, '');
    assert.equal(get('follow-sequences').hidden, true);
    assert.equal(get('follow-sequence-count').textContent, '');
    assert.equal(list.items.length, 0);
    if (outcome !== 'expired') {
      setRows(rows);
      await refresh();
    }
  }
});

test('saved sequence endpoints use the recorded times, statuses and levels without starting a drill', async () => {
  const { get, calls, select, issued, updated, cancelled, setRows, setQueue, refresh } = await mountConsole();
  const list = get('follow-sequence-list');
  setQueue({ omissionTimes: [] });
  setRows([issued, { ...updated, previousLevel: 3, issuedAt: '2026-11-27T10:30:00.123456Z' }]);
  await refresh();
  const [, first, last] = list.items[0].children;
  assert.match(first.textContent, /^First · bulletin 1\n2026-11-27 19:00:00 JST\n発表 · Level 3$/);
  assert.match(last.textContent, /^Last · bulletin 2\n2026-11-27 19:30:00\.123456 JST\n継続 · Level 4$/);
  await refresh();
  assert.equal(list.items[0].children[2], last);
  const before = calls.length;
  last.onclick();
  assert.equal(select.value, 'update');
  assert.equal(select.focused, true);
  assert.equal(get('follow-evidence').open, true);
  first.onclick();
  assert.equal(select.value, 'a');
  assert.equal(calls.length, before);
  setRows([issued, { ...updated, previousLevel: 3 }, { ...cancelled, previousLevel: 4 }]);
  await refresh();
  last.onclick();
  assert.equal(select.value, 'a');
  const end = list.items[0].children[2];
  assert.match(end.textContent, /^Last · bulletin 3\n2026-11-27 20:00:00 JST\n解除$/);
  end.onclick();
  assert.equal(select.value, 'b');
});

test('a single bulletin offers one action and stale final shortcuts cannot cross an omission', async () => {
  const { get, select, issued, updated, setRows, setQueue, setUnlisted, refresh } = await mountConsole();
  const list = get('follow-sequence-list');
  setRows([issued, { ...updated, previousLevel: 3 }]);
  setQueue({ omissionTimes: [] });
  await refresh();
  const old = list.items[0].children[2];
  setUnlisted(1);
  setQueue({ omissionTimes: [{ issuedAt: '2026-11-27T19:15:00+09:00', count: 1 }] });
  await refresh();
  assert.equal(list.items.length, 2);
  old.onclick();
  assert.equal(select.value, '');
  for (const [i, item] of list.items.entries()) {
    assert.equal(item.children.length, 2);
    assert.ok(item.children[1].textContent.startsWith('Only · bulletin ' + (i + 1) + '\n'));
  }
  list.items[1].children[1].onclick();
  assert.equal(select.value, 'update');
});

test('expand intermediate reports once in order without inferring changes or replaying them', async () => {
  const { get, calls, select, issued, updated, cancelled, setRows, setQueue, refresh } = await mountConsole();
  const list = get('follow-sequence-list');
  setQueue({ omissionTimes: [] });
  setRows([issued,
    { ...updated, previousLevel: 3, issuedAt: '2026-11-27T10:15:00.123456Z' },
    { ...updated, id: 'same', previousLevel: 4 },
    { ...updated, id: 'lower', issuedAt: '2026-11-27T10:45:00Z', level: 3, previousLevel: 4 },
    { ...cancelled, previousLevel: 3 }]);
  await refresh();
  const before = calls.length;
  const middle = list.items[0].children[3];
  assert.equal(middle.tag, 'details');
  assert.equal(middle.children.length, 1);
  assert.equal(middle.children[0].textContent, 'Between endpoints · 3 saved · bulletins 2–4');
  middle.ontoggle();
  assert.equal(middle.children.length, 1);
  middle.open = true;
  middle.ontoggle();
  assert.equal(middle.ontoggle, null);
  assert.equal(select.value, '');
  assert.equal(middle.children.length, 4);
  const [, up, same, down] = middle.children;
  assert.match(up.textContent, /^Reported increase · bulletin 2\n2026-11-27 19:15:00\.123456 JST\n継続 · Level 4\nReported previous level 3$/);
  assert.match(same.textContent, /^Saved update · bulletin 3/);
  assert.match(down.textContent, /^Reported decrease · bulletin 4/);
  for (const [button, id] of [[down, 'lower'], [same, 'same'], [up, 'update']]) {
    button.onclick();
    assert.equal(select.value, id);
    assert.equal(select.focused, true);
    assert.equal(get('follow-evidence').open, true);
  }
  assert.equal(calls.length, before);
  await refresh();
  assert.equal(list.items[0].children[3], middle);
  assert.equal(middle.open, true);
});

test('an omission invalidates expanded and unopened intermediate shortcuts without moving the selection', async () => {
  const { get, select, issued, updated, cancelled, setRows, setUnlisted, setQueue, refresh } = await mountConsole();
  const list = get('follow-sequence-list');
  setRows([issued, { ...updated, previousLevel: 3 }, { ...cancelled, previousLevel: 4 }]);
  setQueue({ omissionTimes: [] });
  await refresh();
  const old = list.items[0].children[3];
  assert.equal(old.children[0].textContent, 'Between endpoints · 1 saved · bulletin 2');
  old.open = true;
  old.ontoggle();
  const detached = old.children[1];
  const split = async () => {
    setUnlisted(1);
    setQueue({ omissionTimes: [{ issuedAt: '2026-11-27T19:15:00+09:00', count: 1 }] });
    await refresh();
    assert.equal(list.items.length, 2);
    assert.ok(list.items.every(item => item.children.every(node => node.tag !== 'details')));
  };
  await split();
  detached.onclick();
  assert.equal(select.value, '');
  setUnlisted(0);
  setQueue({ omissionTimes: [] });
  await refresh();
  const late = list.items[0].children[3];
  await split();
  late.open = true;
  late.ontoggle();
  assert.equal(late.children.length, 1);
});

test('inspect JST day endpoints and cycle only explicit changes inside that day', async () => {
  const { get, calls, select, issued, updated, cancelled, setRows, refresh } = await mountConsole();
  const day = get('follow-day'), note = get('follow-day-summary');
  const last = get('follow-last'), next = get('follow-day-change');
  const rise = { ...updated, id: 'rise', issuedAt: '2026-11-27T15:00:00Z', previousLevel: 3 };
  const fall = { ...updated, id: 'fall', issuedAt: '2026-11-28T00:00:00.000001+09:00', previousLevel: 4, level: 3 };
  const end = { ...cancelled, issuedAt: '2026-11-28T02:00:00Z' };
  setRows([issued, updated, rise, fall]);
  await refresh();
  day.value = '2026-11-27';
  day.onchange();
  // An adjacent level difference without a reported previous level is not a change.
  assert.match(note.textContent, /Saved bulletins 1–2.*Reported increases 0 · decreases 0 · cancellations 0/);
  assert.equal(next.hidden, true);
  last.onclick();
  assert.equal(select.value, 'update');
  get('s1').textContent = 'existing preview';
  day.value = '2026-11-28';
  day.onchange();
  assert.equal(select.value, 'update');
  assert.equal(get('s1').textContent, 'existing preview');
  assert.match(note.textContent, /3–4 · 2026-11-28 00:00:00 JST to 2026-11-28 00:00:00\.000001 JST/);
  assert.match(note.textContent, /increases 1 · decreases 1 · cancellations 0/);
  assert.equal(next.hidden, false);
  next.onclick();
  assert.equal(select.value, 'rise');
  assert.equal(get('s1').textContent, '');
  setRows([issued, updated, rise, fall, end]);
  await refresh();
  assert.match(note.textContent, /3–5.*cancellations 1/);
  for (const id of ['fall', 'b', 'rise']) {
    next.onclick();
    assert.equal(select.value, id);
  }
  last.onclick();
  assert.equal(select.value, 'b');
  get('s1').textContent = 'same bulletin';
  select.focused = false;
  last.onclick();
  assert.equal(select.focused, true);
  assert.equal(get('s1').textContent, 'same bulletin');
  setRows([issued, end]);
  await refresh();
  assert.match(note.textContent, /Saved bulletin 2 · .*cancellations 1/);
  assert.equal(last.hidden, true);
  get('follow-previous').onclick();
  last.onclick();
  assert.equal(select.value, 'a');
  next.onclick();
  assert.equal(select.value, 'b');
  day.value = '';
  day.onchange();
  assert.equal(note.textContent, '');
  assert.equal(note.hidden, true);
  assert.equal(next.hidden, true);
  // Initial configuration and timeline, followed by three explicit refreshes.
  assert.deepEqual(calls, Array(5).fill('GET'));
});

test('step by reported change kind on one JST day and drop stale shortcuts after refresh', async () => {
  const { get, calls, select, issued, updated, cancelled, setRows, refresh } = await mountConsole();
  const day = get('follow-day');
  const up = get('follow-day-escalation'), down = get('follow-day-downgrade');
  const stop = get('follow-day-cancellation');
  const before = { ...updated, id: 'prior', previousLevel: 3 };
  const rise = { ...updated, id: 'rise', issuedAt: '2026-11-27T15:00:00Z', previousLevel: 3 };
  const fall = { ...updated, id: 'fall', issuedAt: '2026-11-28T00:00:00.000001+09:00', previousLevel: 4, level: 3 };
  const late = { ...rise, id: 'late', issuedAt: '2026-11-28T00:15:00+09:00' };
  const end = { ...cancelled, issuedAt: '2026-11-28T01:00:00+09:00' };
  setRows([issued, before, rise, fall, end]);
  await refresh();
  day.value = '2026-11-28';
  day.onchange();
  for (const button of [up, down, stop]) assert.equal(button.hidden, false);
  stop.onclick();
  assert.equal(select.value, 'b');
  get('s1').textContent = 'same saved bulletin';
  stop.onclick();
  assert.equal(get('s1').textContent, 'same saved bulletin');
  down.onclick();
  assert.equal(select.value, 'fall');
  assert.equal(get('s1').textContent, '');
  setRows([issued, before, rise, fall, late, end]);
  await refresh();
  for (const id of ['late', 'rise', 'late']) {
    up.onclick();
    assert.equal(select.value, id);
  }
  setRows([issued, before, rise, late, end]);
  await refresh();
  assert.equal(down.hidden, true);
  down.onclick();
  assert.equal(select.value, 'late');
  day.value = '2026-11-27';
  day.onchange();
  assert.equal(get('follow-day-change').hidden, false);
  for (const button of [up, down, stop]) {
    assert.equal(button.hidden, true);
    button.onclick();
  }
  assert.equal(select.value, 'late');
  assert.deepEqual(calls, Array(5).fill('GET'));
});

test('JST day coverage separates omitted reports, distinct times and exact ties without replay', async () => {
  const { get, calls, select, issued, setRows, refresh, setQueue, setUnlisted } = await mountConsole();
  const day = get('follow-day'), note = get('follow-day-summary');
  const groups = [
    { issuedAt: '2026-11-27T19:00:00+09:00', count: 2 },
    { issuedAt: '2026-11-27T19:00:00.000001+09:00', count: 1 },
    { issuedAt: '2026-11-28T00:00:00+09:00', count: 3 },
  ];
  setUnlisted(6);
  setQueue({ pendingDownloads: 0, omissionTimes: groups });
  await refresh();
  assert.deepEqual(day.options.slice(1).map(option => option.text), [
    '2026-11-27 · 1 saved · 3 omitted this area', '2026-11-28 · 0 saved · 3 omitted this area',
  ]);
  get('follow-latest').onclick();
  get('s1').textContent = 'existing preview';
  day.value = '2026-11-27';
  day.onchange();
  assert.match(note.textContent, /3 reports omitted this area at 2 issue times.*saved bulletins: 1/);
  day.value = '2026-11-28';
  day.onchange();
  assert.match(note.textContent, /No saved bulletin.*3 reports omitted this area at 1 issue time.*saved bulletins: 0/);
  assert.equal(get('follow-first').disabled, true);
  for (const id of ['follow-first', 'follow-last', 'follow-day-change']) get(id).onclick();
  assert.equal(select.value, 'a');
  assert.equal(get('s1').textContent, 'existing preview');
  setRows([issued, { ...issued, id: 'late', issuedAt: '2026-11-27T15:00:00Z' }]);
  await refresh();
  assert.match(note.textContent, /Saved bulletin 2.*saved bulletins: 1/);
  assert.equal(get('follow-first').disabled, false);
  // A change to omission evidence alone must invalidate the previous summary.
  setUnlisted(7);
  await refresh();
  assert.match(note.textContent, /Omission counts unavailable/);
  assert.doesNotMatch(note.textContent, /3 reports/);
  setQueue({ pendingDownloads: 0, omissionTimes: [] });
  setUnlisted(0);
  await refresh();
  assert.match(note.textContent, /No omissions recorded/);
  assert.deepEqual(calls, Array(6).fill('GET'));
});

test('open all omissions for the selected JST date and return without changing the bulletin', async () => {
  const { get, calls, select, issued, setRows, setQueue, setUnlisted, refresh } = await mountConsole();
  const open = get('follow-day-omissions'), back = get('follow-omission-back');
  const day = get('follow-day'), panel = get('follow-omissions');
  const filter = get('follow-unmatched'), dates = get('follow-omission-date');
  const list = get('follow-omissions-list');
  list.focus = function () { this.focused = true; };
  day.focus = function () { this.focused = true; };
  const before = { issuedAt: '2026-11-27T23:59:59.999999+09:00', count: 1 };
  const midnight = { issuedAt: '2026-11-28T00:00:00+09:00', count: 2 };
  const later = { issuedAt: '2026-11-28T00:00:00.000001+09:00', count: 1 };
  setRows([issued, { ...issued, id: 'tie', issuedAt: '2026-11-27T15:00:00Z' }]);
  setUnlisted(4);
  setQueue({ pendingDownloads: 0, omissionTimes: [before, midnight, later] });
  await refresh();
  get('follow-latest').onclick();
  get('s1').textContent = 'prior preview';
  filter.checked = true;
  dates.value = '2026-11-27';
  dates.onchange();
  assert.equal(open.hidden, true);
  day.value = '2026-11-28';
  day.onchange();
  assert.equal(dates.value, '2026-11-27');
  assert.equal(open.hidden, false);
  list.scrollTop = 150;
  open.onclick();
  assert.equal(panel.open, true);
  assert.equal(dates.value, '2026-11-28');
  assert.equal(filter.checked, false);
  assert.equal(list.items.length, 2);
  assert.match(list.items[0].textContent, /Another saved report/);
  assert.equal(list.scrollTop, 0);
  assert.equal(list.focused, true);
  assert.equal(back.hidden, false);
  back.onclick();
  assert.equal(day.focused, true);
  assert.equal(select.value, 'tie');
  assert.equal(get('s1').textContent, 'prior preview');
  // A single omission date can still have no saved bulletin.
  setRows([issued]);
  setUnlisted(2);
  setQueue({ pendingDownloads: 0, omissionTimes: [midnight] });
  await refresh();
  assert.equal(day.value, '2026-11-28');
  assert.equal(open.hidden, false);
  open.onclick();
  assert.equal(dates.value, '');
  assert.equal(list.items.length, 1);
  day.value = '2026-11-27';
  day.onchange();
  assert.equal(open.hidden, true);
  setUnlisted(3);
  await refresh();
  panel.open = false;
  open.onclick();
  assert.equal(panel.open, false);
  assert.equal(open.hidden, true);
  assert.deepEqual(calls, Array(5).fill('GET'));
});

test('filter omission times by JST date even without a saved bulletin, then reconcile late entries', async () => {
  const { get, calls, select, issued, setRows, setQueue, setUnlisted, refresh } = await mountConsole();
  const date = get('follow-omission-date'), label = get('follow-omission-date-label');
  const filter = get('follow-unmatched'), list = get('follow-omissions-list');
  const counts = get('follow-omission-counts');
  const before = { issuedAt: '2026-11-27T23:59:59.999999+09:00', count: 2 };
  const midnight = { issuedAt: '2026-11-28T00:00:00+09:00', count: 3 };
  const after = { issuedAt: '2026-11-28T00:00:00.000001+09:00', count: 1 };
  setRows([]);
  setUnlisted(6);
  setQueue({ pendingDownloads: 0, omissionTimes: [before, midnight, after] });
  await refresh();
  assert.equal(label.hidden, false);
  assert.deepEqual(Array.from(date.options, o => o.value), ['', '2026-11-27', '2026-11-28']);
  date.value = '2026-11-28';
  date.onchange();
  assert.equal(counts.textContent, 'Showing 2 of 3 issue times · 4 of 6 reports');
  assert.match(list.items[0].textContent, /2026-11-28 00:00:00 JST/);
  filter.checked = true;
  filter.onchange();
  assert.equal(list.items.length, 2);
  setRows([issued, { ...issued, id: 'late', issuedAt: '2026-11-27T15:00:00Z' }]);
  await refresh();
  assert.equal(date.value, '2026-11-28');
  assert.equal(counts.textContent, 'Showing 1 of 3 issue times · 1 of 6 reports');
  assert.match(list.items[0].textContent, /000001/);
  get('follow-latest').onclick();
  get('s1').textContent = 'prior preview';
  get('follow-day').value = '2026-11-28';
  date.value = '2026-11-27';
  date.onchange();
  assert.equal(counts.textContent, 'Showing 1 of 3 issue times · 2 of 6 reports');
  assert.equal(select.value, 'late');
  assert.equal(get('s1').textContent, 'prior preview');
  assert.equal(get('follow-day').value, '2026-11-28');
  setUnlisted(3);
  setQueue({ pendingDownloads: 0, omissionTimes: [midnight] });
  await refresh();
  assert.equal(date.value, '');
  assert.equal(label.hidden, true);
  assert.equal(filter.checked, true);
  assert.equal(list.hidden, true);
  setUnlisted(6);
  setQueue({ pendingDownloads: 0, omissionTimes: [before, midnight, after] });
  await refresh();
  date.value = '2026-11-28';
  date.onchange();
  setUnlisted(7);
  await refresh();
  assert.equal(date.value, '');
  assert.equal(date.options.length, 0);
  assert.equal(date.onchange, null);
  assert.equal(label.hidden, true);
  assert.equal(filter.checked, false);
  assert.equal(counts.textContent, '');
  assert.deepEqual(calls, Array(7).fill('GET'));
});

function pairedArchive() {
  const timeline = Array.from({ length: 10 }, (_, i) => ({
    issuedAt: '2026-11-27T10:0' + i + ':00+09:00',
    rain: { unlistedReports: 0, bulletin: {
      position: i + 1, status: '継続', level: 3, previousLevel: 3, bulletinId: 'r' + i, reportedChange: null,
      link: 'no_linked_issuance', issuanceId: null,
    } },
  }));
  timeline[0].landslide = { bulletin: null, unlistedReports: 2 };
  timeline[9].landslide = { unlistedReports: 1, bulletin: {
    position: 1, status: '解除', previousLevel: 2, level: null, reportedChange: 'cancellation', bulletinId: 'l',
    link: 'no_linked_issuance', issuanceId: null,
  } };
  return { areaCode: '4720900', municipality: { code: '4720900', name: '名護市' },
    start: '2026-11-27', end: '2026-11-27', timeline,
    products: {
      rain: { pendingDownloads: 2, retryPending: 1, bulletinCount: 10, unlistedReports: 0 },
      landslide: { pendingDownloads: 0, retryPending: 0, bulletinCount: 1, unlistedReports: 3 },
    } };
}

test('local joint archive filters listed pairs, changes and omissions independently without replay', async () => {
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: pairedArchive() });
  const original = [...calls];
  const filter = get('joint-filter');
  const rows = () => get('joint-list').items;
  const choose = value => { filter.value = value; filter.onchange(); };
  assert.equal(get('joint-archive').hidden, false);
  assert.equal(rows().length, 8);
  assert.match(rows()[0].children[2].textContent, /omitting this area · 2/);
  assert.match(rows()[1].children[2].textContent, /No saved report/);
  assert.match(get('joint-queues').textContent, /Rain · 2 pending, retries 1/);
  get('joint-next').onclick();
  assert.equal(rows().length, 2);
  assert.equal(get('joint-next').disabled, true);
  choose('both');
  assert.equal(get('joint-prev').disabled, true);
  assert.equal(rows().length, 1);
  assert.match(rows()[0].children[1].textContent, /Rain · #10 · 継続/);
  assert.match(rows()[0].children[2].textContent, /Landslide · #1 · 解除.*cancellation.*omitting this area · 1/);
  choose('omissions');
  assert.equal(rows().length, 2);
  choose('changes');
  assert.equal(rows().length, 1);
  choose('all');
  get('joint-next').onclick();
  get('joint-prev').onclick();
  assert.equal(rows().length, 8);
  assert.deepEqual(calls, original);
});

test('joint archive rejects inconsistent evidence even beyond the visible page', async () => {
  for (const alter of [
    h => { h.timeline[9].rain.bulletin.position = 8; },
    h => { h.timeline[9].issuedAt = h.timeline[8].issuedAt; },
    h => { h.timeline[9].landslide.bulletin.reportedChange = null; },
    h => { h.timeline[9].rain.bulletin.level = 7; },
    h => { h.timeline[9].rain.bulletin.bulletinId = 'r1'; },
    h => { h.timeline[0].landslide.unlistedReports = 0; },
    h => { h.products.rain.retryPending = 4; },
    h => { h.products.landslide.unlistedReports = 0; },
    h => { h.municipality.code = '0000000'; },
    h => { h.start = '2026-11-28'; },
  ]) {
    const jointHistory = pairedArchive();
    alter(jointHistory);
    const { get } = await mountConsole({ scenarios: {}, jointHistory });
    assert.match(get('joint-summary').textContent, /Inconsistent archive/);
    assert.equal(get('joint-filter').disabled, true);
    assert.equal(get('joint-list').items, undefined);
  }
});

test('the CLI snapshot is absent by default and cannot be replaced through the browser', async () => {
  const { GET, configureJointHistory } = await import('../api/drill.js?joint-test');
  assert.equal((await GET().json()).jointHistory, undefined);
  const input = pairedArchive();
  configureJointHistory(input);
  input.timeline.length = 0;
  const data = await GET(new Request('http://localhost/api/drill?areaCode=0000000&start=1900-01-01')).json();
  assert.deepEqual(data.jointHistory, pairedArchive());
  assert.ok(!Object.keys(data.scenarios).some(id => id.includes('archive-timeline')));
});

const linkedArchive = () => {
  const history = pairedArchive();
  const rows = history.timeline.map(t => t.rain.bulletin);
  const issue = i => Object.assign(rows[i], { status: '発表', issuanceId: 'r' + i, link: 'issuance' });
  const link = (i, source) => Object.assign(rows[i], { issuanceId: 'r' + source, link: 'linked' });
  issue(0);
  link(1, 0);
  link(2, 0);
  Object.assign(rows[2], { status: '解除', level: null, reportedChange: 'cancellation' });
  issue(4);
  Object.assign(rows[5], { previousLevel: null, link: 'unknown_previous_level' });
  issue(6);
  Object.assign(rows[7], { status: '発表警報・注意報はなし', level: null, previousLevel: null, link: 'no_warning' });
  issue(8);
  link(9, 8);
  return history;
};

test('issuance references survive pagination and end at cancellation, unknown levels and no warning', async () => {
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: linkedArchive() });
  const before = [...calls];
  const filter = get('joint-filter');
  const choose = value => { filter.value = value; filter.onchange(); return get('joint-list').items; };
  const rain = item => item.children[1].textContent;
  assert.match(rain(choose('all')[0]), /Saved issuance/);
  get('joint-next').onclick();
  const linked = choose('linked');
  assert.equal(linked.length, 3);
  assert.equal(get('joint-prev').disabled, true);
  assert.match(rain(linked[1]), /cancellation.*Linked to #1 at 2026-11-27 10:00:00 JST/);
  assert.match(rain(linked[2]), /Linked to #9 at 2026-11-27 10:08:00 JST/);
  const unlinked = choose('unlinked');
  assert.equal(unlinked.length, 3);
  assert.match(rain(unlinked[0]), /#4.*No linked issuance/);
  assert.match(rain(unlinked[1]), /#6.*Cannot compare previous levels/);
  assert.match(unlinked[2].children[2].textContent, /cancellation.*No linked issuance/);
  assert.match(rain(unlinked[2]), /Linked to #9/);
  assert.deepEqual(calls, before);
});

test('omissions at either endpoint or between bulletins interrupt only that product', async () => {
  const { configureJointHistory } = await import('../api/drill.js?joint-invalid');
  for (const when of ['start', 'between', 'end']) {
    const h = linkedArchive();
    const row = h.timeline[9].rain.bulletin;
    Object.assign(row, { link: 'area_omitted', issuanceId: null });
    h.products.rain.unlistedReports = 1;
    if (when === 'between') {
      h.timeline.splice(9, 0, { issuedAt: '2026-11-27T10:08:30+09:00',
        rain: { bulletin: null, unlistedReports: 1 } });
    } else h.timeline[when === 'start' ? 8 : 9].rain.unlistedReports = 1;
    const { get } = await mountConsole({ scenarios: {}, jointHistory: h });
    get('joint-next').onclick();
    assert.match(get('joint-list').items.at(-1).children[1].textContent, /interrupted by an area omission/);
    Object.assign(row, { link: 'linked', issuanceId: 'r8' });
    assert.throws(() => configureJointHistory(h), /issuance link/);
  }
});

test('mismatched explicit levels break links and fabricated origins fail before filtering', async () => {
  const { configureJointHistory } = await import('../api/drill.js?joint-invalid');
  const h = linkedArchive();
  Object.assign(h.timeline[9].rain.bulletin, { previousLevel: 2, reportedChange: 'escalation',
    issuanceId: null, link: 'previous_level_mismatch' });
  const { get } = await mountConsole({ scenarios: {}, jointHistory: h });
  get('joint-next').onclick();
  assert.match(get('joint-list').items[1].children[1].textContent, /Previous level differs/);
  for (const [i, id] of [[0, 'l'], [3, 'r0'], [5, 'r4'], [9, 'l'], [9, 'r0'], [9, null]]) {
    const jointHistory = linkedArchive();
    Object.assign(jointHistory.timeline[i].rain.bulletin, { link: 'linked', issuanceId: id });
    assert.throws(() => configureJointHistory(jointHistory), /issuance link/);
    const view = await mountConsole({ scenarios: {}, jointHistory });
    assert.equal(view.get('joint-list').items, undefined);
    assert.equal(view.get('joint-filter').disabled, true);
  }
});

test('a stopped sequence includes its issuance and cancellation across filters and restores focus', async () => {
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: linkedArchive() });
  const before = [...calls];
  const filter = get('joint-filter');
  const back = get('joint-back');
  const rows = () => get('joint-list').items;
  filter.value = 'changes';
  filter.onchange();
  assert.equal(rows().length, 2);
  assert.equal(rows()[1].children[2].child.textContent, 'Trace landslide gap · #1');
  rows()[0].children[1].child.onclick();
  assert.equal(filter.disabled, true);
  assert.ok(back.focused);
  assert.match(get('joint-count').textContent, /Rain from issuance #1 · Issue times 1–3 of 3/);
  assert.match(rows()[0].children[1].textContent, /Saved issuance/);
  assert.match(rows()[2].children[1].textContent, /cancellation/);
  assert.ok(rows().every(item => item.children.length === 2 && !item.children[1].children.length));
  back.onclick();
  assert.equal(filter.value, 'changes');
  assert.equal(filter.disabled, false);
  assert.equal(rows().length, 2);
  assert.ok(rows()[0].children[1].child.focused);
  assert.equal(back.hidden, true);
  assert.deepEqual(calls, before);
});

test('trace jumps follow the chosen report across pages and restore the original filter page', async () => {
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: pairedArchive() });
  const original = [...calls];
  const jumps = () => get('joint-jumps').items;
  const list = () => get('joint-list').items;
  assert.equal(get('joint-jumps').hidden, true);
  get('joint-next').onclick();
  list()[0].children[1].child.onclick();
  assert.deepEqual(jumps().map(button => button.textContent),
    ['First in trace · Rain #1', 'Selected report · Rain #9', 'Last in trace · Rain #10']);
  jumps()[1].onclick();
  assert.equal(get('joint-list').start, 9);
  assert.equal(list()[0].focused, true);
  jumps()[2].onclick();
  assert.equal(list()[1].focused, true);
  jumps()[0].onclick();
  assert.equal(get('joint-list').start, 1);
  assert.equal(list()[0].focused, true);
  get('joint-back').onclick();
  assert.equal(get('joint-list').start, 9);
  assert.equal(list()[0].children[1].child.focused, true);
  assert.equal(get('joint-jumps').hidden, true);
  assert.equal(jumps().length, 0);
  list()[1].children[2].child.onclick();
  assert.equal(get('joint-jumps').hidden, true);
  assert.deepEqual(calls, original);
});

test('the sequence summary counts reported changes including the issuance and clears on return', async () => {
  const h = linkedArchive();
  const [first, second, last] = h.timeline.map(row => row.rain.bulletin);
  Object.assign(first, { previousLevel: 2, reportedChange: 'escalation' });
  Object.assign(second, { status: '警報から注意報', level: 2, reportedChange: 'downgrade' });
  last.previousLevel = 2;
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: h });
  const before = [...calls];
  const summary = () => get('joint-count').textContent;
  get('joint-list').items[2].children[1].child.onclick();
  assert.match(summary(), /First saved report 2026-11-27 10:00:00 · Last saved report 2026-11-27 10:02:00 JST/);
  assert.match(summary(), /Reported escalations 1 · Downgrades 1 · Cancellations 1/);
  assert.match(summary(), /Current warning status is unknown/);
  get('joint-back').onclick();
  assert.doesNotMatch(summary(), /saved report|Cancellations/);
  get('joint-list').items[4].children[1].child.onclick();
  assert.match(summary(), /Saved at 2026-11-27 10:04:00 JST/);
  assert.match(summary(), /Reported escalations 0 · Downgrades 0 · Cancellations 0/);
  assert.deepEqual(calls, before);
});

test('paging one product never collects matching IDs or simultaneous reports from the other', async () => {
  const h = pairedArchive();
  for (const [i, row] of h.timeline.entries()) {
    Object.assign(row.rain.bulletin, { status: i ? '継続' : '発表',
      link: i ? 'linked' : 'issuance', issuanceId: 'r0' });
  }
  const other = h.timeline[9].landslide.bulletin;
  Object.assign(other, { status: '発表', level: 2, reportedChange: null,
    link: 'issuance', bulletinId: 'r0', issuanceId: 'r0' });
  const { get } = await mountConsole({ scenarios: {}, jointHistory: h });
  const rows = () => get('joint-list').items;
  get('joint-next').onclick();
  rows()[1].children[1].child.onclick();
  assert.equal(rows().length, 8);
  const summary = () => get('joint-count').textContent.split('\n').slice(1);
  const firstPage = summary();
  assert.match(firstPage[0], /10:00:00 · Last saved report 2026-11-27 10:09:00 JST/);
  assert.match(firstPage[1], /Cancellations 0/);
  get('joint-next').onclick();
  assert.deepEqual(summary(), firstPage);
  assert.equal(rows().length, 2);
  assert.match(rows()[1].children[1].textContent, /Rain · #10/);
  get('joint-back').onclick();
  assert.ok(rows()[1].children[1].child.focused);
  rows()[1].children[2].child.onclick();
  assert.equal(rows().length, 1);
  assert.match(rows()[0].children[1].textContent, /Landslide · #1/);
  assert.equal(get('joint-next').disabled, true);
  get('joint-back').onclick();
  assert.ok(rows()[1].children[2].child.focused);
  assert.equal(get('joint-list').start, 9);
});

test('the first gap persists through an unresolved cancellation, which starts the next gap', async () => {
  const h = pairedArchive();
  const b = h.timeline.map(row => row.rain.bulletin);
  Object.assign(b[2], { status: '解除', level: null, reportedChange: 'cancellation' });
  Object.assign(b[5], { status: '発表警報・注意報はなし', previousLevel: null, level: null, link: 'no_warning' });
  Object.assign(b[7], { status: '発表', issuanceId: 'r7', link: 'issuance' });
  Object.assign(b[8], { previousLevel: 4, reportedChange: 'downgrade', link: 'previous_level_mismatch' });
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: h });
  const before = [...calls];
  const filter = get('joint-filter');
  const rows = () => get('joint-list').items;
  const rain = i => rows()[i].children[1].textContent;
  assert.match(rain(2), /cancellation.*No initial issuance.*see #1 at 2026-11-27 10:00:00 JST/);
  assert.match(rain(4), /After cancellation.*see #3 at 2026-11-27 10:02:00 JST/);
  assert.match(rain(6), /After an explicit no-warning report.*see #6/);
  assert.doesNotMatch(rain(7), /missing link|No linked issuance/);
  get('joint-next').onclick();
  assert.match(rain(1), /Previous level differs.*see #9/);
  assert.match(rows()[1].children[2].textContent, /No initial issuance.*see #1 at 2026-11-27 10:09:00 JST/);
  filter.value = 'boundaries';
  filter.onchange();
  assert.equal(get('joint-prev').disabled, true);
  assert.deepEqual(Array.from(rows(), item => item.children[0].textContent.slice(11, 16)),
    ['10:00', '10:02', '10:05', '10:08', '10:09']);
  assert.doesNotMatch(rain(4), /Explains a missing link/);
  assert.match(rows()[4].children[2].textContent, /Explains a missing link/);
  assert.deepEqual(calls, before);
});

test('product filtering requires the change on the selected report, even at a shared time', async () => {
  const h = linkedArchive();
  h.end = '2026-11-28';
  h.timeline[9].issuedAt = '2026-11-28T00:00:00+09:00';
  Object.assign(h.timeline[9].rain.bulletin, { level: 4, reportedChange: 'escalation' });
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: h });
  const before = [...calls];
  const rows = () => get('joint-list').items;
  const product = get('joint-product'), day = get('joint-day'), filter = get('joint-filter');
  const choose = (input, value) => { input.value = value; input.onchange(); };
  get('joint-next').onclick();
  choose(product, 'landslide');
  assert.equal(get('joint-list').start, 1);
  assert.equal(rows().length, 2);
  choose(filter, 'escalation');
  assert.equal(rows().length, 0);
  choose(filter, 'cancellation');
  assert.deepEqual(day.options.map(o => o.text), ['All dates (1)', '2026-11-27 (0)', '2026-11-28 (1)']);
  choose(day, h.end);
  assert.match(rows()[0].children[1].textContent, /^Context only · Rain .*escalation/);
  assert.equal(rows()[0].children[1].children.length, 0);
  rows()[0].children[2].child.onclick();
  assert.ok(product.disabled);
  assert.match(get('joint-count').textContent, /Landslide .*Unresolved reports 1/);
  get('joint-back').onclick();
  assert.ok(rows()[0].children[2].child.focused);
  assert.equal(product.disabled, false);
  assert.equal(product.value, 'landslide');
  choose(product, 'rain');
  assert.equal(day.value, h.end);
  assert.equal(rows().length, 0);
  choose(filter, 'escalation');
  assert.equal(rows().length, 1);
  rows()[0].children[1].child.onclick();
  assert.equal(rows().length, 2);
  assert.match(get('joint-count').textContent, /Reported escalations 1 · Downgrades 0 · Cancellations 0/);
  get('joint-back').onclick();
  assert.ok(rows()[0].children[1].child.focused);
  assert.equal(filter.value, 'escalation');
  assert.equal(product.value, 'rain');
  choose(filter, 'omissions');
  assert.equal(rows().length, 0);
  choose(product, '');
  assert.equal(rows().length, 1);
  assert.deepEqual(calls, before);
});

test('matching reports span pages and count each omission separately from listed evidence', async () => {
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: pairedArchive() });
  const before = [...calls];
  const totals = get('joint-totals');
  const initial = totals.textContent;
  assert.match(initial, /Rain · Listed area 10 · Omitted area 0/);
  assert.match(initial, /Landslide · Listed area 1 · Omitted area 3\n.*Cancellations 1/);
  get('joint-next').onclick();
  assert.equal(totals.textContent, initial);
  const filter = get('joint-filter');
  filter.value = 'omissions';
  filter.onchange();
  assert.match(totals.textContent, /Landslide · Listed area 0 · Omitted area 3/);
  assert.doesNotMatch(totals.textContent, /Cancellations/);
  filter.value = 'both';
  filter.onchange();
  assert.match(totals.textContent, /Rain · Listed area 1 · Omitted area 0/);
  assert.match(totals.textContent, /Landslide · Listed area 1 · Omitted area 0/);
  get('joint-product').value = 'landslide';
  get('joint-product').onchange();
  assert.doesNotMatch(totals.textContent, /Rain/);
  assert.match(totals.textContent, /Cancellations 1/);
  assert.deepEqual(calls, before);
});

test('daily totals distinguish simultaneous changes and clear in traces and empty results', async () => {
  const h = linkedArchive();
  h.end = '2026-11-28';
  h.timeline[9].issuedAt = '2026-11-28T00:00:00+09:00';
  Object.assign(h.timeline[9].rain.bulletin, { level: 4, reportedChange: 'escalation' });
  const { get } = await mountConsole({ scenarios: {}, jointHistory: h });
  const choose = (id, value) => { get(id).value = value; get(id).onchange(); };
  const totals = get('joint-totals');
  const empty = () => {
    assert.equal(totals.hidden, true);
    assert.equal(totals.textContent, '');
  };
  choose('joint-day', h.end);
  choose('joint-filter', 'changes');
  const both = totals.textContent;
  assert.match(both, /Rain · Listed area 1 · Omitted area 0\nReported escalations 1/);
  assert.match(both, /Landslide · Listed area 1 · Omitted area 0\n.*Cancellations 1/);
  for (const index of [1, 2]) {
    get('joint-list').items[0].children[index].child.onclick();
    empty();
    get('joint-back').onclick();
    assert.equal(totals.hidden, false);
    assert.equal(totals.textContent, both);
  }
  choose('joint-filter', 'cancellation');
  assert.match(totals.textContent, /Rain · Listed area 0 · Omitted area 0/);
  assert.doesNotMatch(totals.textContent, /escalations 1/);
  choose('joint-day', h.start);
  assert.doesNotMatch(totals.textContent, /Landslide · Listed area 1/);
  choose('joint-product', 'landslide');
  empty();
});

test('paired changes require two explicit categories and count only the selected product', async () => {
  for (const [change, pairs, different] of [[null, 0, 0], ['escalation', 1, 1], ['cancellation', 1, 0]]) {
    const h = linkedArchive();
    const rain = h.timeline[9].rain.bulletin;
    if (change === 'escalation') Object.assign(rain, { level: 4, reportedChange: change });
    if (change === 'cancellation') Object.assign(rain, { status: '解除', level: null, reportedChange: change });
    const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: h });
    const original = [...calls];
    const choose = (id, value) => { get(id).value = value; get(id).onchange(); };
    for (const key of ['', 'rain', 'landslide']) {
      choose('joint-product', key);
      for (const [filter, count] of [['both', 1], ['paired', pairs], ['different', different]]) {
        choose('joint-filter', filter);
        assert.equal(get('joint-pair-note').hidden, filter === 'both');
        const items = get('joint-list').items;
        assert.equal(items.length, count);
        // The landslide cancellation has no verified origin in this fixture.
        if (count) assert.equal(items[0].children.length, 3);
        const totals = get('joint-totals').textContent;
        if (!count) {
          assert.equal(totals, '');
          continue;
        }
        assert.equal(totals.includes('Rain · Listed area 1 · Omitted area 0'), key !== 'landslide');
        assert.equal(totals.includes('Landslide · Listed area 1 · Omitted area 0'), key !== 'rain');
        if (key) assert.match(items[0].children[key === 'rain' ? 2 : 1].textContent, /^Context only/);
      }
    }
    assert.deepEqual(calls, original);
  }
});

test('exportable pairs require two verified origins and restore the date after tracing', async () => {
  for (const linked of [false, true]) {
    const h = linkedArchive();
    h.end = '2026-11-28';
    h.timeline[9].issuedAt = '2026-11-28T00:00:00+09:00';
    if (linked) {
      h.timeline[9].landslide.bulletin = {
        position: 1, status: '発表', previousLevel: null, level: 2, reportedChange: null,
        bulletinId: 'start', link: 'issuance', issuanceId: 'start',
      };
      h.timeline[9].landslide.unlistedReports = 0;
      h.products.landslide.unlistedReports = 2;
    }
    const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: h });
    const before = [...calls];
    const choose = (id, value) => { get(id).value = value; get(id).onchange(); };
    const rows = () => get('joint-list').items;
    choose('joint-filter', 'both');
    assert.equal(rows().length, 1);
    choose('joint-filter', 'exportable');
    assert.equal(rows().length, linked ? 1 : 0);
    assert.match(get('joint-pair-note').textContent, /saved issuance/);
    if (linked) {
      choose('joint-day', '2026-11-27');
      assert.equal(rows().length, 0);
      choose('joint-day', '2026-11-28');
      assert.equal(rows()[0].children[3].textContent, 'Trace both reports');
      rows()[0].children[3].onclick();
      assert.equal(rows().length, 2);
      get('joint-back').onclick();
      assert.equal(get('joint-day').value, '2026-11-28');
      assert.equal(get('joint-filter').value, 'exportable');
    }
    choose('joint-product', 'rain');
    assert.equal(get('joint-filter').value, 'all');
    assert.equal(get('joint-exportable').disabled, true);
    choose('joint-product', '');
    assert.equal(get('joint-exportable').disabled, false);
    assert.deepEqual(calls, before);
  }
});

test('two saved sequences can end on a continuation without implying two changes', async () => {
  const h = linkedArchive();
  const rows = h.timeline;
  rows[8].landslide = { unlistedReports: 0, bulletin: {
    position: 1, status: '発表', previousLevel: null, level: 2, reportedChange: null,
    bulletinId: 'start', link: 'issuance', issuanceId: 'start',
  } };
  rows[9].landslide.unlistedReports = 0;
  Object.assign(rows[9].landslide.bulletin, { position: 2, link: 'linked', issuanceId: 'start' });
  Object.assign(h.products.landslide, { bulletinCount: 2, unlistedReports: 2 });
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: h });
  const original = [...calls];
  const list = () => get('joint-list').items;
  const choose = (id, value) => { get(id).value = value; get(id).onchange(); };
  choose('joint-filter', 'both');
  const trace = index => list()[index].children[3];
  assert.equal(trace(0).textContent, 'Trace both reports');
  trace(0).onclick();
  const summary = () => get('joint-count').textContent;
  assert.equal(list().length, 1);
  assert.equal(summary().split('No reported change · Saved reports 1').length - 1, 2);
  assert.doesNotMatch(summary(), /cancellation|null/);
  get('joint-back').onclick();
  assert.equal(trace(0).focused, true);
  trace(1).onclick();
  assert.match(summary(), /Rain · Issuance #9 to #10 · No reported change · Saved reports 2/);
  assert.match(summary(), /Landslide · Issuance #1 to #2 · cancellation · Saved reports 2/);
  assert.match(summary(), /Issue times with both reports 2 · With both changes 0/);
  const jump = get('joint-jumps').items.find(button => button.textContent === 'Jump to selected reports');
  assert.ok(jump);
  jump.onclick();
  assert.equal(list()[1].focused, true);
  get('joint-back').onclick();
  assert.equal(trace(1).focused, true);
  choose('joint-product', 'rain');
  assert.equal(trace(1), undefined);
  choose('joint-product', '');
  choose('joint-filter', 'paired');
  assert.equal(list().length, 0);
  assert.deepEqual(calls, original);
});

test('paired trace uses two verified issuances, excludes unrelated reports and returns to its page', async () => {
  const h = linkedArchive();
  const last = h.timeline[9];
  Object.assign(last.rain.bulletin, { level: 4, reportedChange: 'escalation' });
  h.timeline[7].landslide = { unlistedReports: 0, bulletin: {
    position: 1, status: '発表', previousLevel: null, level: 2, reportedChange: null,
    bulletinId: 'start', link: 'issuance', issuanceId: 'start',
  } };
  last.landslide.unlistedReports = 0;
  Object.assign(last.landslide.bulletin, { position: 2, link: 'linked', issuanceId: 'start' });
  Object.assign(h.products.landslide, { bulletinCount: 2, unlistedReports: 2 });
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: h });
  const original = [...calls];
  const list = () => get('joint-list').items;
  get('joint-next').onclick();
  const trace = () => list().at(-1).children[3];
  assert.equal(trace().textContent, 'Trace both changes');
  trace().onclick();
  const jumps = () => get('joint-jumps').items;
  assert.deepEqual(jumps().map(button => button.textContent),
    ['Jump to rain issuance #9', 'Jump to landslide issuance #1', 'Jump to both changes',
      'Show times with one selected report (2)', 'Show only changes and cancellations', 'Show only shared times']);
  for (const [index, row] of [[0, 1], [1, 0], [2, 2]]) {
    jumps()[index].onclick();
    assert.equal(list()[row].focused, true);
  }
  assert.match(get('joint-count').textContent, /Rain · Issuance #9 to #10 · escalation/);
  assert.match(get('joint-count').textContent, /Landslide · Issuance #1 to #2 · cancellation/);
  assert.match(get('joint-count').textContent, /escalation · Saved reports 2\nReported escalations 1 · Downgrades 0 · Cancellations 0/);
  assert.match(get('joint-count').textContent, /cancellation · Saved reports 2\nReported escalations 0 · Downgrades 0 · Cancellations 1/);
  assert.match(get('joint-count').textContent, /Issue times with both reports 1 · With both changes 1/);
  assert.equal(list().length, 3);
  assert.equal(list()[0].children.length, 2);
  assert.match(list()[0].children[1].textContent, /^Landslide · #1/);
  assert.match(list()[1].children[1].textContent, /^Rain · #9/);
  assert.equal(list()[2].children.length, 3);
  jumps().at(-1).onclick();
  assert.equal(list().length, 1);
  assert.equal(list()[0].focused, true);
  const single = 'Show times with one selected report (2)';
  assert.deepEqual(jumps().map(button => button.textContent), ['Jump to both changes', single, 'Show all trace times']);
  jumps()[1].onclick();
  assert.equal(list().length, 2);
  assert.equal(list()[0].focused, true);
  assert.match(get('joint-count').textContent, /Rain only 1 · Landslide only 1\nIssue times 1–2 of 2/);
  assert.deepEqual(jumps().slice(0, 2).map(button => button.textContent),
    ['First rain-only time · issuance #9', 'First landslide-only time · issuance #1']);
  assert.match(list()[0].children[1].textContent, /^Landslide · #1/);
  assert.match(list()[1].children[1].textContent, /^Rain · #9/);
  assert.ok(jumps().every(b => b.textContent !== single && b.textContent !== 'Jump to both changes'));
  const stamp = list()[1].children[0].textContent;
  list()[1].children.at(-1).onclick();
  assert.equal(list().length, 3);
  assert.equal(list()[1].focused, true);
  assert.equal(jumps().at(-1).textContent, 'Return to times with one selected report · ' + stamp);
  jumps().at(-1).onclick();
  assert.equal(list().length, 2);
  assert.equal(list()[1].focused, true);
  assert.equal(list()[1].children[0].textContent, stamp);
  assert.equal(get('joint-totals').hidden, true);
  get('joint-back').onclick();
  assert.equal(get('joint-list').start, 9);
  assert.equal(trace().focused, true);
  get('joint-product').value = 'rain';
  get('joint-product').onchange();
  get('joint-next').onclick();
  assert.equal(trace(), undefined);
  assert.deepEqual(calls, original);
});

function pairedDownloadArchive() {
  const h = linkedArchive();
  const first = h.timeline[8], last = h.timeline[9];
  first.landslide = { unlistedReports: 0, bulletin: {
    position: 1, status: '発表', previousLevel: null, level: 2, reportedChange: null,
    bulletinId: 'start', link: 'issuance', issuanceId: 'start',
  } };
  last.landslide.unlistedReports = 0;
  Object.assign(last.landslide.bulletin, { position: 2, link: 'linked', issuanceId: 'start' });
  Object.assign(h.products.landslide, { bulletinCount: 2, unlistedReports: 2 });
  return h;
}

test('paired file check uses exact local bytes and ignores stale reads and other cutoffs', async () => {
  let saved;
  const download = {
    urls: { createObjectURL(blob) { saved = blob; return 'blob:pair'; } },
    link: { click() {} }, schedule() {},
  };
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: pairedDownloadArchive() }, download);
  const original = [...calls];
  const panel = get('joint-check'), picker = get('joint-file'), result = get('joint-result');
  const check = file => { picker.files = file ? [file] : []; return picker.onchange(); };
  assert.equal(panel.hidden, true);
  get('joint-next').onclick();
  const choose = i => get('joint-list').items[i].children[3].onclick();
  choose(0);
  assert.equal(panel.hidden, false);
  get('joint-save').onclick();
  const first = saved;
  await check(first);
  assert.match(result.textContent, /^Exact match.*Issue times 1.*unknown/);
  await check();
  assert.equal(result.textContent, '');
  const bytes = new Uint8Array(await first.arrayBuffer());
  bytes[1] ^= 1;
  await check(new Blob([bytes]));
  assert.match(result.textContent, /^Does not match/);
  let read = false;
  await check({ size: first.size + 1, async arrayBuffer() { read = true; } });
  assert.equal(read, false);
  assert.match(result.textContent, /^Does not match/);
  await check({ size: first.size, async arrayBuffer() { throw Error('private'); } });
  assert.match(result.textContent, /^Could not read/);
  assert.doesNotMatch(result.textContent, /private/);
  let finish;
  const slow = { size: first.size, arrayBuffer: () => new Promise(resolve => { finish = resolve; }) };
  const old = check(slow);
  await check(new Blob([bytes]));
  finish(await first.arrayBuffer());
  await old;
  assert.match(result.textContent, /^Does not match/);
  const pending = check(slow);
  get('joint-back').onclick();
  assert.equal(panel.hidden, true);
  assert.equal(picker.onchange, null);
  assert.equal(result.textContent, '');
  choose(1);
  await check(first);
  finish(await first.arrayBuffer());
  await pending;
  assert.match(result.textContent, /^Does not match/);
  get('joint-save').onclick();
  await check(saved);
  assert.match(result.textContent, /^Exact match.*Issue times 2/);
  assert.deepEqual(calls, original);
});

test('paired drill download includes the full bounded trace, omits unrelated fields and expires on return', async () => {
  const h = pairedDownloadArchive();
  const first = h.timeline[8], last = h.timeline[9];
  let blob, clicks = 0, cleanup, revoked;
  const download = {
    urls: {
      createObjectURL(value) { blob = value; return 'blob:paired'; },
      revokeObjectURL(value) { revoked = value; },
    },
    link: { click() { clicks++; } },
    schedule(fn) { cleanup = fn; },
  };
  const expected = structuredClone([first, last]);
  h.archivePath = first.secret = first.rain.path = last.landslide.bulletin.extra = 'private';
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: h }, download);
  const original = [...calls];
  const save = get('joint-save');
  assert.equal(save.hidden, true);
  const list = () => get('joint-list').items;
  get('joint-next').onclick();
  list()[0].children[3].onclick();
  const stale = save.onclick;
  stale();
  assert.equal(blob.type, 'application/json');
  assert.equal(download.link.download, 'daiboju-drill-pair-4720900-r9-l1.json');
  assert.deepEqual(JSON.parse(await blob.text()), {
    kind: 'municipal-drill-paired-trace', version: 1, drill: true, currentWarningStatus: 'unknown',
    areaCode: h.areaCode, start: h.start, end: h.end, through: first.issuedAt, timeline: [expected[0]],
  });
  cleanup();
  assert.equal(revoked, 'blob:paired');
  get('joint-back').onclick();
  assert.equal(save.hidden, true);
  assert.equal(save.onclick, null);
  assert.equal(get('joint-save-status').textContent, '');
  list()[1].children[3].onclick();
  stale();
  assert.equal(clicks, 1);
  save.onclick();
  assert.equal(clicks, 2);
  assert.equal(download.link.download, 'daiboju-drill-pair-4720900-r10-l2.json');
  assert.deepEqual(JSON.parse(await blob.text()).timeline, expected);
  download.urls.createObjectURL = () => { throw Error('private'); };
  save.onclick();
  assert.equal(clicks, 2);
  assert.match(get('joint-save-status').textContent, /^Could not start/);
  assert.doesNotMatch(get('joint-save-status').textContent, /private/);
  assert.deepEqual(calls, original);
});

test('paired changes ignore another issuance and omit the filter with no matching changes', async () => {
  const h = pairedDownloadArchive();
  const first = h.timeline[8];
  // A simultaneous escalation from another sequence must not qualify this time.
  first.landslide.bulletin.reportedChange = 'escalation';
  first.landslide.bulletin.previousLevel = 2;
  first.landslide.bulletin.level = 3;
  const last = h.timeline[9];
  Object.assign(last.landslide.bulletin, { link: 'issuance', issuanceId: 'l', status: '発表',
    previousLevel: null, level: 2, reportedChange: null });
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: h });
  const original = [...calls];
  const list = () => get('joint-list').items;
  const names = () => get('joint-jumps').items.map(b => b.textContent);
  const changes = 'Show only changes and cancellations';
  get('joint-next').onclick();
  list()[1].children[3].onclick();
  assert.equal(list().length, 2);
  assert.ok(!names().includes(changes));
  get('joint-back').onclick();
  assert.deepEqual(calls, original);
});

test('paired changes count each time once, preserve context across pages and restore focus', async () => {
  const h = pairedArchive();
  for (const [i, row] of h.timeline.entries()) {
    const rain = row.rain.bulletin;
    Object.assign(rain, { status: i ? '継続' : '発表', link: i ? 'linked' : 'issuance', issuanceId: 'r0' });
    row.landslide = { unlistedReports: 0, bulletin: { ...rain, bulletinId: 'l' + i, issuanceId: 'l0' } };
    if (i) Object.assign(rain, i % 2
      ? { previousLevel: 3, level: 4, reportedChange: 'escalation' }
      : { previousLevel: 4, level: 3, reportedChange: 'downgrade' });
    if (i === 9) Object.assign(row.landslide.bulletin,
      { status: '解除', level: null, reportedChange: 'cancellation' });
  }
  Object.assign(h.products.landslide, { bulletinCount: 10, unlistedReports: 0 });
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: h });
  const original = [...calls];
  const list = () => get('joint-list').items;
  const jumps = () => get('joint-jumps').items;
  const count = () => get('joint-count').textContent;
  const changes = 'Show only changes and cancellations';
  get('joint-next').onclick();
  list().at(-1).children[3].onclick();
  const full = count();
  get('joint-next').onclick();
  assert.equal(jumps().at(-1).textContent, changes);
  jumps().at(-1).onclick();
  assert.equal(list()[0].focused, true);
  assert.match(list()[0].children[1].textContent, /^Rain · #2 /);
  assert.match(list()[0].children[2].textContent, /^Landslide · #2 /);
  assert.equal(count(), full.replace('Issue times 1–8 of 10',
    'Showing only changes and cancellations. Counts cover the full trace.\nIssue times 1–8 of 9'));
  assert.deepEqual(jumps().map(b => b.textContent), ['Jump to both changes', 'Show all trace times']);
  jumps()[0].onclick();
  assert.equal(list().length, 1);
  assert.equal(list()[0].focused, true);
  assert.match(list()[0].children[2].textContent, /cancellation/i);
  const context = list()[0].children.at(-1);
  assert.equal(context.textContent, 'Show in full trace');
  const stamp = list()[0].children[0].textContent;
  context.onclick();
  assert.equal(get('joint-list').start, 9);
  assert.equal(count(), full.replace('1–8 of 10', '9–10 of 10'));
  assert.equal(list()[1].focused, true);
  assert.equal(list()[1].children[0].textContent, stamp);
  assert.equal(list()[1].children.length, 3);
  get('joint-prev').onclick();
  assert.equal(jumps().at(-1).textContent, 'Return to changes and cancellations · ' + stamp);
  jumps().at(-1).onclick();
  assert.equal(get('joint-list').start, 9);
  assert.equal(list().length, 1);
  assert.equal(list()[0].children[0].textContent, stamp);
  assert.equal(list()[0].focused, true);
  assert.equal(jumps().at(-1).textContent, 'Show all trace times');
  jumps().at(-1).onclick();
  assert.equal(jumps().at(-1).textContent, changes);
  assert.equal(count(), full);
  assert.equal(list()[0].focused, true);
  get('joint-back').onclick();
  assert.equal(list().at(-1).children[3].focused, true);
  assert.deepEqual(calls, original);
});

test('single report jumps cross pages within the selected pair', async () => {
  const h = pairedArchive();
  for (const [i, row] of h.timeline.entries()) {
    Object.assign(row.rain.bulletin, {
      status: i ? '継続' : '発表', link: i ? 'linked' : 'issuance', issuanceId: 'r0',
    });
  }
  h.timeline.at(-1).landslide.unlistedReports = 0;
  h.products.landslide.unlistedReports = 2;
  const end = h.timeline.at(-1).landslide.bulletin;
  Object.assign(end, { position: 2, link: 'linked', issuanceId: 'start' });
  h.timeline.splice(9, 0, {
    issuedAt: '2026-11-27T10:08:30+09:00',
    landslide: { unlistedReports: 0, bulletin: {
      position: 1, status: '発表', previousLevel: null, level: 2, reportedChange: null,
      bulletinId: 'start', link: 'issuance', issuanceId: 'start',
    } },
  });
  h.products.landslide.bulletinCount = 2;
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: h });
  const original = [...calls];
  const rows = () => get('joint-list').items;
  const jump = name => get('joint-jumps').items.find(button => button.textContent === name).onclick();
  get('joint-next').onclick();
  rows().at(-1).children[3].onclick();
  jump('Show times with one selected report (10)');
  jump('First landslide-only time · issuance #1');
  assert.match(get('joint-count').textContent, /Rain only 9 · Landslide only 1\nIssue times 9–10 of 10/);
  assert.equal(rows()[1].focused, true);
  assert.match(rows()[1].children[1].textContent, /^Landslide · #1/);
  jump('First rain-only time · issuance #1');
  assert.equal(get('joint-list').start, 1);
  assert.equal(rows()[0].focused, true);
  assert.deepEqual(calls, original);
});

test('shared times span pages without counting omissions or dropping full trace totals', async () => {
  const h = pairedArchive();
  for (const [i, row] of h.timeline.entries()) {
    const b = row.rain.bulletin;
    Object.assign(b, { status: i ? '継続' : '発表', link: i ? 'linked' : 'issuance', issuanceId: 'r0' });
    if (i === 9) Object.assign(b, { status: '解除', level: null, reportedChange: 'cancellation' });
    if (i) row.landslide = { unlistedReports: 0, bulletin: {
      ...b, position: i, status: i === 1 ? '発表' : b.status, previousLevel: i === 1 ? null : 3,
      link: i === 1 ? 'issuance' : 'linked', bulletinId: 'l' + i, issuanceId: 'l1',
    } };
  }
  Object.assign(h.products.landslide, { bulletinCount: 9, unlistedReports: 2 });
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: h });
  const original = [...calls];
  const rows = () => get('joint-list').items;
  const jumps = () => get('joint-jumps').items;
  const summary = () => get('joint-count').textContent;
  get('joint-next').onclick();
  rows().at(-1).children[3].onclick();
  get('joint-next').onclick();
  const full = summary().split('Issue times 9–10')[0];
  assert.match(full, /Saved reports 10/);
  jumps().find(button => button.textContent === 'Show times with one selected report (1)').onclick();
  assert.match(summary(), /Rain only 1 · Landslide only 0\nIssue times 1–1 of 1/);
  assert.ok(jumps().every(button => !button.textContent.includes('First landslide-only')));
  jumps().at(-1).onclick();
  jumps().at(-1).onclick();
  assert.equal(summary(), full + 'Showing only shared times. Counts cover the full trace.\nIssue times 1–8 of 9');
  assert.equal(rows()[0].focused, true);
  assert.match(rows()[0].children[1].textContent, /^Rain · #2 /);
  const context = rows()[0].children.at(-1);
  assert.equal(context.textContent, 'Show in full trace');
  context.onclick();
  assert.equal(summary(), full + 'Issue times 1–8 of 10');
  assert.equal(rows()[1].focused, true);
  assert.match(rows()[1].children[1].textContent, /^Rain · #2 /);
  const stamp = rows()[1].children[0].textContent;
  get('joint-next').onclick();
  assert.equal(jumps().at(-1).textContent, 'Return to shared times · ' + stamp);
  jumps().at(-1).onclick();
  assert.equal(rows()[0].focused, true);
  assert.equal(rows()[0].children[0].textContent, stamp);
  assert.equal(get('joint-list').start, 1);
  assert.equal(jumps()[0].textContent, 'Jump to landslide issuance #1');
  assert.equal(jumps().at(-2).textContent, 'Show only changes and cancellations');
  jumps().at(-2).onclick();
  assert.equal(summary(), full + 'Showing only changes and cancellations. Counts cover the full trace.\nIssue times 1–1 of 1');
  assert.equal(rows()[0].focused, true);
  assert.equal(jumps().at(-2).textContent, 'Show only shared times');
  jumps().at(-2).onclick();
  assert.equal(summary(), full + 'Showing only shared times. Counts cover the full trace.\nIssue times 1–8 of 9');
  assert.equal(rows()[0].focused, true);
  assert.equal(rows()[0].children[0].textContent, stamp);
  jumps()[1].onclick();
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].focused, true);
  assert.equal(get('joint-next').disabled, true);
  jumps().at(-1).onclick();
  assert.equal(summary(), full + 'Issue times 1–8 of 10');
  assert.equal(rows()[0].focused, true);
  assert.equal(jumps()[0].textContent, 'Jump to rain issuance #1');
  assert.deepEqual(calls, original);
});

function staggeredPairs() {
  const h = pairedArchive();
  h.end = '2026-11-28';
  for (const [i, row] of h.timeline.entries()) {
    if (i === 9) row.issuedAt = '2026-11-28T00:00:00+09:00';
    const rain = row.rain.bulletin;
    Object.assign(rain, {
      status: i === 0 || i === 9 ? '発表' : '継続',
      link: i === 0 || i === 9 ? 'issuance' : 'linked', issuanceId: i === 9 ? 'r9' : 'r0',
    });
    if (i === 7) continue;
    row.landslide = { unlistedReports: 0, bulletin: {
      ...rain, position: i < 7 ? i + 1 : i, bulletinId: 's' + i,
      status: i === 0 || i === 8 ? '発表' : '継続',
      link: i === 0 || i === 8 ? 'issuance' : 'linked', issuanceId: i >= 8 ? 's8' : 's0',
    } };
  }
  Object.assign(h.products.landslide, { bulletinCount: 9, unlistedReports: 0 });
  return h;
}

test('checking a different saved cutoff offers only an exact filtered pair and waits for a click', async () => {
  let saved;
  const download = {
    urls: { createObjectURL(blob) { saved = blob; return 'blob:pair'; } },
    link: { click() {} }, schedule() {},
  };
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: staggeredPairs() }, download);
  const callsBefore = [...calls];
  const select = i => get('joint-list').items[i].children[3].onclick();
  const picker = get('joint-file'), open = get('joint-other'), status = get('joint-result');
  const check = file => { picker.files = [file]; return picker.onchange(); };
  get('joint-next').onclick();
  select(1);
  get('joint-save').onclick();
  get('joint-back').onclick();
  get('joint-prev').onclick();
  select(0);
  assert.equal(open.hidden, true);
  const initial = get('joint-count').textContent;
  await check(saved);
  assert.equal(open.hidden, false);
  assert.equal(open.textContent, 'Open matching pair · 2026-11-28 00:00:00 JST');
  assert.match(status.textContent, /^Does not match.*another pair/);
  assert.match(status.textContent, /Issue times in both 0 · Selected pair only 1 · Saved file only 2/);
  assert.equal(get('joint-count').textContent, initial);
  const details = get('joint-differences');
  assert.equal(details.hidden, false);
  assert.equal(get('joint-rain-diff').textContent, 'Rain · In both 0 · Selected pair only 1 · Saved file only 1');
  assert.equal(get('joint-landslide-diff').textContent, 'Landslide · In both 0 · Selected pair only 1 · Saved file only 2');
  details.open = true;
  const stale = open.onclick;
  await check(new Blob([(await saved.text()).replace('"drill": true', '"drill": null')]));
  assert.equal(open.hidden, true);
  assert.equal(open.onclick, null);
  assert.equal(details.hidden, true);
  assert.equal(details.open, false);
  assert.equal(get('joint-rain-diff').textContent, '');
  assert.equal(get('joint-landslide-diff').textContent, '');
  for (const key of ['rain', 'landslide']) {
    assert.equal(get('joint-' + key + '-first').textContent, '');
    assert.equal(get('joint-' + key + '-first').hidden, true);
  }
  assert.doesNotMatch(status.textContent, /Issue times in both/);
  stale();
  assert.equal(get('joint-count').textContent, initial);
  await check(saved);
  open.onclick();
  assert.match(get('joint-count').textContent, /^Through 2026-11-28 00:00:00 JST/);
  assert.match(status.textContent, /^Exact match.*Issue times 2.*unknown/);
  assert.equal(open.hidden, true);
  assert.equal(get('joint-count').focused, true);
  get('joint-back').onclick();
  assert.equal(get('joint-list').items[1].children[3].focused, true);
  get('joint-day').value = '2026-11-27';
  get('joint-day').onchange();
  select(0);
  await check(saved);
  assert.equal(open.hidden, true);
  assert.doesNotMatch(status.textContent, /another pair/);
  assert.deepEqual(calls, callsBefore);
});

test('verified pair comparison counts each issue time once and distinguishes the selected trace', async () => {
  let saved;
  const download = {
    urls: { createObjectURL(blob) { saved = blob; return 'blob:pair'; } },
    link: { click() {} }, schedule() {},
  };
  const { get } = await mountConsole({ scenarios: {}, jointHistory: staggeredPairs() }, download);
  const select = i => get('joint-list').items[i].children[3].onclick();
  const picker = get('joint-file'), result = get('joint-result');
  select(2);
  get('joint-save').onclick();
  get('joint-back').onclick();
  select(6);
  picker.files = [saved];
  await picker.onchange();
  assert.match(result.textContent, /Issue times in both 3 · Selected pair only 4 · Saved file only 0/);
  assert.match(result.textContent, /Current warning status unknown/);
  get('joint-other').onclick();
  assert.equal(result.textContent, 'Exact match · Issue times 3 · Current warning status unknown.');
});

test('first report found only in a later saved file uses product positions and clears on a new check', async () => {
  let saved;
  const download = {
    urls: { createObjectURL(blob) { saved = blob; return 'blob:pair'; } },
    link: { click() {} }, schedule() {},
  };
  const { get } = await mountConsole({ scenarios: {}, jointHistory: staggeredPairs() }, download);
  const select = i => get('joint-list').items[i].children[3].onclick();
  select(6);
  get('joint-save').onclick();
  get('joint-back').onclick();
  select(2);
  const picker = get('joint-file');
  picker.files = [saved];
  await picker.onchange();
  for (const key of ['rain', 'landslide']) {
    const first = get('joint-' + key + '-first');
    assert.equal(first.hidden, false);
    assert.equal(first.textContent, 'First ' + key + ' report only in saved file · #4 · 2026-11-27 10:03:00 JST');
  }
  get('joint-save').onclick();
  picker.files = [saved];
  await picker.onchange();
  assert.equal(get('joint-rain-first').textContent, '');
  assert.equal(get('joint-landslide-first').hidden, true);
});

test('verified difference jumps restore the full trace, focus the correct page and reject stale clicks', async () => {
  let file;
  const download = {
    urls: { createObjectURL(blob) { file = blob; return 'blob:pair'; } },
    link: { click() {} }, schedule() {},
  };
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: staggeredPairs() }, download);
  const before = [...calls];
  const rows = () => get('joint-list').items;
  const select = i => rows()[i].children[3].onclick();
  const picker = get('joint-file');
  const check = blob => { picker.files = [blob]; return picker.onchange(); };
  select(6);
  get('joint-save').onclick();
  get('joint-back').onclick();
  get('joint-next').onclick();
  select(0);
  get('joint-jumps').items.find(b => b.textContent === 'Show only shared times').onclick();
  await check(file);
  const rain = get('joint-rain-selected'), oldRain = get('joint-rain-file');
  const slide = get('joint-landslide-selected'), oldSlide = get('joint-landslide-file');
  assert.equal(rain.hidden, false);
  assert.equal(oldRain.hidden, true);
  assert.equal(oldRain.onclick, null);
  assert.equal(slide.textContent, 'Jump to selected landslide #8');
  assert.equal(oldSlide.textContent, 'Open file at landslide #1');
  const stale = oldSlide.onclick;
  slide.onclick();
  assert.equal(get('joint-list').start, 9);
  assert.equal(rows()[0].focused, true);
  assert.equal(rows()[0].children[0].textContent, '2026-11-27 10:08:00 JST');
  assert.equal(slide.hidden, true);
  assert.equal(get('joint-result').textContent, '');
  stale();
  assert.equal(get('joint-list').start, 9);
  await check(file);
  rain.onclick();
  assert.equal(get('joint-list').start, 1);
  assert.equal(rows()[7].focused, true);
  assert.equal(rows()[7].children[0].textContent, '2026-11-27 10:07:00 JST');
  await check(file);
  const outdated = oldSlide.onclick;
  await check(new Blob(['edited']));
  assert.equal(oldSlide.hidden, true);
  assert.equal(oldSlide.onclick, null);
  outdated();
  assert.equal(rows()[7].focused, true);
  await check(file);
  oldSlide.onclick();
  assert.equal(rows()[0].focused, true);
  assert.match(get('joint-count').textContent, /^Through 2026-11-27 10:06:00 JST/);
  assert.match(get('joint-result').textContent, /^Exact match/);
  get('joint-back').onclick();
  assert.equal(rows()[6].children[3].focused, true);
  assert.deepEqual(calls, before);
});

test('returning from either verified difference restores the comparison without re-reading a file', async () => {
  let file;
  const download = {
    urls: { createObjectURL(blob) { file = blob; return 'blob:pair'; } },
    link: { click() {} }, schedule() {},
  };
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: staggeredPairs() }, download);
  const before = [...calls];
  const select = i => get('joint-list').items[i].children[3].onclick();
  const picker = get('joint-file');
  select(6);
  get('joint-save').onclick();
  get('joint-back').onclick();
  get('joint-next').onclick();
  select(0);
  get('joint-jumps').items.find(b => b.textContent === 'Show only shared times').onclick();
  const count = get('joint-count').textContent;
  const restore = get('joint-return-comparison'), details = get('joint-differences');
  assert.equal(restore.hidden, true);
  picker.files = [file];
  await picker.onchange();
  const summary = get('joint-result').textContent;
  picker.files = [];
  details.open = true;
  for (const name of ['joint-landslide-file', 'joint-rain-selected']) {
    const jump = get(name);
    jump.onclick();
    assert.equal(details.hidden, true);
    assert.equal(restore.hidden, false);
    restore.onclick();
    assert.equal(details.open, true);
    assert.equal(details.hidden, false);
    assert.equal(jump.focused, true);
    assert.equal(get('joint-result').textContent, summary);
    assert.equal(get('joint-count').textContent, count);
    assert.equal(restore.hidden, true);
    assert.equal(restore.onclick, null);
  }
  get('joint-landslide-file').onclick();
  const stale = restore.onclick;
  picker.files = [new Blob(['edited'])];
  await picker.onchange();
  assert.equal(restore.hidden, true);
  assert.equal(restore.onclick, null);
  stale();
  assert.equal(details.hidden, true);
  assert.equal(get('joint-result').textContent, 'Does not match this paired trace.');
  assert.deepEqual(calls, before);
});

test('shared times do not imply shared reports when just one issuance restarts', async () => {
  let saved;
  const download = {
    urls: { createObjectURL(blob) { saved = blob; return 'blob:pair'; } },
    link: { click() {} }, schedule() {},
  };
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: staggeredPairs() }, download);
  const before = [...calls];
  const select = i => get('joint-list').items[i].children[3].onclick();
  select(6);
  get('joint-save').onclick();
  get('joint-back').onclick();
  get('joint-next').onclick();
  select(0);
  const picker = get('joint-file'), details = get('joint-differences');
  assert.equal(details.hidden, true);
  picker.files = [saved];
  await picker.onchange();
  assert.equal(details.hidden, false);
  assert.match(get('joint-result').textContent, /Issue times in both 7/);
  assert.equal(get('joint-rain-diff').textContent, 'Rain · In both 7 · Selected pair only 2 · Saved file only 0');
  assert.equal(get('joint-landslide-diff').textContent, 'Landslide · In both 0 · Selected pair only 1 · Saved file only 7');
  assert.equal(get('joint-rain-first').textContent, 'First rain report only in selected pair · #8 · 2026-11-27 10:07:00 JST');
  assert.equal(get('joint-landslide-first').textContent, 'First landslide report only in selected pair · #8 · 2026-11-27 10:08:00 JST\nFirst landslide report only in saved file · #1 · 2026-11-27 10:00:00 JST');
  details.open = true;
  get('joint-other').onclick();
  assert.equal(details.hidden, true);
  assert.equal(details.open, false);
  assert.equal(get('joint-rain-diff').textContent, '');
  assert.equal(get('joint-landslide-diff').textContent, '');
  assert.deepEqual(calls, before);
});

test('a pending alternative pair cannot outlive the selected trace', async () => {
  const { get } = await mountConsole({ scenarios: {}, jointHistory: staggeredPairs() });
  get('joint-list').items[0].children[3].onclick();
  const picker = get('joint-file');
  let finish, started;
  const ready = new Promise(resolve => { started = resolve; });
  picker.files = [{ size: 2, slice: () => ({text: () => new Promise(resolve => { finish = resolve; started(); })}) }];
  const pending = picker.onchange();
  await ready;
  get('joint-pairs').items[0].onclick();
  finish('{"through": "2026-11-28T00:00:00+09:00"}');
  await pending;
  assert.equal(get('joint-other').hidden, true);
  assert.equal(get('joint-result').textContent, '');
});

test('reopens only byte-identical paired files among the filtered times, with focus on the matching page', async () => {
  let saved;
  const download = {
    urls: { createObjectURL(blob) { saved = blob; return 'blob:trace'; } },
    link: { click() {} }, schedule() {},
  };
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: staggeredPairs() }, download);
  const before = [...calls];
  const open = get('joint-open'), input = get('joint-open-file'), note = get('joint-open-result');
  const rows = () => get('joint-list').items;
  const choose = (id, value) => { get(id).value = value; get(id).onchange(); };
  const load = file => { input.files = [file]; return input.onchange(); };
  assert.equal(open.hidden, false);
  get('joint-next').onclick();
  rows()[1].children[3].onclick();
  assert.equal(open.hidden, true);
  get('joint-save').onclick();
  get('joint-back').onclick();
  get('joint-prev').onclick();
  const raw = await saved.text();
  await load(new Blob([raw.replace('"drill": true', '"drill": null')]));
  assert.match(note.textContent, /No exact match/);
  assert.equal(get('joint-back').hidden, true);
  await load(new Blob(['{"through":"private"}']));
  assert.doesNotMatch(note.textContent, /private/);
  await load({ slice() { throw Error('private'); } });
  assert.equal(note.textContent, 'Could not read this file.');
  let fullRead = false;
  await load({ size: saved.size + 1, slice() { return saved; },
    arrayBuffer() { fullRead = true; throw Error('private'); } });
  assert.equal(fullRead, false);
  assert.match(note.textContent, /No exact match/);
  choose('joint-day', '2026-11-27');
  await load(saved);
  assert.match(note.textContent, /No exact match/);
  choose('joint-day', '');
  assert.equal(note.textContent, '');
  await load(saved);
  assert.equal(open.hidden, true);
  assert.equal(input.value, '');
  assert.equal(get('joint-count').focused, true);
  assert.match(get('joint-count').textContent, /^Through 2026-11-28 00:00:00 JST/);
  assert.match(get('joint-result').textContent, /^Exact match.*Issue times 2.*unknown/);
  get('joint-back').onclick();
  assert.equal(rows()[1].children[3].focused, true);
  choose('joint-product', 'rain');
  assert.equal(open.hidden, true);
  assert.equal(input.onchange, null);
  assert.deepEqual(calls, before);
});

test('a delayed paired file cannot replace a newer choice or survive a view change', async () => {
  let saved;
  const download = {
    urls: { createObjectURL(blob) { saved = blob; return 'blob:trace'; } },
    link: { click() {} }, schedule() {},
  };
  const { get } = await mountConsole({ scenarios: {}, jointHistory: staggeredPairs() }, download);
  const picker = get('joint-open-file'), result = get('joint-open-result');
  const load = file => { picker.files = [file]; return picker.onchange(); };
  get('joint-list').items[0].children[3].onclick();
  get('joint-save').onclick();
  get('joint-back').onclick();
  let finish;
  const slow = { slice: () => ({ text: () => new Promise(resolve => { finish = resolve; }) }) };
  const first = load(slow);
  await load(new Blob(['bad']));
  finish(await saved.text());
  await first;
  assert.match(result.textContent, /No exact match/);
  let started;
  const reading = new Promise(resolve => { started = resolve; });
  const next = load({ size: saved.size, slice: () => saved,
    arrayBuffer: () => new Promise(resolve => { finish = resolve; started(); }) });
  await reading;
  get('joint-next').onclick();
  finish(await saved.arrayBuffer());
  await next;
  assert.equal(result.textContent, '');
  assert.equal(get('joint-back').hidden, true);
  assert.equal(get('joint-list').items.length, 2);
});

test('step across matching paired traces, skip a single report and restore the selected page', async () => {
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: staggeredPairs() });
  const before = [...calls];
  const rows = () => get('joint-list').items;
  const controls = () => get('joint-pairs').items;
  assert.equal(get('joint-pairs').hidden, true);
  rows()[6].children[3].onclick();
  assert.deepEqual(controls().map(b => b.textContent), [
    'Earlier pair · 2026-11-27 10:05:00 JST', 'Later pair · 2026-11-27 10:08:00 JST',
  ]);
  const later = controls()[1];
  get('joint-result').textContent = 'Previous file result';
  later.onclick();
  assert.equal(get('joint-result').textContent, '');
  assert.equal(get('joint-count').focused, true);
  assert.match(get('joint-count').textContent, /^Through 2026-11-27 10:08:00 JST/);
  assert.equal(controls()[1].textContent, 'Later pair · 2026-11-28 00:00:00 JST');
  controls()[1].onclick();
  assert.equal(rows().length, 2);
  assert.equal(controls().length, 1);
  controls()[0].onclick();
  get('joint-back').onclick();
  assert.equal(rows()[0].children[3].focused, true);
  assert.equal(get('joint-pairs').hidden, true);
  assert.equal(controls().length, 0);
  later.onclick();
  assert.equal(get('joint-back').hidden, true);
  get('joint-filter').value = 'exportable';
  get('joint-filter').onchange();
  get('joint-day').value = '2026-11-27';
  get('joint-day').onchange();
  rows()[7].children[3].onclick();
  assert.deepEqual(controls().map(b => b.textContent), ['Earlier pair · 2026-11-27 10:06:00 JST']);
  controls()[0].onclick();
  get('joint-back').onclick();
  assert.equal(rows()[6].children[3].focused, true);
  assert.equal(get('joint-day').value, '2026-11-27');
  assert.equal(get('joint-filter').value, 'exportable');
  assert.deepEqual(calls, before);
});

test('paired export previews count the full trace at each cutoff across pages and changes of issuance', async () => {
  const h = staggeredPairs();
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: h });
  const before = [...calls];
  const rows = () => get('joint-list').items;
  get('joint-filter').value = 'exportable';
  get('joint-filter').onchange();
  const size = i => {
    const [, , , button, note] = rows()[i].children;
    assert.ok(note?.id);
    assert.equal(button['aria-describedby'], note.id);
    return note.textContent;
  };
  assert.equal(size(0), 'Full export · 1 issue time');
  assert.equal(size(7), 'Full export · 9 issue times');
  get('joint-next').onclick();
  assert.equal(size(0), 'Full export · 2 issue times');
  get('joint-day').value = '2026-11-28';
  get('joint-day').onchange();
  assert.equal(size(0), 'Full export · 2 issue times');
  rows()[0].children[3].onclick();
  assert.equal(rows().length, 2);
  get('joint-back').onclick();
  assert.equal(size(0), 'Full export · 2 issue times');
  assert.deepEqual(calls, before);
});

test('paired report counts stop at the chosen time and distinguish shared updates from shared changes', async () => {
  const h = pairedArchive();
  const rows = h.timeline;
  for (const [i, row] of rows.entries()) {
    const b = row.rain.bulletin;
    Object.assign(b, { status: i ? '継続' : '発表', link: i ? 'linked' : 'issuance', issuanceId: 'r0' });
    if (i === 8) Object.assign(b, { previousLevel: 3, level: 4, reportedChange: 'escalation' });
    if (i === 9) Object.assign(b, { previousLevel: 4, status: '解除', level: null, reportedChange: 'cancellation' });
    row.landslide = { unlistedReports: 0, bulletin: {
      ...b, bulletinId: 'land' + i, issuanceId: 'land0',
    } };
  }
  Object.assign(h.products.landslide, { bulletinCount: 10, unlistedReports: 0 });
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: h });
  const original = [...calls];
  const summary = () => get('joint-count').textContent;
  get('joint-filter').value = 'paired';
  get('joint-filter').onchange();
  const trace = index => get('joint-list').items[index].children[3].onclick();
  trace(0);
  const counts = 'Saved reports 9\nReported escalations 1 · Downgrades 0 · Cancellations 0';
  assert.equal(summary().split(counts).length - 1, 2);
  assert.match(summary(), /Issue times with both reports 9 · With both changes 1/);
  assert.equal(get('joint-jumps').items.length, 4);
  get('joint-next').onclick();
  assert.equal(summary().split(counts).length - 1, 2);
  assert.match(summary(), /Issue times 9–9 of 9/);
  get('joint-back').onclick();
  assert.doesNotMatch(summary(), /With both changes/);
  trace(1);
  assert.match(summary(), /Issue times with both reports 10 · With both changes 2/);
  assert.equal(summary().split('Saved reports 10\nReported escalations 1 · Downgrades 0 · Cancellations 1').length - 1, 2);
  assert.deepEqual(calls, original);
});

test('reported changes exclude adjacent guesses and count a shared cancellation only once', async () => {
  const h = linkedArchive();
  Object.assign(h.timeline[1].rain.bulletin, { status: '警報から注意報', level: 2, reportedChange: 'downgrade' });
  h.timeline[2].rain.bulletin.previousLevel = 2;
  Object.assign(h.timeline[9].rain.bulletin, { status: '解除', level: null, reportedChange: 'cancellation' });
  const { get } = await mountConsole({ scenarios: {}, jointHistory: h });
  const filter = get('joint-filter'), product = get('joint-product');
  const rows = () => get('joint-list').items;
  for (const [key, counts] of [['', [1, 2, 3]], ['rain', [1, 2, 3]], ['landslide', [0, 1, 1]]]) {
    product.value = key;
    for (const [i, change] of ['downgrade', 'cancellation', 'changes'].entries()) {
      filter.value = change;
      filter.onchange();
      assert.equal(rows().length, counts[i]);
    }
    filter.value = 'both';
    filter.onchange();
    assert.equal(rows().length, 1);
  }
});

test('issue dates count matching times once and keep cross-midnight gaps intact', async () => {
  const h = pairedArchive();
  h.end = '2026-11-28';
  h.timeline[9].issuedAt = '2026-11-28T00:00:00+09:00';
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: h });
  const before = [...calls];
  const day = get('joint-day');
  const filter = get('joint-filter');
  const rows = () => get('joint-list').items;
  const labels = () => Array.from(day.options, o => o.text);
  assert.deepEqual(labels(), ['All dates (10)', '2026-11-27 (9)', '2026-11-28 (1)']);
  get('joint-next').onclick();
  day.value = h.end;
  day.onchange();
  assert.equal(get('joint-list').start, 1);
  assert.equal(rows().length, 1);
  assert.match(rows()[0].children[0].textContent, /2026-11-28 00:00:00 JST/);
  filter.value = 'omissions';
  filter.onchange();
  assert.deepEqual(labels(), ['All dates (2)', '2026-11-27 (1)', '2026-11-28 (1)']);
  assert.equal(day.value, h.end);
  rows()[0].children[1].child.onclick();
  assert.ok(day.disabled && filter.disabled);
  assert.equal(rows().length, 8);
  assert.match(get('joint-count').textContent, /Unresolved reports 10/);
  get('joint-back').onclick();
  assert.equal(day.disabled, false);
  assert.equal(day.value, h.end);
  assert.equal(filter.value, 'omissions');
  assert.ok(rows()[0].children[1].child.focused);
  filter.value = 'linked';
  filter.onchange();
  assert.equal(day.value, h.end);
  assert.deepEqual(labels(), ['All dates (0)', '2026-11-27 (0)', '2026-11-28 (0)']);
  assert.equal(rows().length, 0);
  assert.match(get('joint-count').textContent, /2026-11-28/);
  assert.deepEqual(calls, before);
});

test('day selection pauses for a linked sequence and resumes on the saved day', async () => {
  const h = linkedArchive();
  h.end = '2026-11-28';
  h.timeline[9].issuedAt = '2026-11-28T00:00:00+09:00';
  const { get } = await mountConsole({ scenarios: {}, jointHistory: h });
  const day = get('joint-day');
  day.value = h.end;
  day.onchange();
  get('joint-list').items[0].children[1].child.onclick();
  assert.ok(day.disabled);
  assert.match(get('joint-count').textContent, /2026-11-27 10:08:00 · Last saved report 2026-11-28 00:00:00 JST/);
  get('joint-back').onclick();
  assert.equal(get('joint-list').items.length, 1);
  assert.equal(day.value, h.end);
  day.value = '';
  day.onchange();
  assert.equal(get('joint-list').items.length, 8);
});

test('a cancellation belongs to its own gap and only explains the next gap', async () => {
  const h = pairedArchive();
  Object.assign(h.timeline[2].rain.bulletin, { status: '解除', level: null, reportedChange: 'cancellation' });
  Object.assign(h.timeline[5].rain.bulletin, { status: '発表警報・注意報はなし', previousLevel: null, level: null, link: 'no_warning' });
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: h });
  const before = [...calls];
  const filter = get('joint-filter');
  const back = get('joint-back');
  const rows = () => get('joint-list').items;
  const summary = () => get('joint-count').textContent;
  filter.value = 'unlinked';
  filter.onchange();
  rows()[2].children[1].child.onclick();
  assert.match(summary(), /No initial issuance in this window · Unresolved reports 3/);
  assert.equal(rows().length, 3);
  assert.doesNotMatch(rows()[2].children[1].textContent, /Context only/);
  back.onclick();
  rows()[3].children[1].child.onclick();
  assert.match(summary(), /After cancellation · Unresolved reports 2/);
  assert.doesNotMatch(summary(), /Reported escalations|from issuance/);
  assert.equal(rows().length, 3);
  assert.match(rows()[0].children[1].textContent, /^Context only · Rain · #3/);
  assert.match(rows()[2].children[1].textContent, /^Rain · #5/);
  assert.ok(filter.disabled && back.focused);
  back.onclick();
  assert.ok(rows()[3].children[1].child.focused);
  assert.equal(filter.value, 'unlinked');
  rows()[5].children[1].child.onclick();
  assert.match(summary(), /After an explicit no-warning report · Unresolved reports 4/);
  assert.match(rows()[0].children[1].textContent, /^Context only · Rain · #6/);
  assert.equal(rows().length, 5);
  assert.deepEqual(calls, before);
});

test('a missing issuance can span pages and excludes a simultaneous gap in the other product', async () => {
  const { get } = await mountConsole({ scenarios: {}, jointHistory: pairedArchive() });
  const rows = () => get('joint-list').items;
  get('joint-next').onclick();
  rows()[1].children[1].child.onclick();
  assert.equal(rows().length, 8);
  assert.match(get('joint-count').textContent, /Unresolved reports 10/);
  get('joint-next').onclick();
  assert.equal(rows().length, 2);
  assert.ok(rows().every(row => row.children.length === 2 && !row.children[1].children.length));
  get('joint-back').onclick();
  assert.equal(get('joint-list').start, 9);
  assert.ok(rows()[1].children[1].child.focused);
  rows()[1].children[2].child.onclick();
  assert.equal(rows().length, 1);
  assert.match(get('joint-count').textContent, /Landslide .*Unresolved reports 1\n/);
});

test('a linked cancellation can open the later gap or its own issuance and restore the chosen action', async () => {
  const { get, calls } = await mountConsole({ scenarios: {}, jointHistory: linkedArchive() });
  const before = [...calls];
  const filter = get('joint-filter');
  filter.value = 'boundaries';
  filter.onchange();
  const rows = () => get('joint-list').items;
  const actions = () => rows()[0].children[1].children;
  assert.deepEqual(actions().map(b => b.textContent), ['Trace rain gap after #3', 'Show rain sequence · #1']);
  actions()[0].onclick();
  assert.match(get('joint-count').textContent, /After cancellation · Unresolved reports 1/);
  assert.equal(rows().length, 2);
  assert.match(rows()[0].children[1].textContent, /^Context only · Rain · #3/);
  assert.match(rows()[1].children[1].textContent, /^Rain · #4/);
  assert.equal(get('joint-totals').hidden, true);
  get('joint-back').onclick();
  assert.ok(actions()[0].focused);
  assert.ok(!actions()[1].focused);
  actions()[1].onclick();
  assert.match(get('joint-count').textContent, /Rain from issuance #1/);
  get('joint-back').onclick();
  assert.ok(actions()[1].focused);
  assert.ok(!actions()[0].focused);
  assert.equal(filter.value, 'boundaries');
  assert.deepEqual(calls, before);
});

test('an unresolved cancellation distinguishes its own gap from later reports across midnight', async () => {
  const h = pairedArchive();
  h.end = '2026-11-28';
  h.timeline[9].issuedAt = h.end + 'T00:00:00+09:00';
  Object.assign(h.timeline[8].rain.bulletin, { status: '解除', level: null, reportedChange: 'cancellation' });
  const { get } = await mountConsole({ scenarios: {}, jointHistory: h });
  const rows = () => get('joint-list').items;
  const day = get('joint-day');
  day.value = h.start;
  day.onchange();
  get('joint-next').onclick();
  const actions = () => rows()[0].children[1].children;
  assert.deepEqual(actions().map(b => b.textContent), ['Trace rain gap after #9', 'Trace rain gap · #1']);
  actions()[0].onclick();
  assert.equal(rows().length, 2);
  assert.equal(rows()[1].children.length, 2);
  assert.match(rows()[1].children[1].textContent, /^Rain · #10/);
  assert.match(get('joint-count').textContent, /After cancellation · Unresolved reports 1/);
  get('joint-back').onclick();
  assert.equal(day.value, h.start);
  assert.equal(get('joint-list').start, 9);
  assert.ok(actions()[0].focused);
  actions()[1].onclick();
  assert.match(get('joint-count').textContent, /No initial issuance.*Unresolved reports 9/);
});

test('only a no-warning boundary with later evidence offers a forward trace', async () => {
  const h = pairedArchive();
  for (const i of [2, 9]) Object.assign(h.timeline[i].rain.bulletin, {
    status: '発表警報・注意報はなし', previousLevel: null, level: null, link: 'no_warning',
  });
  const { get } = await mountConsole({ scenarios: {}, jointHistory: h });
  const rows = () => get('joint-list').items;
  assert.equal(rows()[0].children[1].children.length, 1);
  const action = rows()[2].children[1].child;
  assert.equal(action.textContent, 'Trace rain gap after #3');
  action.onclick();
  assert.match(get('joint-count').textContent, /After an explicit no-warning report · Unresolved reports 6/);
  assert.match(rows()[0].children[1].textContent, /^Context only/);
  get('joint-back').onclick();
  get('joint-next').onclick();
  assert.equal(rows()[1].children[1].children.length, 0);
  assert.equal(rows()[1].children[2].children.length, 1);
});

test('linked cancellations explain later gaps without becoming unresolved themselves', async () => {
  const { get } = await mountConsole({ scenarios: {}, jointHistory: linkedArchive() });
  const filter = get('joint-filter');
  filter.value = 'boundaries';
  filter.onchange();
  const items = get('joint-list').items;
  assert.equal(items.length, 3);
  assert.match(items[0].children[1].textContent, /#3.*Linked to #1.*Explains a missing link/);
  assert.match(items[1].children[1].textContent, /Cannot compare previous levels.*see #6/);
  filter.value = 'unlinked';
  filter.onchange();
  assert.match(get('joint-list').items[0].children[1].textContent, /#4.*After cancellation.*see #3/);
});

test('date-specific drill stages stay within JST and follow the validated archive without replaying', async () => {
  const { get, calls, select, issued, updated, cancelled, setRows, setQueue, refresh, setFollowId } = await mountConsole();
  const day = get('follow-day'), note = get('follow-day-stages');
  const both = get('follow-day-both'), none = get('follow-day-none');
  const start = { ...issued, id: 'midnight', issuedAt: '2026-11-27T15:00:00Z' };
  const last = { ...issued, id: 'later', issuedAt: '2026-11-28T04:00:00+09:00' };
  const end = { ...cancelled, issuedAt: '2026-11-28T06:00:00+09:00' };
  const rows = [issued, updated, start, last, end];
  const entries = rows.map(row => ({ id: row.id, stages: row.status === '発表' ? [1, 2] : [] }));
  setRows(rows);
  setQueue({ replayPlan: entries });
  await refresh();
  assert.equal(note.hidden, true);
  get('follow-with-stages').onclick();
  get('s1').textContent = 'preview';
  day.value = '2026-11-28';
  day.onchange();
  assert.equal(note.textContent, 'Drill on 2026-11-28 JST · 2 with both stages · 1 without stages');
  assert.equal(note.hidden, false);
  assert.equal(select.value, issued.id);
  assert.equal(get('s1').textContent, 'preview');
  for (const row of [start, last, start, end]) {
    (row === end ? none : both).onclick();
    assert.equal(select.value, row.id);
    assert.equal(select.focused, true);
    assert.equal(get('s1').textContent, '');
  }
  assert.equal(none.hidden, true);
  const late = { ...updated, id: 'late', issuedAt: '2026-11-28T01:01:00+09:00' };
  setRows([...rows.slice(0, 3), late, last, end]);
  setQueue({ replayPlan: [...entries.slice(0, 3), { id: late.id, stages: [] }, ...entries.slice(3)] });
  await refresh();
  assert.equal(note.textContent, 'Drill on 2026-11-28 JST · 2 with both stages · 2 without stages');
  none.onclick();
  assert.equal(select.value, late.id);
  day.value = '2026-11-27';
  day.onchange();
  assert.equal(note.textContent, 'Drill on 2026-11-27 JST · 1 with both stages · 1 without stages');
  both.onclick();
  assert.equal(select.value, issued.id);
  assert.equal(both.hidden, true);
  for (const replayPlan of [entries, undefined]) {
    setQueue({ replayPlan });
    await refresh();
    assert.equal(note.hidden, true);
    assert.equal(note.textContent, '');
    assert.equal(none.hidden, true);
    none.onclick();
    assert.equal(select.value, issued.id);
  }
  setFollowId('expired');
  await refresh();
  assert.equal(note.hidden, true);
  assert.ok(calls.every(method => method === 'GET'));
});
