import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';

// Exercise the actual console script with a local archive and no network or timers.
async function mountConsole() {
  const html = readFileSync(new URL('../public/demo.html', import.meta.url), 'utf8');
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
  const controls = new Map([...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) =>
    [id, { replaceChildren() { this.textContent = ''; } }]));
  const get = id => controls.get(id);
  const select = {
    options: [], selectedIndex: -1,
    replaceChildren(...items) { this.options = items; this.selectedIndex = items.length ? 0 : -1; },
    add(item) { this.options.push(item); },
    get value() { return this.options[this.selectedIndex]?.value ?? ''; },
    set value(id) { this.selectedIndex = this.options.findIndex(row => row.value === id); },
    focus() { this.focused = true; },
  };
  controls.set('follow-bulletin', select);
  const issued = { id: 'a', issuedAt: '2026-11-27T10:00:00Z', status: '発表', level: 3 };
  const updated = { id: 'update', issuedAt: '2026-11-27T10:30:00Z', status: '継続', level: 4 };
  const cancelled = { id: 'b', issuedAt: '2026-11-27T11:00:00Z', status: '解除', level: null };
  let rows = [issued];
  let followId = 'original';
  let refresh, replay;
  const calls = [];
  await runInNewContext('(async () => {' + script + '\n})()', {
    window: {}, document: { getElementById: get, querySelectorAll: () => [] }, AbortSignal,
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    setInterval(fn) { refresh = fn; },
    async fetch(url, options) {
      calls.push(options.method ?? 'GET');
      if (options.method === 'POST') return Response.json(await replay(JSON.parse(options.body)));
      if (url === '/api/drill') return Response.json({ scenarios: {},
        municipalFollow: { followId, hazard: 'rain', areaCode: '4720900' } });
      if (!rows) return new Response(null, { status: 503 });
      return Response.json({ followId, hazard: 'rain', bulletins: rows, pendingDownloads: 0, areaCode: '4720900' });
    },
  });
  await setImmediate();
  return { get, calls, select, issued, updated, cancelled, refresh,
    setRows(value) { rows = value; },
    setFollowId(value) { followId = value; },
    setReplay(handler) { replay = handler; },
  };
}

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
      { level: 4 }, { municipality: { code: '4720100' } }].map(change => ({ bulletin: { ...bulletin, ...change } })),
  ];
  const requests = [];
  for (const change of replies) {
    get('follow-latest').onclick();
    setReplay(body => { requests.push(body); return { ...valid, ...change }; });
    replay.onclick();
    await setImmediate();
    assert.match(get('status').textContent, /did not match/);
    assert.equal(get('bulletin-detail').hidden, true);
    assert.equal(get('s1').textContent, '');
    assert.equal(get('s2').textContent, '');
    await refresh();
  }
  assert.equal(requests.length, replies.length);
  for (const body of requests) assert.deepEqual(body, {
    scenario: 'jma-follow-municipality', bulletinId: 'a', followId: 'original',
  });
  get('follow-latest').onclick();
  setReplay(() => valid);
  replay.onclick();
  await setImmediate();
  assert.equal(get('bulletin-detail').hidden, false);
  assert.match(get('bulletin-detail').textContent, /Sample .*4720900/);
  setRows([{ ...issued, level: 4 }]);
  await refresh();
  assert.equal(get('bulletin-detail').hidden, true);
  assert.equal(calls.filter(method => method === 'POST').length, replies.length + 1);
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
