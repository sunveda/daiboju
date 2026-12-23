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
  const cancelled = { id: 'b', issuedAt: '2026-11-27T11:00:00Z', status: '解除', level: null };
  let rows = [issued];
  let refresh;
  const calls = [];
  await runInNewContext('(async () => {' + script + '\n})()', {
    window: {}, document: { getElementById: get }, AbortSignal,
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    setInterval(fn) { refresh = fn; },
    async fetch(url, options) {
      calls.push(options.method ?? 'GET');
      if (url === '/api/drill') return Response.json({ scenarios: {},
        municipalFollow: { hazard: 'rain', areaCode: '4720900' } });
      if (!rows) return new Response(null, { status: 503 });
      return Response.json({ bulletins: rows, pendingDownloads: 0, areaCode: '4720900' });
    },
  });
  await setImmediate();
  const position = () => get('follow-position').textContent;
  const latest = get('follow-latest');
  assert.match(position(), /Latest saved: .*19:00 JST.*発表/);
  assert.equal(select.value, '');
  latest.onclick();
  assert.equal(select.value, 'a');
  assert.equal(latest.hidden, true);
  get('s1').textContent = 'old preview';
  rows = [issued, cancelled];
  await refresh();
  assert.equal(select.value, 'a');
  assert.equal(get('s1').textContent, 'old preview');
  assert.match(position(), /1 of 2 .*1 newer saved bulletin$/);
  assert.equal(latest.hidden, false);
  latest.onclick();
  assert.equal(select.value, 'b');
  assert.equal(select.focused, true);
  assert.equal(get('s1').textContent, '');
  assert.match(position(), /2 of 2 .*Latest saved bulletin/);
  rows = null;
  await get('follow-refresh').onclick();
  assert.equal(get('follow-choices').hidden, true);
  assert.equal(position(), '');
  rows = [];
  await refresh();
  assert.equal(latest.hidden, true);
  rows = [cancelled];
  await refresh();
  assert.equal(select.value, '');
  assert.match(position(), /20:00 JST.*解除/);
  assert.deepEqual(calls, Array(6).fill('GET'));
});
