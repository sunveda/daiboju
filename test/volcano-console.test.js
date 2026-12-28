import { test } from 'node:test';
import assert from 'node:assert/strict';
import { html, runConsole } from './drill-console.js';
import sample from './fixtures/jma/kusatsu-shirane.json' with { type: 'json' };

const [town, other] = sample.municipalities;
const normal = { source: 'https://www.data.jma.go.jp/developer/xml/data/fixture.xml',
  sourceSha256: sample.sourceSha256, issuedAt: sample.issuedAt, infoType: '発表', areas: [town, other] };
const revision = { source: 'local.xml', sourceSha256: 'a'.repeat(64), issuedAt: sample.issuedAt,
  infoType: '訂正', areas: [] };

async function openArchive(reports, download) {
  const element = () => ({
    children: [], selectedIndex: 0,
    focus() { this.focused = true; },
    click() { download.files.push(this.download); },
    append(...rows) { this.children.push(...rows); },
    add(row) { this.children.push(row); },
    replaceChildren(...rows) { this.children = rows; this.selectedIndex = 0; },
    removeAttribute(name) { delete this[name]; },
    get value() { return this.children[this.selectedIndex]?.value ?? ''; },
  });
  const fields = new Map([...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) => [id, element()]));
  const get = id => fields.get(id);
  Object.defineProperty(get('volcano-between-file'), 'value', { writable: true, value: '' });
  const volcanoHistory = { archiveId: 'load', volcanoCode: '350', start: '2020-07-31', end: '2020-07-31',
    pendingDownloads: 2, retryPending: 1, reports: reports.map(report => ({ ...report,
      areas: report.areas.map(({code, name, warning, response}) =>
        ({ code, name, hasWarning: !!warning, hasResponse: !!response })),
    })) };
  let response, request;
  await runConsole({
    window: {}, document: { getElementById: get, querySelectorAll: () => [], createElement: element },
    Blob, URL: download?.urls, setTimeout: fn => fn(),
    AbortSignal, Option: class { constructor(text, value) { Object.assign(this, { text, value }); } },
    async fetch(url, options) {
      if (options.method !== 'POST') return Response.json({ scenarios: {}, volcanoHistory });
      request = JSON.parse(options.body);
      return typeof response === 'function' ? response(request) : Response.json(response);
    },
  });
  return { get, lastRequest: () => request, async compare(replies) {
    const requests = [];
    response = selection => {
      requests.push(selection);
      const data = replies[requests.length - 1];
      if (!data) return Response.json({}, { status: 409 });
      return Response.json({ ok: true, archiveId: 'load', volcanoBulletin: data });
    };
    await get('volcano-compare').onclick();
    return requests;
  }, async inspect(data, archiveId = 'load') {
    response = { ok: true, archiveId, volcanoBulletin: data, events: [], previews: [], deliveries: [] };
    await get('volcano-open').onclick();
    return request;
  } };
}

test('previews the exact saved pair by code, including renamed towns, without inspecting either report', async () => {
  const first = { ...normal, source: 'first.xml', areas: [{ ...town, name: 'Early name' }, other] };
  const prior = { ...normal, source: 'prior.xml' };
  const absent = { ...normal, source: 'other.xml', areas: [other] };
  const last = { ...normal, source: 'last.xml', areas: [{ ...town, name: 'Later name', warning: other.warning, response: null }] };
  const { get, lastRequest } = await openArchive([first, prior, revision, absent, last]);
  const issue = get('volcano-issue'), from = get('volcano-compare-from'), detail = get('volcano-pair-detail');
  const choose = i => { issue.selectedIndex = i; issue.onchange(); };
  choose(4);
  assert.match(detail.textContent, /Earlier · 2\. .*prior\.xml/);
  assert.match(detail.textContent, /Selected · 5\. .*last\.xml · Later name .*Warning group only/);
  assert.match(detail.textContent, /Intervening saved records · 2$/);
  from.selectedIndex = 1;
  from.onchange();
  assert.equal(detail.hidden, false);
  assert.match(detail.textContent, /Earlier · 1\. .*first\.xml · Early name/);
  assert.ok(detail.textContent.includes('(' + town.code + ')'));
  assert.match(detail.textContent, /Intervening saved records · 3$/);
  from.selectedIndex = -1;
  from.onchange();
  assert.equal(detail.textContent, '');
  choose(1);
  assert.match(detail.textContent, /Intervening saved records · 0$/);
  for (const i of [2, 3, 0]) {
    choose(i);
    assert.equal(detail.hidden, true);
    assert.equal(detail.textContent, '');
  }
  assert.equal(lastRequest(), undefined);
});

test('compares the nearest earlier entry by town code and shows the intervening archive gap', async () => {
  const previous = { ...normal, source: 'prior.xml', areas: [other, town] };
  const absent = { ...normal, source: 'other.xml', areas: [other] };
  const changed = { ...town, warning: other.warning, response: null };
  const last = { ...normal, source: 'last.xml', areas: [changed] };
  const { get, compare } = await openArchive([normal, previous, revision, absent, last]);
  const button = get('volcano-compare'), issue = get('volcano-issue');
  assert.equal(button.disabled, true);
  for (const index of [2, 3]) {
    issue.selectedIndex = index;
    issue.onchange();
    assert.equal(button.hidden, true);
    assert.deepEqual(await compare([]), []);
  }
  issue.selectedIndex = 4;
  issue.onchange();
  assert.equal(button.disabled, false);
  const requests = await compare([
    { ...last, volcano: sample.volcano, municipality: changed },
    { ...previous, volcano: sample.volcano, municipality: town },
  ]);
  assert.deepEqual(requests.map(({ bulletinId, areaCode }) => [bulletinId, areaCode]),
    [['last.xml', town.code], ['prior.xml', town.code]]);
  assert.ok(requests.every(request => request.archiveId === 'load' && request.scenario === 'jma-local-volcano-history'));
  assert.equal(get('volcano-comparison').hidden, false);
  assert.match(get('volcano-baseline').textContent, /Earlier report 2 .*Selected report 5 .*Intervening saved records: 2 .*prior.xml/);
  assert.match(get('volcano-baseline').textContent, /Source records only: 1 .*Other municipalities only: 1/);
  assert.equal(get('earlier-volcano-origin').hidden, true);
  assert.equal(get('earlier-volcano-link').href, undefined);
  const codes = get('volcano-codes').children;
  assert.equal(codes.length, 3);
  assert.match(codes[0].textContent, /Codes differ .*Earlier 11 .*Selected previous 12/);
  assert.match(codes[1].textContent, /Municipal warning .*Comparison unavailable/);
  assert.match(codes[2].textContent, /Municipal response .*Comparison unavailable/);
  const pairs = get('volcano-pairs').children;
  assert.equal(pairs.length, 3);
  assert.equal(pairs[1].children[1].textContent, 'Not listed');
  assert.equal(pairs[1].children[2].textContent, other.warning.kind + ' (' + other.warning.code + ')');
  assert.equal(pairs[2].children[1].textContent, town.response.kind + ' (' + town.response.code + ')');
  assert.equal(pairs[2].children[2].textContent, 'Not listed');
  issue.selectedIndex = 0;
  issue.onchange();
  assert.equal(get('volcano-comparison').hidden, true);
  assert.equal(get('volcano-baseline').textContent, '');
  assert.equal(get('volcano-pairs').children.length, 0);
});

test('selects only earlier reports for the same code and recounts gaps without changing navigation', async () => {
  const prior = { ...normal, source: 'prior.xml', areas: [town] };
  const absent = { ...normal, source: 'namesake.xml', areas: [{ ...other, name: town.name }] };
  const last = { ...normal, source: 'last.xml' };
  const { get, compare, lastRequest } = await openArchive([normal, revision, prior, absent, last]);
  const from = get('volcano-compare-from'), issue = get('volcano-issue'), area = get('volcano-area');
  const button = get('volcano-compare');
  const select = index => { issue.selectedIndex = index; issue.onchange(); };
  for (const index of [0, 1, 2, 3]) {
    select(index);
    assert.equal(get('volcano-compare-field').hidden, true);
    assert.equal(from.disabled, true);
    assert.equal(button.disabled, index !== 2);
  }
  select(4);
  assert.equal(get('volcano-compare-field').hidden, false);
  assert.equal(from.disabled, false);
  assert.deepEqual(Array.from(from.children, option => option.value), ['2', '0']);
  assert.match(from.children[0].text, /^3\. .*prior.xml .*group/i);
  assert.equal(from.value, '2');
  from.selectedIndex = 1;
  from.onchange();
  assert.equal(lastRequest(), undefined);
  assert.match(button.textContent, /report 1 /);
  const reply = report => ({ ...report, volcano: sample.volcano, municipality: town });
  const requests = await compare([reply(last), reply(normal)]);
  assert.deepEqual(requests.map(r => [r.bulletinId, r.areaCode]),
    [[last.source, town.code], [normal.source, town.code]]);
  assert.match(get('volcano-baseline').textContent,
    /Intervening saved records: 3 .*Listing this town: 1 .*Source records only: 1 .*Other municipalities only: 1/);
  assert.equal(from.value, '0');
  assert.equal(from.disabled, false);
  from.selectedIndex = 0;
  from.onchange();
  assert.equal(get('volcano-report').hidden, true);
  assert.equal(get('volcano-baseline').textContent, '');
  assert.equal(lastRequest().bulletinId, normal.source);
  from.selectedIndex = -1;
  from.onchange();
  assert.equal(button.disabled, true);
  assert.deepEqual(await compare([]), []);
  from.selectedIndex = 1;
  from.onchange();
  area.selectedIndex = 1;
  area.onchange();
  assert.equal(from.value, '3');
  assert.equal(from.children.length, 2);
  area.selectedIndex = 0;
  area.onchange();
  assert.equal(from.value, '2');
  from.selectedIndex = 1;
  from.onchange();
  get('volcano-previous').onclick();
  assert.equal(issue.selectedIndex, 2);
  get('volcano-next').onclick();
  assert.equal(from.value, '2');
  assert.equal(button.textContent, 'Compare with previous report for this town');
});

test('browses the saved interval in order and moves without fetching or substituting a town', async () => {
  const match = { ...normal, source: 'match.xml', areas: [town] };
  const gap = { ...normal, source: 'absent.xml', areas: [other] };
  const last = { ...normal, source: 'last.xml', areas: [town] };
  const { get, compare, lastRequest } = await openArchive([normal, revision, gap, match, last]);
  const issue = get('volcano-issue'), from = get('volcano-compare-from');
  const panel = get('volcano-between'), choice = get('volcano-between-choice');
  const detail = get('volcano-between-detail'), go = get('volcano-between-go');
  const reply = report => ({ ...report, volcano: sample.volcano, municipality: town });
  for (const offset of [0, 1, 2]) {
    issue.selectedIndex = 4;
    issue.onchange();
    from.selectedIndex = 1;
    from.onchange();
    assert.equal((await compare([reply(last), reply(normal)])).length, 2);
    assert.equal(panel.hidden, false);
    panel.open = true;
    assert.deepEqual(Array.from(choice.children, row => row.value), [revision.source, gap.source, match.source]);
    assert.match(detail.textContent, /Source record only .*2\. .*local.xml/);
    choice.selectedIndex = -1;
    choice.onchange();
    go.onclick();
    assert.equal(issue.selectedIndex, 4);
    assert.equal(detail.textContent, '');
    choice.selectedIndex = offset;
    choice.onchange();
    assert.match(detail.textContent, [/Source record only/, /No entry for 1042100/, /Lists 1042100 .*Response group only/][offset]);
    const priorRequest = lastRequest();
    go.onclick();
    assert.equal(lastRequest(), priorRequest);
    assert.equal(issue.selectedIndex, offset + 1);
    assert.equal(issue.focused, true);
    assert.equal(get('volcano-area').value, offset === 2 ? town.code : '');
    assert.equal(get('volcano-open').disabled, offset === 1);
    assert.equal(get('volcano-comparison').hidden, true);
    assert.equal(panel.hidden, true);
    assert.equal(panel.open, false);
    assert.equal(choice.children.length, 0);
    assert.equal(detail.textContent, '');
  }
  issue.selectedIndex = 4;
  issue.onchange();
  await compare([reply(last), reply(match)]);
  assert.equal(panel.hidden, true);
  assert.equal(choice.children.length, 0);
});

test('finds different recorded names for the same code relative to the later endpoint only', async () => {
  const saved = (source, name) => ({ ...normal, source, areas: [{ ...town, name }] });
  const first = saved('first.xml', '旧名町');
  const old = saved('old.xml', '旧名町');
  const same = saved('same.xml', town.name);
  const namesake = { ...normal, source: 'namesake.xml', areas: [{ ...other, name: '旧名町' }] };
  const variant = saved('variant.xml', '別名町');
  const last = saved('last.xml', town.name);
  const { get, compare, lastRequest } = await openArchive([first, old, revision, same, namesake, variant, last]);
  const issue = get('volcano-issue'), from = get('volcano-compare-from');
  issue.selectedIndex = 6;
  issue.onchange();
  from.selectedIndex = 3;
  from.onchange();
  const reply = report => ({ ...report, volcano: sample.volcano, municipality: report.areas[0] });
  await compare([reply(last), reply(first)]);
  const prior = lastRequest();
  const choice = get('volcano-between-choice'), filter = get('volcano-between-filter');
  const detail = get('volcano-between-detail');
  assert.match(filter.children[1].text, /\(3\)$/);
  assert.match(filter.children.at(-1).text, /different name from selected report \(2\)$/);
  assert.ok(choice.children[2].text.endsWith('Recorded as ' + town.name));
  assert.doesNotMatch(choice.children[3].text, /Recorded as|旧名町/);
  assert.doesNotMatch(choice.children[1].text, /Recorded as/);
  choice.selectedIndex = 4;
  choice.onchange();
  filter.selectedIndex = filter.children.length - 1;
  filter.onchange();
  assert.deepEqual(Array.from(choice.children, item => item.value), ['old.xml', 'variant.xml']);
  assert.equal(choice.value, variant.source);
  assert.ok(detail.textContent.endsWith('Recorded as 別名町 · Selected report uses ' + town.name));
  choice.selectedIndex = 0;
  choice.onchange();
  assert.ok(detail.textContent.endsWith('Recorded as 旧名町 · Selected report uses ' + town.name));
  get('volcano-between-earlier').onclick();
  assert.equal(from.value, '1');
  assert.equal(issue.value, last.source);
  assert.equal(lastRequest(), prior);
  assert.equal(detail.textContent, '');
  assert.equal(filter.children.length, 0);
});

test('compares group presence for the selected code irrespective of aliases and skips gaps', async () => {
  const saved = (source, fields) => ({ ...normal, source, areas: [{ ...town, ...fields }] });
  const first = saved('start.xml', { response: null, warning: other.warning });
  const alias = saved('alias.xml', { name: '別名町', warning: other.warning });
  const same = saved('same.xml', { response: { ...town.response, condition: '別の表記' } });
  const noGroups = saved('empty.xml', { response: null });
  const warning = saved('warning.xml', { response: null, warning: other.warning });
  const namesake = { ...normal, source: 'other.xml', areas: [{ ...other, name: town.name }] };
  const last = saved('last.xml', {});
  const { get, compare, lastRequest } = await openArchive([first, alias, revision, namesake, same, noGroups, warning, last]);
  const issue = get('volcano-issue'), from = get('volcano-compare-from');
  issue.selectedIndex = 7;
  issue.onchange();
  from.selectedIndex = from.children.length - 1;
  from.onchange();
  const reply = report => ({ ...report, volcano: sample.volcano, municipality: report.areas[0] });
  await compare([reply(last), reply(first)]);
  const prior = lastRequest();
  const filter = get('volcano-between-filter'), choice = get('volcano-between-choice');
  const detail = get('volcano-between-detail');
  const select = key => {
    filter.selectedIndex = filter.children.findIndex(option => option.value === key);
    assert.ok(filter.selectedIndex >= 0);
    filter.onchange();
  };
  select('differentName');
  assert.equal(choice.value, alias.source);
  select('differentGroups');
  assert.match(filter.children[filter.selectedIndex].text, /different groups .*\(2\)$/);
  assert.deepEqual(Array.from(choice.children, item => item.value), ['alias.xml', 'warning.xml']);
  assert.match(detail.textContent, /Both groups .*別名町.*Groups in selected report: Response group only/);
  choice.selectedIndex = 1;
  choice.onchange();
  select('town');
  assert.equal(choice.children.length, 4);
  assert.equal(choice.value, warning.source);
  select('differentGroups');
  assert.equal(choice.value, warning.source);
  assert.match(detail.textContent, /Warning group only .*Groups in selected report: Response group only/);
  get('volcano-between-later').onclick();
  assert.equal(issue.value, warning.source);
  assert.equal(from.value, '0');
  assert.equal(lastRequest(), prior);
  assert.equal(detail.textContent, '');
  assert.equal(filter.children.length, 0);
});

test('filters the open interval by town code and keeps archive positions across skipped records', async () => {
  const gap = { ...normal, source: 'absent.xml', areas: [{ ...other, name: town.name }] };
  const match = { ...normal, source: 'match.xml', areas: [town] };
  const last = { ...normal, source: 'last.xml', areas: [town] };
  const { get, compare, lastRequest } = await openArchive([normal, revision, gap, match, last]);
  const issue = get('volcano-issue'), from = get('volcano-compare-from');
  const filter = get('volcano-between-filter'), choice = get('volcano-between-choice');
  const later = get('volcano-between-later'), earlier = get('volcano-between-earlier');
  const go = get('volcano-between-go');
  const reply = report => ({ ...report, volcano: sample.volcano, municipality: town });
  issue.selectedIndex = 4;
  issue.onchange();
  from.selectedIndex = 1;
  from.onchange();
  await compare([reply(last), reply(normal)]);
  const request = lastRequest();
  assert.deepEqual(Array.from(filter.children, row => row.text), [
    'All records (3)', 'Lists 1042100 (1)', 'Other municipalities only (1)', 'Source records only (1)',
  ]);
  for (const [index, source] of [[2, gap.source], [3, revision.source], [1, match.source]]) {
    filter.selectedIndex = index;
    filter.onchange();
    assert.equal(choice.children.length, 1);
    assert.equal(choice.value, source);
    assert.equal(go.disabled, false);
    assert.equal(earlier.hidden, index !== 1);
    assert.equal(later.hidden, index !== 1);
    filter.selectedIndex = 0;
    filter.onchange();
    assert.equal(choice.value, source);
  }
  filter.selectedIndex = 1;
  filter.onchange();
  later.onclick();
  assert.equal(issue.selectedIndex, 3);
  assert.equal(from.value, '0');
  assert.equal(lastRequest(), request);
  assert.equal(filter.children.length, 0);
  assert.equal(get('volcano-between').hidden, true);
  await compare([reply(match), reply(normal)]);
  assert.equal(filter.value, 'all');
  filter.selectedIndex = 2;
  filter.onchange();
  go.onclick();
  assert.equal(issue.selectedIndex, 2);
  assert.equal(get('volcano-area').value, '');
  assert.equal(get('volcano-open').disabled, true);
});

test('an empty interval filter blocks all actions until a real record is selected again', async () => {
  const last = { ...normal, source: 'last.xml', areas: [town] };
  const { get, compare, lastRequest } = await openArchive([normal, revision, last]);
  const issue = get('volcano-issue'), filter = get('volcano-between-filter');
  const choice = get('volcano-between-choice'), go = get('volcano-between-go');
  const reply = report => ({ ...report, volcano: sample.volcano, municipality: town });
  issue.selectedIndex = 2;
  issue.onchange();
  await compare([reply(last), reply(normal)]);
  const request = lastRequest();
  filter.selectedIndex = 1;
  filter.onchange();
  assert.equal(choice.disabled, true);
  assert.equal(choice.children.length, 0);
  assert.equal(go.disabled, true);
  assert.match(get('volcano-between-detail').textContent, /No intervening records/);
  for (const action of ['earlier', 'later', 'go']) get('volcano-between-' + action).onclick();
  assert.equal(issue.selectedIndex, 2);
  assert.equal(lastRequest(), request);
  filter.selectedIndex = 3;
  filter.onchange();
  assert.equal(choice.disabled, false);
  assert.equal(go.disabled, false);
  assert.equal(choice.value, revision.source);
  go.onclick();
  assert.equal(issue.selectedIndex, 1);
  assert.equal(lastRequest(), request);
});

test('uses only an intervening match as the earlier endpoint and waits for explicit comparison', async () => {
  const first = { ...normal, source: 'first.xml', areas: [town] };
  const gap = { ...normal, source: 'absent.xml', areas: [other] };
  const last = { ...normal, source: 'last.xml', areas: [town] };
  const { get, compare, lastRequest } = await openArchive([first, normal, revision, gap, last]);
  const issue = get('volcano-issue'), from = get('volcano-compare-from');
  const use = get('volcano-between-earlier'), choice = get('volcano-between-choice');
  const reply = report => ({ ...report, volcano: sample.volcano, municipality: town });
  issue.selectedIndex = 4;
  issue.onchange();
  from.selectedIndex = 1;
  from.onchange();
  await compare([reply(last), reply(first)]);
  assert.equal(use.hidden, false);
  const previous = lastRequest();
  for (const offset of [1, 2, -1]) {
    choice.selectedIndex = offset;
    choice.onchange();
    assert.equal(use.hidden, true);
    use.onclick();
    assert.equal(from.value, '0');
  }
  choice.selectedIndex = 0;
  choice.onchange();
  use.onclick();
  assert.equal(lastRequest(), previous);
  assert.equal(from.value, '1');
  assert.equal(from.focused, true);
  assert.equal(issue.selectedIndex, 4);
  assert.equal(get('volcano-area').value, town.code);
  assert.equal(get('volcano-comparison').hidden, true);
  assert.equal(use.hidden, true);
  assert.equal(choice.children.length, 0);
  use.onclick();
  const requests = await compare([reply(last), reply(normal)]);
  assert.deepEqual(requests.map(r => r.bulletinId), [last.source, normal.source]);
  assert.equal(use.hidden, true);
});

test('shortens the end while retaining a non-nearest start only for the same town', async () => {
  const middle = { ...normal, source: 'middle.xml', areas: [town] };
  const absent = { ...normal, source: 'absent.xml', areas: [other] };
  const chosen = { ...normal, source: 'chosen.xml', areas: [other, town] };
  const last = { ...normal, source: 'last.xml', areas: [town] };
  const { get, compare, lastRequest } = await openArchive([normal, revision, middle, absent, chosen, last]);
  const issue = get('volcano-issue'), from = get('volcano-compare-from');
  const choice = get('volcano-between-choice'), use = get('volcano-between-later');
  const reply = report => ({ ...report, volcano: sample.volcano, municipality: town });
  issue.selectedIndex = 5;
  issue.onchange();
  from.selectedIndex = 2;
  from.onchange();
  await compare([reply(last), reply(normal)]);
  const before = lastRequest();
  for (const offset of [0, 2, -1]) {
    choice.selectedIndex = offset;
    choice.onchange();
    assert.equal(use.hidden, true);
    use.onclick();
    assert.equal(issue.selectedIndex, 5);
    assert.equal(from.value, '0');
  }
  choice.selectedIndex = 3;
  choice.onchange();
  assert.equal(use.hidden, false);
  use.onclick();
  assert.equal(lastRequest(), before);
  assert.equal(issue.selectedIndex, 4);
  assert.equal(issue.focused, true);
  assert.equal(get('volcano-area').value, town.code);
  assert.equal(from.children[0].value, '2');
  assert.equal(from.value, '0');
  assert.equal(get('volcano-comparison').hidden, true);
  assert.equal(use.hidden, true);
  assert.equal(choice.children.length, 0);
  use.onclick();
  const requests = await compare([reply(chosen), reply(normal)]);
  assert.deepEqual(requests.map(r => [r.bulletinId, r.areaCode]), [[chosen.source, town.code], [normal.source, town.code]]);
  assert.match(get('volcano-baseline').textContent, /Earlier report 1 .*Selected report 5 .*Intervening saved records: 3/);
  choice.selectedIndex = 1;
  choice.onchange();
  use.onclick();
  assert.equal(issue.selectedIndex, 2);
  assert.equal(from.disabled, true);
  assert.equal(from.value, '0');
  assert.equal(get('volcano-compare').disabled, false);
});

test('restores the original pair after narrowing twice and visiting an unmatched record', async () => {
  const one = { ...normal, source: 'one.xml', areas: [town] };
  const gap = { ...normal, source: 'gap.xml', areas: [other] };
  const two = { ...normal, source: 'two.xml', areas: [town] };
  const last = { ...normal, source: 'last.xml', areas: [other, town] };
  const { get, compare, lastRequest } = await openArchive([normal, one, gap, two, last]);
  const issue = get('volcano-issue'), from = get('volcano-compare-from');
  const choice = get('volcano-between-choice'), restore = get('volcano-restore');
  const reply = report => ({ ...report, volcano: sample.volcano, municipality: town });
  const select = offset => {
    choice.selectedIndex = offset;
    choice.onchange();
  };
  issue.selectedIndex = 4;
  issue.onchange();
  from.selectedIndex = 2;
  from.onchange();
  assert.equal(restore.hidden, true);
  await compare([reply(last), reply(normal)]);
  select(0);
  get('volcano-between-earlier').onclick();
  assert.equal(restore.hidden, false);
  assert.match(restore.textContent, /Restore reports 1 and 5 for 1042100/);
  await compare([reply(last), reply(one)]);
  select(1);
  get('volcano-between-later').onclick();
  assert.equal(from.value, '1');
  await compare([reply(two), reply(one)]);
  select(0);
  get('volcano-between-go').onclick();
  assert.equal(get('volcano-area').value, '');
  assert.equal(get('volcano-open').disabled, true);
  assert.match(restore.textContent, /Restore reports 1 and 5 for 1042100/);
  const before = lastRequest();
  issue.focused = false;
  restore.onclick();
  assert.equal(lastRequest(), before);
  assert.equal(issue.focused, true);
  assert.equal(issue.selectedIndex, 4);
  assert.equal(from.value, '0');
  assert.equal(get('volcano-area').value, town.code);
  assert.equal(restore.hidden, true);
  assert.equal(get('volcano-report').hidden, true);
  const requests = await compare([reply(last), reply(normal)]);
  assert.deepEqual(requests.map(request => request.bulletinId), [last.source, normal.source]);
  for (const field of [issue, get('volcano-area'), from]) {
    select(0);
    get('volcano-between-earlier').onclick();
    assert.equal(restore.hidden, false);
    field.onchange();
    assert.equal(restore.hidden, true);
    restore.onclick();
    from.selectedIndex = 2;
    from.onchange();
    await compare([reply(last), reply(normal)]);
  }
});

test('compares saved code strings exactly and keeps the two XML sources separate', async () => {
  const later = { ...normal, source: normal.source.replace('fixture.xml', 'later.xml') };
  const { get, compare, inspect } = await openArchive([normal, later]);
  const issue = get('volcano-issue');
  issue.selectedIndex = 1;
  issue.onchange();
  const earlier = { ...normal, volcano: sample.volcano,
    municipality: { ...town, response: { ...town.response, code: '045' } } };
  const current = { ...later, volcano: { ...sample.volcano, previousCode: sample.volcano.code }, municipality: town };
  await compare([current, earlier]);
  const codes = get('volcano-codes').children;
  assert.match(codes[0].textContent, /Codes match .*Earlier 11 .*Selected previous 11/);
  assert.match(codes[2].textContent, /Codes differ .*Earlier 045 .*Selected previous 45/);
  assert.equal(get('earlier-volcano-link').href, normal.source);
  assert.equal(get('volcano-link').href, later.source);
  assert.equal(get('earlier-volcano-origin').hidden, false);
  await inspect(current);
  assert.equal(get('volcano-link').href, later.source);
  assert.equal(get('earlier-volcano-link').href, undefined);
  assert.equal(get('volcano-codes').children.length, 0);
});

test('failed or mismatched volcanic comparisons never leave a partial report', async () => {
  const later = { ...normal, source: 'latest.xml' };
  const { get, compare, inspect } = await openArchive([normal, later]);
  const issue = get('volcano-issue');
  issue.selectedIndex = 1;
  issue.onchange();
  const older = { ...normal, volcano: sample.volcano, municipality: town };
  const current = { ...later, volcano: sample.volcano, municipality: town };
  for (const reply of [null, { ...older, sourceSha256: 'f'.repeat(64) }, { ...older, municipality: other }]) {
    await compare([current, older]);
    assert.equal(get('volcano-comparison').hidden, false);
    assert.equal((await compare([current, reply])).length, 2);
    assert.equal(get('volcano-report').hidden, true);
    assert.equal(get('volcano-changes').children.length, 0);
    assert.equal(get('volcano-pairs').children.length, 0);
    assert.equal(get('volcano-source').textContent, '');
    assert.equal(get('volcano-baseline').textContent, '');
    assert.equal(get('volcano-codes').children.length, 0);
    assert.equal(get('earlier-volcano-link').href, undefined);
    assert.match(get('status').textContent, /unavailable|did not match/);
  }
  assert.equal((await compare([older, current])).length, 1);
  await inspect(current);
  assert.equal(get('volcano-report').hidden, false);
  assert.equal(get('volcano-comparison').hidden, true);
});

test('changing volcanic reports clears municipal details, source links and the selected area', async () => {
  const { get, inspect } = await openArchive([normal, revision]);
  assert.match(get('volcano-summary').textContent, /1 awaiting retry.*Attempt time unavailable/);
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

test('volcano previews require the original municipal groups, complete fields and a saved digest', async () => {
  const { get, inspect } = await openArchive([normal]);
  const data = { ...normal, volcano: sample.volcano, municipality: town };
  for (const change of [
    { volcano: { ...sample.volcano, kind: ' ' } },
    { municipality: { ...town, warning: other.warning } },
    { municipality: { ...town, response: null } },
    { municipality: { ...town, response: { ...town.response, previousKind: null } } },
    { municipality: { ...town, response: { ...town.response, condition: 1 } } },
    { projectionNote: 'Source only.' },
  ]) {
    await inspect(data);
    assert.equal(get('volcano-report').hidden, false);
    await inspect({ ...data, ...change });
    assert.match(get('status').textContent, /did not match/);
    assert.equal(get('volcano-report').hidden, true);
    assert.equal(get('volcano-changes').children.length, 0);
    for (const id of ['volcano-place','volcano-source','volcano-time'])
      assert.equal(get(id).textContent, '');
  }
  for (const sourceSha256 of [undefined, 'z'.repeat(64), 'd'.repeat(63)]) {
    const tab = await openArchive([{ ...normal, sourceSha256 }]);
    await tab.inspect({ ...data, sourceSha256 });
    assert.equal(tab.get('volcano-report').hidden, true);
  }
  const only = await openArchive([revision]);
  for (const change of [{ projectionNote: ' ' }, { projectionNote: 'Source only.', volcano: sample.volcano }]) {
    await only.inspect({ ...revision, ...change });
    assert.equal(only.get('volcano-report').hidden, true);
  }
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

test('a municipality follows its code across reordered reports and source-only revisions', async () => {
  const reordered = { ...normal, source: 'reordered.xml', areas: [other, town] };
  const { get, inspect } = await openArchive([normal, revision, reordered]);
  const issue = get('volcano-issue'), area = get('volcano-area');
  area.selectedIndex = 1;
  area.onchange();
  issue.selectedIndex = 1;
  issue.onchange();
  assert.equal(area.value, '');
  assert.equal(get('volcano-open').disabled, false);
  assert.equal(Object.hasOwn(await inspect(revision), 'areaCode'), false);
  issue.selectedIndex = 2;
  issue.onchange();
  assert.equal(area.value, other.code);
  assert.equal(get('volcano-report').hidden, true);
  const request = await inspect({ ...reordered, volcano: sample.volcano, municipality: other });
  assert.equal(request.areaCode, other.code);
  assert.equal(request.bulletinId, reordered.source);
  assert.equal(get('volcano-report').hidden, false);
});

test('a missing code requires an explicit choice even when a different town has the same name', async () => {
  const namesake = { ...other, name: town.name };
  const changed = { ...normal, source: 'changed.xml', areas: [namesake] };
  const { get, inspect, lastRequest } = await openArchive([normal, changed]);
  const issue = get('volcano-issue'), area = get('volcano-area');
  issue.selectedIndex = 1;
  issue.onchange();
  assert.equal(area.value, '');
  assert.equal(get('volcano-open').disabled, true);
  assert.equal(get('volcano-missing').hidden, false);
  assert.ok(get('volcano-missing').textContent.includes(town.code));
  await get('volcano-open').onclick();
  assert.equal(lastRequest(), undefined);
  issue.selectedIndex = 0;
  issue.onchange();
  assert.equal(area.value, town.code);
  assert.equal(get('volcano-missing').hidden, true);
  issue.selectedIndex = 1;
  issue.onchange();
  area.selectedIndex = 1;
  area.onchange();
  assert.equal(get('volcano-open').disabled, false);
  assert.equal(get('volcano-missing').textContent, '');
  const request = await inspect({ ...changed, volcano: sample.volcano, municipality: namesake });
  assert.equal(request.areaCode, other.code);
  issue.selectedIndex = 0;
  issue.onchange();
  assert.equal(area.value, other.code);
});

test('town navigation skips gaps, keeps the complete list and never runs an inspection', async () => {
  const gap = { ...normal, source: 'gap.xml', areas: [other] };
  const later = { ...normal, source: 'later.xml', areas: [other, town] };
  const { get, lastRequest, inspect } = await openArchive([normal, revision, gap, later]);
  const issue = get('volcano-issue'), previous = get('volcano-previous'), next = get('volcano-next');
  const position = get('volcano-position');
  assert.equal(issue.children.length, 4);
  assert.equal(previous.disabled, true);
  assert.match(position.textContent, /Report 1 of 2/);
  next.onclick();
  assert.equal(issue.value, later.source);
  assert.equal(issue.focused, true);
  assert.equal(get('volcano-area').value, town.code);
  assert.equal(next.disabled, true);
  assert.match(position.textContent, /Report 2 of 2/);
  assert.equal(lastRequest(), undefined);
  const last = await inspect({ ...later, volcano: sample.volcano, municipality: town });
  assert.equal(next.disabled, true);
  previous.onclick();
  assert.equal(issue.value, normal.source);
  assert.equal(get('volcano-report').hidden, true);
  issue.selectedIndex = 2;
  issue.onchange();
  assert.equal(get('volcano-open').disabled, true);
  assert.equal(previous.disabled, false);
  assert.equal(next.disabled, false);
  next.onclick();
  assert.equal(issue.value, later.source);
  get('volcano-area').selectedIndex = 0;
  get('volcano-area').onchange();
  assert.match(position.textContent, /Report 3 of 3/);
  previous.onclick();
  assert.equal(issue.value, gap.source);
  assert.equal(get('volcano-area').value, other.code);
  assert.equal(lastRequest(), last);
});

test('an archive of source-only revisions has no town navigation or implicit selection', async () => {
  const { get } = await openArchive([revision]);
  assert.equal(get('volcano-position').textContent, '');
  assert.equal(get('volcano-navigation').hidden, true);
  assert.equal(get('volcano-open').disabled, false);
});

test('filtering the volcanic index searches every name and resets pending jumps only', async () => {
  const first = { ...normal, areas: [town, { ...other, name: town.name }] };
  const renamed = { ...normal, source: 'next.xml', areas: [{ ...other, name: '別名Ａ町' }] };
  const { get, lastRequest, inspect } = await openArchive([first, revision, renamed]);
  const search = get('volcano-search'), picker = get('volcano-town');
  const status = get('volcano-search-count');
  const filter = value => {
    Object.defineProperty(search, 'value', { value, configurable: true });
    search.oninput();
  };
  const inspected = await inspect({ ...first, volcano: sample.volcano, municipality: town });
  filter(town.name);
  assert.equal(picker.children.length, 3);
  assert.match(status.textContent, /2 of 2/);
  picker.selectedIndex = picker.children.findIndex(row => row.value === other.code);
  picker.onchange();
  const match = get('volcano-match');
  match.selectedIndex = 2;
  match.onchange();
  assert.equal(get('volcano-go').disabled, false);
  filter(' 別名a ');
  assert.equal(picker.children.length, 2);
  assert.equal(picker.children[1].value, other.code);
  assert.ok(picker.children[1].text.includes('別名Ａ町 · First listed as ' + town.name));
  assert.match(status.textContent, /1 of 2/);
  assert.equal(picker.value, '');
  assert.equal(get('volcano-go').disabled, true);
  assert.equal(get('volcano-jump').disabled, true);
  picker.selectedIndex = 1;
  picker.onchange();
  assert.ok(get('volcano-span').textContent.includes('別名Ａ町 · First listed as ' + town.name));
  assert.ok(get('volcano-span').textContent.includes(other.code));
  get('volcano-go').onclick();
  filter('.*');
  assert.equal(picker.disabled, true);
  assert.match(status.textContent, /No matching/);
  filter('');
  assert.equal(picker.disabled, false);
  assert.equal(picker.children.length, 3);
  assert.equal(get('volcano-report').hidden, false);
  assert.equal(get('volcano-issue').value, first.source);
  assert.equal(get('volcano-area').value, town.code);
  filter(other.code.replace(/[0-9]/g, digit => String.fromCharCode(digit.charCodeAt(0) + 0xfee0)));
  assert.equal(picker.children.length, 2);
  picker.selectedIndex = 1;
  picker.onchange();
  get('volcano-last').onclick();
  assert.equal(get('volcano-issue').value, renamed.source);
  assert.equal(get('volcano-area').value, other.code);
  assert.equal(lastRequest(), inspected);
});

test('group coverage requires a match in one saved entry and retains the complete history for that code', async () => {
  const first = { ...normal, areas: [town, { ...other, response: null }] };
  const later = { ...normal, source: 'later.xml', areas: [
    { ...town, name: '別名Ａ町', warning: other.warning, response: null },
    { ...other, response: town.response },
  ] };
  const { get, lastRequest, inspect } = await openArchive([first, revision, later]);
  const inspected = await inspect({ ...first, volcano: sample.volcano, municipality: town });
  const group = get('volcano-groups'), picker = get('volcano-town');
  const codes = () => picker.children.slice(1).map(row => row.value);
  function filter(value) {
    group.selectedIndex = group.children.findIndex(item => item.value === value);
    assert.notEqual(group.selectedIndex, -1);
    group.onchange();
  }
  filter('Both groups');
  assert.deepEqual(codes(), [other.code]);
  filter('Warning group only');
  assert.equal(codes().length, 2);
  filter('Response group only');
  assert.deepEqual(codes(), [town.code]);
  const search = get('volcano-search'), frequency = get('volcano-frequency');
  Object.defineProperty(search, 'value', { value: '別名a' });
  search.oninput();
  assert.deepEqual(codes(), [town.code]);
  picker.selectedIndex = 1;
  picker.onchange();
  assert.match(get('volcano-span').textContent, /2 report/);
  assert.match(get('volcano-endpoints').textContent, /Reports 1 and 3/);
  filter('Both groups');
  assert.equal(picker.disabled, true);
  assert.match(get('volcano-search-count').textContent, /Change the group/);
  assert.equal(get('volcano-endpoints').disabled, true);
  filter('');
  assert.deepEqual(codes(), [town.code]);
  Object.defineProperty(frequency, 'value', { value: 'single' });
  frequency.onchange();
  filter('Response group only');
  assert.equal(picker.disabled, true);
  assert.equal(get('volcano-issue').value, first.source);
  assert.equal(get('volcano-area').value, town.code);
  assert.equal(lastRequest(), inspected);
});

test('group navigation skips unrelated entries and cycles pending matches without inspection', async () => {
  const first = { ...normal, areas: [town, other] };
  const warning = { ...normal, source: 'warning.xml', areas: [{ ...town, warning: other.warning, response: null }] };
  const alias = { ...normal, source: 'alias.xml', areas: [{ ...town, name: '別名Ａ町' }] };
  const { get, inspect, lastRequest } = await openArchive([first, revision, warning, alias]);
  const inspected = await inspect({ ...first, volcano: sample.volcano, municipality: town });
  const groups = get('volcano-groups'), picker = get('volcano-town');
  const match = get('volcano-match'), detail = get('volcano-match-detail'), step = get('volcano-next-group');
  function choose(label) {
    groups.selectedIndex = groups.children.findIndex(option => option.value === label);
    groups.onchange();
    assert.equal(step.hidden, true);
    assert.equal(match.value, '');
    picker.selectedIndex = picker.children.findIndex(option => option.value === town.code);
    picker.onchange();
  }
  choose('');
  assert.equal(step.hidden, true);
  choose('Response group only');
  assert.equal(step.disabled, false);
  assert.equal(get('volcano-go').disabled, true);
  step.onclick();
  assert.equal(match.value, '0');
  assert.match(detail.textContent, /Group match 1 of 2/);
  step.onclick();
  assert.equal(match.value, '3');
  assert.match(detail.textContent, /別名Ａ町.*Group match 2 of 2/);
  step.onclick();
  assert.equal(match.value, '0');
  match.selectedIndex = 2;
  match.onchange();
  assert.equal(match.value, '2');
  assert.doesNotMatch(detail.textContent, /Group match/);
  step.onclick();
  assert.equal(match.value, '3');
  choose('Warning group only');
  assert.equal(match.children.length, 4);
  step.onclick();
  assert.equal(match.value, '2');
  assert.match(detail.textContent, /Group match 1 of 1/);
  assert.equal(get('volcano-issue').value, first.source);
  assert.equal(get('volcano-report').hidden, false);
  assert.equal(lastRequest(), inspected);
  get('volcano-go').onclick();
  assert.equal(get('volcano-issue').value, warning.source);
  assert.equal(get('volcano-area').value, town.code);
  assert.equal(step.hidden, true);
  step.onclick();
  assert.equal(match.value, '');
  assert.equal(lastRequest(), inspected);
});

test('report count and alias filters intersect by code and leave the inspected report in place', async () => {
  const first = { ...normal, areas: [town, { ...other, name: town.name }] };
  const renamed = { ...normal, source: 'later.xml', areas: [{ ...other, name: '別名Ａ町' }] };
  const { get, lastRequest, inspect } = await openArchive([first, revision, renamed]);
  const inspected = await inspect({ ...first, volcano: sample.volcano, municipality: town });
  const picker = get('volcano-town'), frequency = get('volcano-frequency');
  const search = get('volcano-search'), match = get('volcano-match');
  const choose = value => {
    Object.defineProperty(frequency, 'value', { value, configurable: true });
    frequency.onchange();
  };
  const codes = () => picker.children.slice(1).map(row => row.value);
  choose('multiple');
  assert.deepEqual(codes(), [other.code]);
  Object.defineProperty(search, 'value', { value: '別名a', configurable: true });
  search.oninput();
  assert.deepEqual(codes(), [other.code]);
  assert.match(picker.children[1].text, /2 report/);
  picker.selectedIndex = 1;
  picker.onchange();
  match.selectedIndex = 2;
  match.onchange();
  assert.equal(get('volcano-go').disabled, false);
  choose('single');
  assert.equal(search.value, '別名a');
  assert.equal(picker.disabled, true);
  assert.match(get('volcano-search-count').textContent, /Change the report count/);
  assert.equal(get('volcano-go').disabled, true);
  assert.equal(match.value, '');
  assert.equal(get('volcano-jump').disabled, true);
  assert.equal(get('volcano-span').textContent, '');
  Object.defineProperty(search, 'value', { value: '' });
  search.oninput();
  assert.deepEqual(codes(), [town.code]);
  choose('');
  assert.equal(picker.disabled, false);
  assert.equal(picker.value, '');
  assert.equal(codes().length, 2);
  assert.equal(get('volcano-issue').value, first.source);
  assert.equal(get('volcano-area').value, town.code);
  assert.equal(lastRequest(), inspected);
});

test('setting the outer saved pair follows the code across renames and waits for comparison', async () => {
  const namesake = { ...other, name: town.name };
  const first = { ...normal, source: 'first.xml', areas: [town, namesake] };
  const middle = { ...normal, source: 'middle.xml', areas: [other] };
  const last = { ...normal, source: 'last.xml', areas: [other] };
  const { get, compare, lastRequest, inspect } = await openArchive([revision, first, middle, last]);
  const picker = get('volcano-town'), endpoints = get('volcano-endpoints');
  const issue = get('volcano-issue');
  issue.selectedIndex = 1;
  issue.onchange();
  const inspected = await inspect({ ...first, volcano: sample.volcano, municipality: town });
  function select(code) {
    picker.selectedIndex = picker.children.findIndex(item => item.value === code);
    picker.onchange();
  }
  select(town.code);
  assert.equal(endpoints.hidden, true);
  endpoints.onclick();
  assert.equal(issue.selectedIndex, 1);
  select(other.code);
  assert.equal(endpoints.disabled, false);
  assert.match(endpoints.textContent, /Reports 2 and 4/);
  endpoints.onclick();
  assert.equal(lastRequest(), inspected);
  assert.equal(issue.focused, true);
  assert.equal(issue.value, last.source);
  assert.equal(get('volcano-area').value, other.code);
  assert.equal(get('volcano-compare-from').value, '1');
  assert.equal(get('volcano-report').hidden, true);
  assert.equal(get('volcano-restore').hidden, true);
  assert.equal(endpoints.disabled, true);
  endpoints.onclick();
  assert.equal(lastRequest(), inspected);
  const reply = (report, municipality) => ({ ...report, volcano: sample.volcano, municipality });
  const requests = await compare([reply(last, other), reply(first, namesake)]);
  assert.deepEqual(requests.map(r => [r.bulletinId, r.areaCode]),
    [[last.source, other.code], [first.source, other.code]]);
  assert.equal(get('volcano-report').hidden, false);
});

test('archive index finds a later namesake by code without inspecting or mixing reports', async () => {
  const namesake = { ...other, name: town.name };
  const early = { ...normal, areas: [town] };
  const later = { ...normal, source: 'later.xml', areas: [town, namesake] };
  const renamed = { ...normal, source: 'new-name.xml', areas: [other] };
  const { get, inspect, lastRequest } = await openArchive([early, revision, later, renamed]);
  const picker = get('volcano-town'), jump = get('volcano-jump');
  assert.equal(get('volcano-index').hidden, false);
  assert.equal(picker.children.length, 3);
  assert.equal(jump.disabled, true);
  const initial = await inspect({ ...early, volcano: sample.volcano, municipality: town });
  picker.selectedIndex = picker.children.findIndex(item => item.value === namesake.code);
  assert.ok(picker.children[picker.selectedIndex].text.includes(namesake.name));
  assert.match(picker.children[picker.selectedIndex].text, /2 report/);
  picker.onchange();
  assert.equal(get('volcano-issue').value, early.source);
  assert.equal(jump.disabled, false);
  jump.onclick();
  assert.equal(get('volcano-report').hidden, true);
  assert.equal(get('volcano-issue').value, later.source);
  assert.equal(get('volcano-issue').focused, true);
  assert.equal(get('volcano-area').value, namesake.code);
  assert.equal(lastRequest(), initial);
  assert.equal(jump.disabled, true);
  assert.equal(picker.value, '');
  assert.equal(get('volcano-previous').disabled, true);
  get('volcano-next').onclick();
  assert.equal(get('volcano-issue').value, renamed.source);
  assert.equal(get('volcano-area').value, other.code);
  const request = await inspect({ ...renamed, volcano: sample.volcano, municipality: other });
  assert.equal(request.areaCode, other.code);
  assert.equal(request.bulletinId, renamed.source);
});

test('the town index skips source-only starts and hides without a usable report choice', async () => {
  for (const reports of [[normal], [revision, { ...revision, source: 'other.xml' }]]) {
    const { get } = await openArchive(reports);
    assert.notEqual(get('volcano-index').hidden, false);
    assert.equal(get('volcano-jump').disabled, true);
    assert.equal(get('volcano-last').hidden, true);
  }
  const { get, lastRequest } = await openArchive([revision, normal]);
  const picker = get('volcano-town');
  picker.selectedIndex = 1;
  picker.onchange();
  const code = picker.value;
  assert.match(get('volcano-span').textContent, /One saved match .*11:03 JST/);
  assert.equal(get('volcano-last').hidden, true);
  assert.equal(get('volcano-last').disabled, true);
  get('volcano-last').onclick();
  assert.equal(get('volcano-issue').value, revision.source);
  get('volcano-jump').onclick();
  assert.equal(get('volcano-issue').value, normal.source);
  assert.equal(get('volcano-area').value, code);
  assert.equal(lastRequest(), undefined);
});

test('last match uses the saved code across gaps and ignores later reports without the code', async () => {
  const early = { ...normal, areas: [town] };
  const renamed = { ...town, name: 'Updated name' };
  const later = { ...normal, source: 'later.xml', issuedAt: '2020-07-31T04:14:00Z', areas: [other, renamed] };
  const trailing = { ...normal, source: 'trailing.xml', areas: [other], issuedAt: '2020-07-31T04:15:00Z' };
  const { get, lastRequest, inspect } = await openArchive([early, revision, later, trailing]);
  const picker = get('volcano-town'), last = get('volcano-last');
  const initial = await inspect({ ...early, volcano: sample.volcano, municipality: town });
  picker.selectedIndex = picker.children.findIndex(item => item.value === town.code);
  picker.onchange();
  assert.equal(last.hidden, false);
  assert.equal(last.disabled, false);
  assert.match(get('volcano-span').textContent, /11:03 JST .*13:14 JST .*gaps/);
  assert.equal(get('volcano-issue').selectedIndex, 0);
  last.onclick();
  assert.equal(get('volcano-issue').selectedIndex, 2);
  assert.equal(get('volcano-issue').focused, true);
  assert.equal(get('volcano-area').value, town.code);
  assert.match(get('volcano-position').textContent, /Updated name .*Report 2 of 2/);
  assert.equal(get('volcano-span').textContent, '');
  assert.equal(last.hidden, true);
  assert.equal(get('volcano-report').hidden, true);
  assert.equal(lastRequest(), initial);
  get('volcano-previous').onclick();
  assert.equal(get('volcano-issue').value, early.source);
  assert.equal(lastRequest(), initial);
});

test('full report labels distinguish other municipalities from source records without changing the selected report', async () => {
  const gap = { ...normal, source: 'other.xml', areas: [other] };
  const reports = [revision, normal, gap];
  const { get, lastRequest } = await openArchive(reports);
  const coverage = get('volcano-coverage'), issue = get('volcano-issue');
  assert.equal(coverage.hidden, false);
  assert.match(coverage.textContent, /^Reports with municipalities: 2 .*Source records only: 1/);
  assert.match(issue.children[0].text, /^Source record only .*local.xml$/);
  assert.match(issue.children[1].text, /^Municipal entries .*fixture.xml$/);
  issue.selectedIndex = 1;
  issue.onchange();
  assert.ok(coverage.textContent.startsWith('Lists ' + town.code + ': 1'));
  assert.match(coverage.textContent, /Other municipalities only: 1 .*Source records only: 1/);
  assert.match(coverage.textContent, /does not indicate a change/);
  assert.ok(issue.children[2].text.startsWith('No entry for ' + town.code));
  const original = coverage.textContent;
  issue.selectedIndex = 2;
  issue.onchange();
  assert.equal(coverage.textContent, original);
  assert.equal(get('volcano-open').disabled, true);
  get('volcano-area').selectedIndex = 1;
  get('volcano-area').onchange();
  assert.equal(issue.value, gap.source);
  assert.equal(issue.selectedIndex, 2);
  assert.ok(coverage.textContent.startsWith('Lists ' + other.code + ': 2'));
  assert.match(coverage.textContent, /Other municipalities only: 0/);
  assert.ok(issue.children[2].text.startsWith('Lists ' + other.code));
  assert.equal(issue.children[2].text.includes(town.code), false);
  assert.deepEqual(issue.children.map(option => option.value), reports.map(report => report.source));
  assert.equal(lastRequest(), undefined);
});

test('municipal group labels follow the exact town across saved reports without inspecting one', async () => {
  const warningOnly = { ...town, warning: other.warning, response: null };
  const both = { ...town, warning: other.warning };
  const reports = [normal, revision, { ...normal, source: 'next.xml', areas: [warningOnly] },
    { ...normal, source: 'last.xml', areas: [both] }];
  const { get, lastRequest } = await openArchive(reports);
  const area = get('volcano-area'), issue = get('volcano-issue'), picker = get('volcano-town');
  assert.match(area.children[0].text, /Response group only/);
  assert.match(issue.children[0].text, /Response group only/);
  assert.match(issue.children[1].text, /^Source record only/);
  assert.match(issue.children[2].text, /Warning group only/);
  assert.match(issue.children[3].text, /Both groups/);
  picker.selectedIndex = picker.children.findIndex(option => option.value === town.code);
  picker.onchange();
  assert.match(get('volcano-span').textContent, /Warning group only: 1 .*Response group only: 1 .*Both groups: 1/);
  assert.equal(issue.value, normal.source);
  area.selectedIndex = 1;
  area.onchange();
  assert.match(issue.children[2].text, /^No entry/);
  assert.equal(get('volcano-span').textContent, '');
  assert.equal(lastRequest(), undefined);
});

test('pending selection shows the recorded name, code and complete label before moving', async () => {
  const named = { ...town, name: '旧名称町', response: null, warning: other.warning };
  const first = { ...normal, areas: [named, other] };
  const later = { ...normal, source: 'a-long-saved-source-name.xml', areas: [other, { ...town, name: '新名称町' }] };
  const { get, lastRequest, inspect } = await openArchive([first, revision, later]);
  const picker = get('volcano-town'), list = get('volcano-match'), detail = get('volcano-match-detail');
  const go = get('volcano-go'), issue = get('volcano-issue');
  const inspected = await inspect({ ...first, volcano: sample.volcano, municipality: named });
  picker.selectedIndex = picker.children.findIndex(o => o.value === town.code);
  picker.onchange();
  list.selectedIndex = 1;
  list.onchange();
  assert.match(detail.textContent, /Pending selection .*1[.] .*fixture.xml .*旧名称町 .*1042100.*Warning group only/);
  list.selectedIndex = 2;
  list.onchange();
  assert.match(detail.textContent, /3[.] .*a-long-saved-source-name.xml .*新名称町 .*1042100/);
  assert.equal(issue.value, first.source);
  assert.equal(lastRequest(), inspected);
  list.children[2].value = '0';
  list.onchange();
  assert.equal(go.disabled, true);
  assert.equal(detail.textContent, '');
  go.onclick();
  assert.equal(issue.value, first.source);
  list.children[2].value = '2';
  list.onchange();
  go.onclick();
  assert.equal(issue.value, later.source);
  assert.equal(get('volcano-area').value, town.code);
  assert.equal(detail.textContent, '');
  assert.equal(lastRequest(), inspected);
});

test('selecting the middle match follows its town, skips revisions and waits for an explicit jump', async () => {
  const middle = { ...normal, source: 'middle.xml', areas: [other, { ...town, warning: other.warning }] };
  const reports = [normal, revision, middle, { ...normal, source: 'last.xml', areas: [town] }];
  const { get, lastRequest } = await openArchive(reports);
  const picker = get('volcano-town'), matches = get('volcano-match'), go = get('volcano-go');
  const selectTown = code => {
    picker.selectedIndex = picker.children.findIndex(o => o.value === code);
    picker.onchange();
  };
  assert.equal(get('volcano-matches').hidden, true);
  selectTown(town.code);
  assert.equal(get('volcano-matches').hidden, false);
  assert.deepEqual(matches.children.map(o => o.value), ['', '0', '2', '3']);
  assert.match(matches.children[2].text, /3[.] .*middle.xml .*Both groups/);
  assert.equal(go.disabled, true);
  matches.selectedIndex = 2;
  matches.onchange();
  assert.equal(go.disabled, false);
  assert.equal(get('volcano-issue').value, normal.source);
  selectTown(other.code);
  assert.equal(matches.value, '');
  assert.equal(go.disabled, true);
  go.onclick();
  assert.equal(get('volcano-issue').value, normal.source);
  selectTown(town.code);
  matches.selectedIndex = 2;
  matches.onchange();
  go.onclick();
  assert.equal(get('volcano-issue').value, middle.source);
  assert.equal(get('volcano-area').value, town.code);
  assert.equal(get('volcano-issue').focused, true);
  assert.equal(get('volcano-matches').hidden, true);
  assert.equal(go.disabled, true);
  assert.equal(lastRequest(), undefined);
});

test('coverage counts source-only records without inferring a municipality', async () => {
  const single = await openArchive([normal]);
  assert.equal(single.get('volcano-coverage').hidden, true);
  const { get } = await openArchive([revision, { ...revision, source: 'later.xml' }]);
  assert.equal(get('volcano-coverage').hidden, false);
  assert.match(get('volcano-coverage').textContent, /^Reports with municipalities: 0 .*Source records only: 2/);
  assert.equal(get('volcano-position').textContent, '');
});

test('saves only the matching archive entries and both endpoints without fetching or retaining an old comparison', async () => {
  const first = { ...normal, source: 'start.xml' };
  const alias = { ...normal, source: 'alias.xml', areas: [{ ...town, name: '別名町', warning: other.warning }] };
  const gap = { ...normal, source: 'gap.xml', areas: [other] };
  const last = { ...normal, source: 'end.xml' };
  const files = [], revoked = [];
  let blob;
  const { get, compare, lastRequest } = await openArchive([first, alias, revision, gap, last], {
    files, urls: {
      createObjectURL(value) { blob = value; return 'blob:local'; },
      revokeObjectURL(url) { revoked.push(url); },
    },
  });
  const issue = get('volcano-issue'), from = get('volcano-compare-from');
  issue.selectedIndex = 4;
  issue.onchange();
  from.selectedIndex = 1;
  from.onchange();
  const reply = report => ({ ...report, volcano: sample.volcano, municipality: report.areas[0] });
  await compare([reply(last), reply(first)]);
  const previous = lastRequest();
  const save = get('volcano-between-save'), filter = get('volcano-between-filter');
  const note = get('volcano-between-note');
  const stale = save.onclick;
  save.onclick();
  const all = JSON.parse(await blob.text());
  assert.equal(all.earlier.source, first.source);
  assert.equal(all.selected.position, 5);
  assert.equal(all.areaCode, town.code);
  assert.deepEqual(all.matchingArchiveEntries.map(row => row.coverage), ['town', 'source', 'other']);
  assert.equal(all.matchingArchiveEntries[1].municipality, null);
  assert.equal(all.matchingArchiveEntries[2].municipality, null);
  filter.selectedIndex = filter.children.findIndex(row => row.value === 'differentGroups');
  filter.onchange();
  assert.equal(note.textContent, '');
  save.onclick();
  assert.match(note.textContent, /both endpoints and 1 matching record[.]$/);
  const filtered = JSON.parse(await blob.text());
  assert.equal(filtered.filter, 'differentGroups');
  assert.equal(filtered.interveningCount, 3);
  assert.deepEqual(filtered.matchingArchiveEntries, all.matchingArchiveEntries.slice(0, 1));
  assert.equal(filtered.matchingArchiveEntries[0].municipality.name, '別名町');
  assert.equal(filtered.matchingArchiveEntries[0].sourceSha256, sample.sourceSha256);
  assert.equal(files[1], 'daiboju-volcano-' + town.code + '-1-5-differentGroups.json');
  assert.deepEqual(revoked, ['blob:local', 'blob:local']);
  filter.selectedIndex = -1;
  filter.onchange();
  assert.equal(save.disabled, true);
  save.onclick();
  filter.selectedIndex = 0;
  filter.onchange();
  from.onchange();
  stale();
  assert.equal(files.length, 2);
  assert.equal(lastRequest(), previous);
  assert.equal(note.textContent, '');
  assert.equal(save.disabled, true);
});

test('a missing digest blocks only downloads that include the damaged index entry', async () => {
  const last = { ...normal, source: 'last.xml' };
  const middle = { ...normal, source: 'middle.xml' };
  const files = [];
  const { get, compare } = await openArchive([normal, { ...revision, sourceSha256: '' }, middle, last], {
    files, urls: { createObjectURL() { return 'blob:local'; }, revokeObjectURL() {} },
  });
  const issue = get('volcano-issue'), from = get('volcano-compare-from');
  issue.selectedIndex = 3;
  issue.onchange();
  from.selectedIndex = 1;
  from.onchange();
  const reply = report => ({ ...report, volcano: sample.volcano, municipality: town });
  await compare([reply(last), reply(normal)]);
  const save = get('volcano-between-save'), filter = get('volcano-between-filter');
  save.onclick();
  assert.deepEqual(files, []);
  assert.match(get('volcano-between-note').textContent, /Could not save/);
  filter.selectedIndex = filter.children.findIndex(row => row.value === 'town');
  filter.onchange();
  save.onclick();
  assert.equal(files.length, 1);
  assert.match(get('volcano-between-note').textContent, /1 matching record[.]$/);
});

test('checks interval bytes locally and forgets stale reads across filters, files and endpoint changes', async () => {
  const last = { ...normal, source: 'last.xml' };
  const middle = { ...normal, source: 'middle.xml' };
  let blob;
  const { get, compare, lastRequest } = await openArchive([normal, revision, middle, last], {
    files: [], urls: { createObjectURL(value) { blob = value; return 'blob:local'; }, revokeObjectURL() {} },
  });
  const issue = get('volcano-issue'), from = get('volcano-compare-from');
  issue.selectedIndex = 3;
  issue.onchange();
  from.selectedIndex = 1;
  from.onchange();
  const reply = report => ({ ...report, volcano: sample.volcano, municipality: town });
  await compare([reply(last), reply(normal)]);
  const previous = lastRequest();
  const picker = get('volcano-between-file'), check = get('volcano-between-check');
  const filter = get('volcano-between-filter');
  const select = value => {
    filter.selectedIndex = filter.children.findIndex(option => option.value === value);
    filter.onchange();
  };
  const read = file => {
    picker.files = [file];
    picker.value = 'private-name.json';
    return picker.onchange();
  };
  get('volcano-between-save').onclick();
  await read(blob);
  assert.equal(picker.value, '');
  assert.match(check.textContent, /Exact match/);
  const changed = new Blob([(await blob.text()).replace('middle', 'diddle')]);
  assert.equal(changed.size, blob.size);
  await read(changed);
  assert.match(check.textContent, /Different/);
  let opened = false;
  await read({ size: blob.size + 1, arrayBuffer() { opened = true; } });
  assert.equal(opened, false);
  assert.match(check.textContent, /Different/);
  await read({ size: blob.size, async arrayBuffer() { throw Error('private'); } });
  assert.match(check.textContent, /^Cannot check/);
  assert.doesNotMatch(check.textContent, /private/);
  let release;
  const slow = () => read({ size: blob.size, arrayBuffer: () => new Promise(done => { release = done; }) });
  const first = slow();
  await read(changed);
  release(await blob.arrayBuffer());
  await first;
  assert.match(check.textContent, /Different/);
  const second = slow();
  select('other');
  assert.equal(picker.disabled, true);
  select('all');
  release(await blob.arrayBuffer());
  await second;
  assert.equal(check.textContent, '');
  const third = slow();
  from.onchange();
  release(await blob.arrayBuffer());
  await third;
  assert.equal(check.textContent, '');
  assert.equal(picker.disabled, true);
  assert.equal(picker.onchange, null);
  assert.equal(lastRequest(), previous);
});
