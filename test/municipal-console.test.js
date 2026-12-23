import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';

// Exercise the actual console script with a local archive and no network or timers.
test('following municipal reports preserves selection and never replays on navigation', async () => {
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
  let refresh;
  const calls = [];
  await runInNewContext('(async () => {' + script + '\n})()', {
    window: {}, document: { getElementById: get }, AbortSignal,
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    setInterval(fn) { refresh = fn; },
    async fetch(url, options) {
      calls.push(options.method ?? 'GET');
      if (url === '/api/drill') return Response.json({ scenarios: {},
        municipalFollow: { followId, hazard: 'rain', areaCode: '4720900' } });
      if (!rows) return new Response(null, { status: 503 });
      return Response.json({ followId, hazard: 'rain', bulletins: rows, pendingDownloads: 0, areaCode: '4720900' });
    },
  });
  await setImmediate();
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
  rows = [issued, updated, cancelled];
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
  rows = [updated, cancelled];
  await refresh();
  assert.equal(select.value, 'update');
  assert.equal(previous.hidden, true);
  next.onclick();
  assert.equal(select.value, 'b');
  rows = null;
  await get('follow-refresh').onclick();
  assert.equal(get('follow-choices').hidden, true);
  assert.equal(position(), '');
  assert.equal(previous.hidden, true);
  assert.equal(next.hidden, true);
  next.onclick();
  previous.onclick();
  assert.equal(select.selectedIndex, -1);
  rows = [];
  await refresh();
  assert.equal(latest.hidden, true);
  rows = [cancelled];
  await refresh();
  assert.equal(select.value, '');
  assert.match(position(), /20:00 JST.*解除/);
  latest.onclick();
  followId = 'changed';
  await refresh();
  assert.equal(select.value, '');
  assert.equal(get('follow-choices').hidden, true);
  assert.match(get('follow-status').textContent, /Reload/);
  await refresh();
  assert.deepEqual(calls, Array(8).fill('GET'));
});
