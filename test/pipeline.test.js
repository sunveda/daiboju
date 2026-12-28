import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';

process.env.CHANNELS_DRY_RUN = '1';
process.env.DATA_KEY = randomBytes(32).toString('base64');
process.env.SIGNUP_OPEN = '1';
process.env.INGEST_SECRET = 'ingest-secret';
process.env.DRILL_SECRET = 'drill-secret';
process.env.BASE_URL = 'https://daiboju.test';
delete process.env.GEMINI_API_KEY;

const { _memoryStore } = await import('../api/_lib/store.js');
const { fromP2P, decideAction } = await import('../api/_lib/hazards.js');
const { tsunamiRegionPrefs, matchPref } = await import('../api/_lib/areas.js');
const { encrypt, decrypt } = await import('../api/_lib/crypto.js');
const { argonGuidance } = await import('../api/_lib/argon.js');
const subscribe = await import('../api/subscribe.js');
const ingest = await import('../api/ingest.js');
const drill = await import('../api/drill.js');
const guidance = await import('../api/guidance.js');
const unsubscribe = await import('../api/unsubscribe.js');
const line = await import('../api/line-webhook.js');

const post = (path, body, headers = {}) => new Request(`https://daiboju.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const get = (path) => new Request(`https://daiboju.test${path}`);

const P2P_QUAKE = (type) => ({
  code: 551, id: `q-${type}`, time: '2026/11/12 18:00:00.000',
  issue: { source: '気象庁', time: '2026/11/12 18:00:00', type },
  earthquake: { time: '2026/11/12 17:58:00', hypocenter: { name: '東京湾', latitude: 35.5, longitude: 139.9, depth: 30, magnitude: 6.8 }, maxScale: 55, domesticTsunami: 'None' },
  points: [
    { pref: '東京都', addr: '東京千代田区', isArea: false, scale: 55 },
    { pref: '埼玉県', addr: 'さいたま市', isArea: false, scale: 30 },
  ],
});

beforeEach(() => _memoryStore._reset());

test('P2P earthquake messages become stage 1 and stage 2 events', () => {
  const [s1] = fromP2P(P2P_QUAKE('ScalePrompt'));
  const [s2] = fromP2P(P2P_QUAKE('DetailScale'));
  assert.equal(s1.stage, 1);
  assert.equal(s2.stage, 2);
  assert.deepEqual(s2.areas.map((a) => a.prefCode), ['13']); // Saitama intensity 3 is below the threshold
  assert.equal(s2.areas[0].intensity, '6-');
  assert.equal(fromP2P({ ...P2P_QUAKE('Destination') }).length, 0);
});

test('tsunami regions map to prefectures and produce act-now + details', () => {
  assert.deepEqual(tsunamiRegionPrefs('千葉県九十九里・外房').map((p) => p.code), ['12']);
  assert.deepEqual(tsunamiRegionPrefs('東京湾内湾').map((p) => p.code).sort(), ['12', '13', '14']);
  const evs = fromP2P({ code: 552, id: 't', cancelled: false, issue: { time: '2026/11/12 18:00:00', type: 'Focus' }, areas: [{ grade: 'Warning', name: '千葉県九十九里・外房' }, { grade: 'Watch', name: '東京湾内湾' }] });
  assert.deepEqual(evs.map((e) => e.stage), [1, 2]);
  assert.equal(evs[0].areas.find((a) => a.prefCode === '12').grade, 'Warning'); // the stronger grade wins
  assert.equal(matchPref('東京').code, '13');
});

test('an Okhotsk coast advisory reaches the Hokkaido subscriber in dry run', async () => {
  for (const pref of ['01', '02']) {
    const result = await subscribe.POST(post('/api/subscribe', {
      channel: 'email', contact: `sample-${pref}@example.com`, lang: 'ja', pref,
    }));
    assert.equal(result.status, 200);
  }
  const bulletin = {
    code: 552, id: 'offline-okhotsk', issue: { time: '2025/07/30 09:40:10' },
    areas: [{ name: 'オホーツク海沿岸', grade: 'Watch' }],
  };
  const auth = { authorization: 'Bearer ingest-secret' };
  const response = await ingest.POST(post('/api/ingest', bulletin, auth));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.events.map(e => [e.stage, e.areas]), [[1, 0], [2, 1]]);
  assert.equal(result.simulated, 1);
  assert.equal(result.sent, 0);
  const event = JSON.parse(await _memoryStore.get('evt:' + result.events[1].id));
  assert.deepEqual(event.areas.map(area => area.prefCode), ['01']);
  const retry = await ingest.POST(post('/api/ingest', bulletin, auth));
  assert.equal((await retry.json()).simulated, 0);
});

test('rules decide the action, never the AI', () => {
  assert.equal(decideAction('tsunami', { grade: 'MajorWarning' }), 'high_ground_now');
  assert.equal(decideAction('tsunami', { grade: 'Watch' }), 'leave_coast');
  assert.equal(decideAction('earthquake', { scale: 60 }), 'check_building');
  assert.equal(decideAction('earthquake', { scale: 45 }), 'stay_alert');
  assert.equal(decideAction('rain', { level: 4 }), 'evacuate_now');
  assert.equal(decideAction('rain', { level: 5 }), 'safest_place_now');
  assert.equal(decideAction('typhoon', { level: 3 }), 'shelter_indoors');
  assert.equal(decideAction('earthquake', { scale: 45, tsunamiRisk: 'Warning' }), 'coast_high_ground');
});

test('earthquake with a tsunami warning never says "stay put"; advisories skip the flee-now alert', () => {
  const q = P2P_QUAKE('DetailScale');
  q.earthquake.domesticTsunami = 'Warning';
  const [e] = fromP2P(q);
  assert.equal(decideAction('earthquake', e.areas[0]), 'coast_high_ground');
});

test('contacts are encrypted at rest', () => {
  const blob = encrypt('+819012345678');
  assert.ok(!blob.includes('9012345678'));
  assert.equal(decrypt(blob), '+819012345678');
});

test('subscribe → real earthquake → both messages in the right language → unsubscribe', async () => {
  const r1 = await subscribe.POST(post('/api/subscribe', { channel: 'email', contact: 'a@example.com', lang: 'vi', pref: '13' }));
  assert.equal(r1.status, 200);
  const { id, unsubToken } = await r1.json();
  await subscribe.POST(post('/api/subscribe', { channel: 'sms', contact: '+819012345678', lang: 'ja', pref: '27' })); // Osaka: must not be alerted

  const auth = { authorization: 'Bearer ingest-secret' };
  assert.equal((await ingest.POST(post('/api/ingest', P2P_QUAKE('ScalePrompt')))).status, 401);
  const a = await (await ingest.POST(post('/api/ingest', P2P_QUAKE('ScalePrompt'), auth))).json();
  assert.equal(a.simulated, 1);
  const b = await (await ingest.POST(post('/api/ingest', P2P_QUAKE('DetailScale'), auth))).json();
  assert.equal(b.simulated, 1);
  const again = await (await ingest.POST(post('/api/ingest', P2P_QUAKE('DetailScale'), auth))).json();
  assert.equal(again.simulated, 0, 'the same message is processed once');

  const g = await (await guidance.GET(get('/api/guidance?e=eq-20261112175800&p=13&l=vi'))).json();
  assert.equal(g.action, 'check_building');
  assert.equal(g.shelterLayer, 'skhb04');
  assert.ok(g.guidance.steps.length >= 2);

  // A link scanner opening the unsubscribe link (GET) must not delete anything.
  const confirm = await unsubscribe.GET(get(`/api/unsubscribe?id=${id}&t=${unsubToken}`));
  assert.equal(confirm.status, 200);
  assert.match(await confirm.text(), /<form method="post"/);
  const { getSubscriber } = await import('../api/_lib/subscribers.js');
  assert.ok(await getSubscriber(id), 'GET only shows a confirmation');
  assert.equal((await unsubscribe.GET(get(`/api/unsubscribe?id=${id}&t=wrong`))).status, 400);

  const u = await unsubscribe.POST(post(`/api/unsubscribe?id=${id}&t=${unsubToken}`, {}));
  assert.equal(u.status, 200);
  const c = await (await ingest.POST(post('/api/ingest', { ...P2P_QUAKE('DetailScale'), id: 'q-new', earthquake: { ...P2P_QUAKE().earthquake, time: '2026/11/12 19:00:00' } }, auth))).json();
  assert.equal(c.simulated, 0, 'deleted subscribers get nothing');
});

test('stale deletion links identify an inactive registration and preserve a newer signup', async () => {
  const registration = { channel: 'email', contact: 'subscriber@example.invalid', lang: 'ja', pref: '13' };
  const signup = async () => (await subscribe.POST(post('/api/subscribe', registration))).json();
  const link = receipt => `/api/unsubscribe?id=${receipt.id}&t=${receipt.unsubToken}`;
  const confirm = path => unsubscribe.POST(post(path, '', { 'content-type': 'application/x-www-form-urlencoded' }));
  const first = link(await signup());
  assert.equal((await unsubscribe.GET(get(first))).status, 200);
  const current = link(await signup());
  assert.notEqual(first, current);
  for (const res of [await unsubscribe.GET(get(first)), await confirm(first)]) {
    assert.equal(res.status, 410);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    const body = await res.text();
    assert.match(body, /latest sign-up confirmation/);
    assert.match(body, /最新の登録確認/);
    assert.match(body, /send STOP to Daiboju/);
    assert.match(body, /「停止」/);
    assert.doesNotMatch(body, /<form/);
  }
  assert.equal((await unsubscribe.GET(get(current))).status, 200);
  const removed = await confirm(current);
  assert.equal(removed.status, 200);
  assert.match(await removed.text(), /registration has been deleted/);
  assert.equal((await confirm(current)).status, 410);
  assert.deepEqual(await (await unsubscribe.POST(post(current, {}))).json(), { ok: true });
});

test('validation rejects bad input', async () => {
  for (const body of [
    { channel: 'fax', contact: 'x', lang: 'en', pref: '13' },
    { channel: 'email', contact: 'not-an-email', lang: 'en', pref: '13' },
    { channel: 'sms', contact: '090-1234', lang: 'en', pref: '13' },
    { channel: 'email', contact: 'a@b.co', lang: 'xx', pref: '13' },
    { channel: 'email', contact: 'a@b.co', lang: 'ne', pref: '13' }, // no full emergency UI yet
    { channel: 'email', contact: 'a@b.co', lang: 'en', pref: '99' },
  ]) assert.equal((await subscribe.POST(post('/api/subscribe', body))).status, 400, JSON.stringify(body));
});

test('drills only reach drill subscribers and are labelled', async () => {
  await subscribe.POST(post('/api/subscribe', { channel: 'email', contact: 'real@example.com', lang: 'en', pref: '13' }));
  await subscribe.POST(post('/api/subscribe', { channel: 'email', contact: 'demo@example.com', lang: 'ko', pref: '13', drill: true }));
  assert.equal((await drill.POST(post('/api/drill', { secret: 'nope', scenario: 'tokyo-quake' }))).status, 401);
  const r = await (await drill.POST(post('/api/drill', { secret: 'drill-secret', scenario: 'tokyo-quake' }))).json();
  assert.equal(r.deliveries.length, 2); // stage 1 + stage 2, to the one drill subscriber
  assert.ok(r.deliveries.every((d) => d.lang === 'ko'));
  assert.ok(r.previews.find((p) => p.stage === 1).text.startsWith('【훈련】'));
  assert.match(r.previews.find((p) => p.stage === 2).link, /&h=earthquake$/, 'links carry the hazard for the outage fallback');
  for (const s of ['chiba-tsunami', 'okinawa-typhoon', 'kumamoto-rain']) {
    const x = await (await drill.POST(post('/api/drill', { secret: 'drill-secret', scenario: s }))).json();
    assert.ok(x.ok && x.previews.length > 0, s);
  }
});

test('Argon: request shape, privacy, and fallback on bad output', async () => {
  process.env.GEMINI_API_KEY = 'test-key';
  const real = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url, body: JSON.parse(init.body) };
    const out = { title: 'Đi lên chỗ cao', summary: 's', steps: ['Đi ngay.', 'Ở lại đó.'], avoid: ['Đừng xem biển.'], sms: 'Lên chỗ cao ngay.' };
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: 'thinking' }, { text: JSON.stringify(out) }] } }] }));
  };
  try {
    const ctx = { event: { id: 'e', hazard: 'tsunami', facts: { kind: 'Tsunami forecast' } }, area: { prefCode: '12', grade: 'Warning' }, pref: { code: '12', en: 'Chiba', ja: '千葉県' }, action: 'high_ground_now', lang: 'vi' };
    const g = await argonGuidance(ctx);
    assert.equal(g.by, 'gemini-4-argon');
    assert.equal(g.title, 'Đi lên chỗ cao');
    assert.match(captured.url, /models\/gemini-4-argon:generateContent$/);
    assert.equal(captured.body.generationConfig.thinkingConfig.thinkingLevel, 'low');
    assert.ok(!JSON.stringify(captured.body).includes('@'), 'no contact data reaches Argon');

    globalThis.fetch = async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"title":"x"}' }] } }] }));
    const f = await argonGuidance(ctx);
    assert.equal(f.by, 'template');
    assert.equal(f.action, 'high_ground_now');
  } finally {
    globalThis.fetch = real;
    delete process.env.GEMINI_API_KEY;
  }
});

test('each stage logs its own delivery outcomes and model attempts using aggregate fields', async (t) => {
  const { handleEvents } = await import('../api/_lib/pipeline.js');
  const records = [];
  t.mock.method(console, 'info', (line) => records.push(JSON.parse(line)));
  const warnings = [];
  t.mock.method(console, 'warn', line => warnings.push(line));
  const base = { id: 'internal-fixture', hazard: 'rain', drill: true, facts: {}, areas: [{ prefCode: '43', level: 4 }] };
  for (const [contact, lang] of [['one@example.test', 'en'], ['two@example.test', 'ja'], ['three@example.test', 'ja']]) {
    await subscribe.POST(post('/api/subscribe', { channel: 'email', contact, lang, pref: '43', drill: true }));
  }
  const priorKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'offline-test';
  t.after(() => {
    if (priorKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = priorKey;
  });
  const output = { title: 'Fixture', argonError: 'extraneous model field', summary: 'Synthetic example', steps: ['One', 'Two'], avoid: [], sms: 'Fixture' };
  const fetchCalls = t.mock.method(globalThis, 'fetch', async (_, options) => {
    const input = JSON.parse(JSON.parse(options.body).contents[0].parts[0].text);
    if (input.LANGUAGE.endsWith('(ja)')) return Response.json({ error: { message: 'fixture-error' } }, { status: 503 });
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(output) }] } }] });
  });
  const report = await handleEvents([1, 2, 2].map((stage) => ({ ...base, stage })));
  const saved = await _memoryStore.get('guide:internal-fixture:43:ja');
  assert.equal(JSON.parse(saved).by, 'template');
  assert.doesNotMatch(JSON.stringify([warnings, saved, report.previews]), /fixture-error|extraneous model field/);
  assert.equal(fetchCalls.mock.callCount(), 2);
  assert.equal(records.length, 3);
  const empty = { attempts: 0, succeeded: 0, failed: 0, templateOnly: 0, totalMs: 0, maxMs: null };
  const key = createHash('sha256').update(base.id).digest('hex');
  for (const record of records) {
    assert.ok(Number.isInteger(record.durationMs) && record.durationMs >= 0);
    assert.equal(record.outcome, 'completed');
  }
  assert.deepEqual(records[0], { durationMs: records[0].durationMs, outcome:'completed', metric: 'alert_stage', eventKey: key, hazard: 'rain', stage: 1, drill: true,
    areas: 1, deliveries: { sent: 0, simulated: 3, gone: 0, error: 0 }, argon: empty });
  const second = records[1];
  assert.equal(second.eventKey, key);
  assert.equal(second.stage, 2);
  assert.deepEqual(second.deliveries, records[0].deliveries);
  assert.equal(second.argon.attempts, 2);
  assert.equal(second.argon.succeeded, 1);
  assert.equal(second.argon.failed, 1);
  assert.equal(second.argon.templateOnly, 0);
  assert.ok(Number.isInteger(second.argon.maxMs) && second.argon.maxMs >= 0);
  assert.ok(second.argon.totalMs >= second.argon.maxMs);
  assert.deepEqual(records[2], { ...records[0], durationMs: records[2].durationMs, stage: 2, areas: 0,
    deliveries: { sent: 0, simulated: 0, gone: 0, error: 0 } });
  delete process.env.GEMINI_API_KEY;
  await handleEvents([{ ...base, id: 'another', stage: 2 }]);
  assert.deepEqual(records[3].argon, { ...empty, templateOnly: 2 });
  assert.doesNotMatch(JSON.stringify(records), /@|internal-fixture|fixture-error|Fixture|unsubscribe/);
});

test('a later region outage logs only this stage’s completed work and propagates the error', async (t) => {
  const { handleEvents } = await import('../api/_lib/pipeline.js');
  const records = [];
  t.mock.method(console, 'info', line => records.push(JSON.parse(line)));
  await subscribe.POST(post('/api/subscribe', {
    channel: 'email', contact: 'driller@example.test', lang: 'ja', pref: '43', drill: true,
  }));
  const originalSet = _memoryStore.set.bind(_memoryStore);
  const failure = new Error('private backend error detail');
  t.mock.method(_memoryStore, 'set', async (key, ...args) => {
    if (key === 's2:incident:44') throw failure;
    return originalSet(key, ...args);
  });
  const base = { id: 'incident', hazard: 'rain', facts: {}, drill: true,
    areas: [{ prefCode: '43', level: 4 }, { prefCode: '44', level: 4 }] };
  await assert.rejects(handleEvents([{ ...base, stage: 1 }, { ...base, stage: 2 }]), err => err === failure);
  assert.equal(records.length, 2);
  assert.equal(records[0].outcome, 'completed');
  assert.equal(records[1].outcome, 'interrupted');
  assert.equal(records[1].areas, null);
  assert.equal(records[1].stage, 2);
  assert.equal(records[1].eventKey, records[0].eventKey);
  assert.deepEqual(records[1].deliveries, { sent: 0, simulated: 1, gone: 0, error: 0 });
  assert.equal(records[1].argon.templateOnly, 1);
  assert.ok(Number.isInteger(records[1].durationMs) && records[1].durationMs >= 0);
  assert.doesNotMatch(JSON.stringify(records), /private backend|driller@/);
});

test('LINE: signature check, code linking, STOP deletes', async () => {
  process.env.LINE_CHANNEL_SECRET = 'line-secret';
  const r = await (await subscribe.POST(post('/api/subscribe', { channel: 'line', lang: 'zh', pref: '47' }))).json();
  assert.match(r.code, /^\d{6}$/);
  const hook = (events) => {
    const body = JSON.stringify({ events });
    const sig = createHmac('sha256', 'line-secret').update(body).digest('base64');
    return line.POST(post('/api/line-webhook', body, { 'x-line-signature': sig }));
  };
  assert.equal((await line.POST(post('/api/line-webhook', '{"events":[]}', { 'x-line-signature': 'bad' }))).status, 401);
  await hook([{ type: 'message', replyToken: 'r', source: { userId: 'U123' }, message: { type: 'text', text: r.code } }]);
  const { findSubscriber } = await import('../api/_lib/subscribers.js');
  const sub = await findSubscriber('line', 'U123');
  assert.equal(sub.lang, 'zh');
  assert.equal(sub.pref, '47');
  await hook([{ type: 'message', replyToken: 'r', source: { userId: 'U123' }, message: { type: 'text', text: 'STOP' } }]);
  assert.equal(await findSubscriber('line', 'U123'), null);
  delete process.env.LINE_CHANNEL_SECRET;
});

test('LINE signup only confirms a code after the store reserves it for the full lifetime', async (t) => {
  const set = _memoryStore.set.bind(_memoryStore);
  let reservations = 0;
  t.mock.method(_memoryStore, 'set', async (key, value, options) => {
    assert.equal(options.nx, true);
    assert.equal(options.ex, 900);
    if (++reservations === 1) return false;
    return set(key, value, options);
  });
  const response = await subscribe.POST(post('/api/subscribe', { channel: 'line', lang: 'ja', pref: '13', drill: true }));
  const receipt = await response.json();
  assert.equal(response.status, 200);
  assert.equal(reservations, 2);
  assert.match(receipt.code, /^\d{6}$/);
  assert.equal(receipt.expiresInSec, 900);
  assert.deepEqual(JSON.parse(await _memoryStore.get('pending:' + receipt.code)), { lang: 'ja', pref: '13', drill: true });
});

test('LINE signup returns a retryable failure when no code could be reserved', async (t) => {
  t.mock.method(_memoryStore, 'set', async () => false);
  const response = await subscribe.POST(post('/api/subscribe', { channel: 'line', lang: 'en', pref: '13', drill: true }));
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.match(body.error, /try again/i);
  assert.equal(body.code, undefined);
});

test('sign-up gate: closed service accepts only drill opt-ins', async () => {
  const config = await import('../api/config.js');
  process.env.SIGNUP_OPEN = '0';
  try {
    const real = await subscribe.POST(post('/api/subscribe', { channel: 'email', contact: 'gate@example.com', lang: 'en', pref: '13' }));
    assert.equal(real.status, 403);
    const drillOnly = await subscribe.POST(post('/api/subscribe', { channel: 'email', contact: 'gate@example.com', lang: 'en', pref: '13', drill: true }));
    assert.equal(drillOnly.status, 200);
    assert.equal((await config.GET().json()).signupOpen, false);
  } finally {
    process.env.SIGNUP_OPEN = '1';
  }
  assert.equal((await config.GET().json()).signupOpen, true);
});

test('push renewal replaces an existing record and never revives a deleted one', async () => {
  const { findSubscriber, deleteSubscriber } = await import('../api/_lib/subscribers.js');
  const pushSub = (n) => ({ endpoint: `https://push.example/${n}`, expirationTime: null, keys: { p256dh: 'p', auth: 'a' } });
  await subscribe.POST(post('/api/subscribe', { channel: 'webpush', contact: pushSub('old'), lang: 'ko', pref: '13' }));
  const old = await findSubscriber('webpush', pushSub('old'));
  assert.ok(old);

  const r = await subscribe.POST(post('/api/subscribe', { channel: 'webpush', contact: pushSub('new'), lang: 'en', pref: '27', renews: 'https://push.example/old' }));
  assert.equal(r.status, 200);
  assert.equal(await findSubscriber('webpush', pushSub('old')), null, 'old record removed');
  const renewed = await findSubscriber('webpush', pushSub('new'));
  assert.equal(renewed.lang, 'ko', 'keeps the stored language, not the one sent');
  assert.equal(renewed.pref, '13');

  await deleteSubscriber(renewed.id); // the person deletes their data
  const again = await subscribe.POST(post('/api/subscribe', { channel: 'webpush', contact: pushSub('newer'), lang: 'ko', pref: '13', renews: 'https://push.example/new' }));
  assert.equal(again.status, 410);
  assert.equal(await findSubscriber('webpush', pushSub('newer')), null);
});

test('a push record that expired can still be renewed; the note holds no contact', async () => {
  const { findSubscriber, deleteSubscriber } = await import('../api/_lib/subscribers.js');
  const pushSub = (n) => ({ endpoint: `https://push.example/${n}`, expirationTime: null, keys: { p256dh: 'p', auth: 'a' } });
  await subscribe.POST(post('/api/subscribe', { channel: 'webpush', contact: pushSub('exp'), lang: 'vi', pref: '27' }));
  const old = await findSubscriber('webpush', pushSub('exp'));
  await deleteSubscriber(old.id, { renewable: true }); // delivery said 410 before the browser renewed
  assert.equal(await findSubscriber('webpush', pushSub('exp')), null);

  const r = await subscribe.POST(post('/api/subscribe', { channel: 'webpush', contact: pushSub('exp2'), lang: 'en', pref: '13', renews: 'https://push.example/exp' }));
  assert.equal(r.status, 200);
  const renewed = await findSubscriber('webpush', pushSub('exp2'));
  assert.equal(renewed.lang, 'vi');
  assert.equal(renewed.pref, '27');
  // The note is single-use.
  const again = await subscribe.POST(post('/api/subscribe', { channel: 'webpush', contact: pushSub('exp3'), lang: 'vi', pref: '27', renews: 'https://push.example/exp' }));
  assert.equal(again.status, 410);
});

test('an earthquake warning and its detailed report share one notification tag', async () => {
  const { notificationTag } = await import('../api/_lib/pipeline.js');
  assert.equal(notificationTag({ id: 'eew-20261112175800' }), notificationTag({ id: 'eq-20261112175800' }));
  // Real P2P data: EEW eventId 20220811005302, detailed report origin time 2022/08/11 00:53:00.
  assert.equal(notificationTag({ id: 'eew-20220811005302' }), notificationTag({ id: 'eq-20220811005300' }));
  assert.notEqual(notificationTag({ id: 'eq-20261112175800' }), notificationTag({ id: 'eq-20261112180500' }));
  assert.equal(notificationTag({ id: 'tsunami-1' }), 'tsunami-1');
});

test('JMA exercise replays both stages in Kanagawa through the protected drill console', async () => {
  const { scenarios } = await drill.GET().json();
  assert.match(scenarios['jma-kanagawa-rain'], /Kanagawa/);
  for (const [contact, lang, pref, optIn] of [
    ['resident@example.com', 'ja', '14', false],
    ['exercise@example.com', 'ko', '14', true],
    ['neighbor@example.com', 'en', '13', true],
  ])
    await subscribe.POST(post('/api/subscribe', { channel: 'email', contact, lang, pref, drill: optIn }));
  const result = await (
    await drill.POST(post('/api/drill', { secret: 'drill-secret', scenario: 'jma-kanagawa-rain' }))
  ).json();
  assert.deepEqual(
    result.events.map((e) => [e.hazard, e.stage, e.drill]),
    [
      ['rain', 1, true],
      ['rain', 2, true],
    ],
  );
  assert.equal(result.events[0].id, result.events[1].id);
  assert.deepEqual(
    result.deliveries.map((d) => [d.lang, d.status]),
    [
      ['ko', 'simulated'],
      ['ko', 'simulated'],
    ],
  );
  const [first, second] = result.previews;
  assert.match(first.text, /^【훈련】/);
  assert.equal(second.action, 'prepare');
  assert.match(second.link, /&h=rain$/);
});

test('JMA sample maps only the verified newly issued, whole-prefecture level 3 state', async () => {
  const { default: sample } = await import('../api/_lib/jma-rain-sample.json', { with: { type: 'json' } });
  const { replayRainSample } = await import('../api/_lib/jma-rain-drill.js');
  const [first, second] = replayRainSample(sample);
  assert.deepEqual(first.areas, [{ prefCode: '14', level: 3 }]);
  assert.deepEqual(second.areas, first.areas);
  assert.equal(first.issuedAt, '2026-02-17T09:25:00+09:00');
  assert.equal(first.facts.warningCode, '03');
  for (const change of [
    (r) => {
      r.infoKindVersion = '1.2_2';
    },
    (r) => {
      r.infoType = '取消';
    },
    (r) => {
      r.warningGroup.type = '気象警報・注意報（市町村等）';
    },
    (r) => {
      r.warningGroup.details[0].fullStatus = '一部';
    },
    (r) => {
      r.warningGroup.details[0].kinds[0].status = '解除';
    },
    (r) => {
      r.warningGroup.details[0].kinds[0].code = '10';
    },
    (r) => {
      r.warningGroup.details[0].areas[0].code = '140010';
    },
  ]) {
    const altered = structuredClone(sample);
    change(altered);
    assert.deepEqual(replayRainSample(altered), []);
  }
  const { ingest: accept } = await import('../api/_lib/ingest.js');
  const skipped = await accept(
    { events: [first, { ...second, drill: false }, { ...first, source: 'other' }] },
    { baseUrl: 'https://daiboju.test' },
  );
  assert.deepEqual(skipped.events, []);
  assert.equal(skipped.simulated, 0);
  const operational = { ...first, id: 'synthetic-operational-control', source: 'test-adapter', drill: false };
  const accepted = await accept({ events: [operational] }, { baseUrl: 'https://daiboju.test' });
  assert.equal(accepted.events.length, 1);
  assert.equal(accepted.events[0].drill, false);

});

test('Hakone municipal exercise previews both stages and never delivers to a prefecture', async () => {
  const scenario = 'jma-hakone-volcano';
  assert.match((await drill.GET().json()).scenarios[scenario], /Preview.*Hakone Town.*level 5/);
  for (const [pref, optIn, contact] of [
    ['14', true, 'kanagawa-drill@example.com'], ['14', false, 'kanagawa@example.com'],
    ['13', true, 'tokyo-drill@example.com'],
  ]) {
    const signup = await subscribe.POST(post('/api/subscribe', { channel: 'email', contact, lang: 'ko', pref, drill: optIn }));
    assert.equal(signup.ok, true);
  }
  assert.equal((await drill.POST(post('/api/drill', { secret: 'incorrect', scenario }))).status, 401);
  const result = await (await drill.POST(post('/api/drill', { secret: 'drill-secret', scenario }))).json();
  assert.deepEqual(result.deliveries, []);
  assert.deepEqual(result.events.map((e) => [e.hazard, e.stage, e.drill, e.areas]), [
    ['volcano', 1, true, 1], ['volcano', 2, true, 1],
  ]);
  assert.equal(result.events[0].id, result.events[1].id);
  assert.deepEqual(result.previews.map(p => [p.stage, p.lang]), [[1, 'en'], [1, 'ja'], [2, 'en'], [2, 'ja']]);
  const [en, ja, nextEn, nextJa] = result.previews;
  assert.match(en.text, /^\[DRILL\].*Hakone Town/);
  assert.match(ja.text, /^【訓練】.*箱根町/);
  assert.match(nextEn.guidance.title, /^\[DRILL\].*Hakone Town/);
  assert.match(nextEn.guidance.sms, /^\[DRILL\].*Hakone Town/);
  assert.match(nextJa.guidance.title, /^【訓練】.*箱根町/);
  assert.match(nextJa.guidance.sms, /^【訓練】.*箱根町/);
  assert.equal(nextEn.action, 'evacuate_now');
  assert.equal(nextEn.by, 'template');
  assert.match(nextEn.guidance.steps[0], /at-risk residential area/);
  const { buildArgonInput } = await import('../api/_lib/argon.js');
  const { buildDrill } = await import('../api/_lib/drills.js');
  const [event] = await buildDrill(scenario);
  const input = buildArgonInput({ event, area: event.areas[0], pref: matchPref('Kanagawa'), action: nextEn.action, lang: 'en' });
  assert.equal(input.AREA.municipality.code, '1438200');
  assert.match(input.AREA.affectedArea.en, /At-risk residential areas/);
  assert.equal(input.DRILL, true);
  const params = new URL(nextEn.link).searchParams;
  const getGuidance = () => guidance.GET(get('/api/guidance?' + params));
  const saved = await (await getGuidance()).json();
  assert.equal(saved.event.drill, true);
  assert.equal(saved.shelterLayer, 'skhb08');
  assert.deepEqual(saved.guidance, nextEn.guidance);
  assert.deepEqual(saved.area.municipality, { code: '1438200', name: '神奈川県箱根町' });
  assert.equal(saved.event.facts.volcano.areaCode, '315');
  await _memoryStore.del(`guide:${saved.event.id}:14:en`);
  const rebuilt = (await (await getGuidance()).json()).guidance;
  assert.deepEqual([rebuilt.title, rebuilt.sms, rebuilt.steps],
    [nextEn.guidance.title, nextEn.guidance.sms, nextEn.guidance.steps]);
  params.set('p', '13');
  assert.equal((await getGuidance()).status, 404);
  params.set('p', '14');
  await _memoryStore.del(`evt:${saved.event.id}`);
  assert.equal((await getGuidance()).status, 404);
});

test('municipal exercise data cannot reach subscribers via normalized live ingest', async () => {
  const { buildDrill } = await import('../api/_lib/drills.js');
  const { ingest: accept } = await import('../api/_lib/ingest.js');
  const events = await buildDrill('jma-hakone-volcano');
  const result = await accept({ events: [
    ...events,
    ...events.map(e => ({ ...e, source: 'example-adapter', drill: false })),
  ] }, { baseUrl: 'https://daiboju.test' });
  assert.deepEqual(result.events, []);
  assert.equal(result.sent + result.simulated, 0);
});

test('a municipal entry does not suppress an independent prefectural alert', async () => {
  const { ingest: accept } = await import('../api/_lib/ingest.js');
  for (const pref of ['13', '14']) {
    const sub = await subscribe.POST(post('/api/subscribe', {
      channel: 'email', contact: `test-${pref}@example.com`, lang: 'en', pref, drill: false,
    }));
    assert.equal(sub.ok, true);
  }
  const result = await accept({ events: [1, 2].map(stage => ({
    id: 'synthetic-mixed', source: 'test-adapter', hazard: 'rain', stage, facts: {},
    areas: [{ prefCode: '14', municipality: { code: '1438200' }, level: 4 },
            { prefCode: '13', level: 3 }],
  })) }, { baseUrl: 'https://daiboju.test' });
  assert.deepEqual(result.events.map(e => e.areas), [1, 1]);
  assert.equal(result.simulated, 2);
  const saved = JSON.parse(await _memoryStore.get('evt:synthetic-mixed'));
  assert.deepEqual(saved.areas, [{ prefCode: '13', level: 3 }]);
  assert.equal(await _memoryStore.get('guide:synthetic-mixed:14:en'), null);
});

test('two console runs at the same instant each receive both Hakone previews', async (t) => {
  t.mock.method(Date, 'now', () => 1780000000000);
  const run = async () => (await drill.POST(post('/api/drill', {
    secret: 'drill-secret', scenario: 'jma-hakone-volcano',
  }))).json();
  const results = await Promise.all([run(), run()]);
  assert.notEqual(results[0].events[0].id, results[1].events[0].id);
  for (const result of results) {
    assert.equal(result.events[0].id, result.events[1].id);
    assert.deepEqual(result.previews.map(p => p.stage), [1, 1, 2, 2]);
  }
});

test('Yokohama landslide replay follows each published update through cancellation', async () => {
  const scenario = 'jma-yokohama-landslide';
  const catalog = await drill.GET().json();
  const bulletins = catalog.bulletins[scenario];
  assert.match(catalog.scenarios[scenario], /Kanagawa landslide/);
  const signup = await subscribe.POST(post('/api/subscribe', {
    channel: 'email', contact: 'landslide-drill@example.com', lang: 'en', pref: '14', drill: true,
  }));
  assert.equal(signup.ok, true);
  const run = (bulletinId, secret = 'drill-secret') =>
    drill.POST(post('/api/drill', { secret, scenario, bulletinId }));
  assert.deepEqual(bulletins.map(b => [b.issuedAt.slice(11, 16), b.previousLevel, b.level]), [
    ['09:22', null, 2], ['09:25', 2, 3], ['09:28', 3, 4], ['09:30', 4, 5],
    ['09:32', 5, 4], ['09:36', 4, 2], ['09:38', 2, null],
  ]);
  assert.equal((await run(undefined)).status, 400);
  assert.equal((await run('unlisted.xml')).status, 400);
  const mismatched = await drill.POST(post('/api/drill', {
    secret: 'drill-secret', scenario: 'jma-kanagawa-rain', bulletinId: bulletins[0].id,
  }));
  assert.equal(mismatched.status, 400);
  assert.deepEqual(await mismatched.json(), { error: 'Choose a bulletin from this exercise' });
  assert.equal((await run(bulletins[1].id, 'wrong')).status, 401);
  const actions = { 3: 'prepare', 4: 'evacuate_now', 5: 'safest_place_now' };
  for (const bulletin of bulletins) {
    const result = await (await run(bulletin.id)).json();
    assert.deepEqual(result.bulletin, bulletin);
    assert.deepEqual(result.deliveries, []);
    if (!actions[bulletin.level]) {
      assert.deepEqual(result.events, []);
      assert.deepEqual(result.previews, []);
      continue;
    }
    assert.deepEqual(result.events.map(e => [e.hazard, e.stage, e.drill]), [
      ['landslide', 1, true], ['landslide', 2, true],
    ]);
    assert.deepEqual(result.previews.map(p => [p.stage, p.lang]), [[1, 'en'], [1, 'ja'], [2, 'en'], [2, 'ja']]);
    const [first, , next] = result.previews;
    assert.match(first.text, /^\[DRILL\].*Northern Yokohama/);
    assert.equal(next.action, actions[bulletin.level]);
    const saved = await (await guidance.GET(get('/api/guidance?' + new URL(next.link).searchParams))).json();
    assert.equal(saved.area.municipality.code, '1410011');
    assert.equal(saved.event.issuedAt, bulletin.issuedAt);
    assert.deepEqual(saved.event.facts.bulletin, bulletin);
    assert.match(saved.guidance.title, /^\[DRILL\].*Northern Yokohama/);
  }
  assert.equal(bulletins.at(-1).status, '解除');
});

test('the same VPWW56 bulletin keeps each selected area’s status and guidance separate', async () => {
  const scenario = 'jma-yokohama-landslide';
  const catalog = await drill.GET().json();
  const groups = catalog.municipalTimelines[scenario];
  assert.equal(groups.flatMap(g => g.areas).length, 35);
  const bulletinId = 'VPWW56_JPTF_170930.xml';
  const run = areaCode => drill.POST(post('/api/drill', {secret:'drill-secret', scenario, bulletinId, areaCode}));
  for (const bad of ['14', '1410019', 1410011, null]) assert.equal((await run(bad)).status, 400);
  for (const [code, name] of [['1432100','寒川町'], ['1436600','開成町']]) {
    const r = await (await run(code)).json();
    assert.deepEqual(r.bulletin.municipality, {code, name});
    assert.equal(r.bulletin.level, 2);
    assert.equal(r.bulletin.status, '継続');
    assert.deepEqual([r.events, r.deliveries, r.previews], [[], [], []]);
  }
  const result = await (await run('1413000')).json();
  assert.deepEqual(result.deliveries, []);
  assert.equal(result.bulletin.municipality.name, '川崎市');
  assert.equal(result.bulletin.level, 5);
  assert.deepEqual(result.events.map(e=>e.stage), [1, 2]);
  const next = result.previews.find(p => p.stage === 2 && p.lang === 'en');
  assert.match(next.guidance.title, /川崎市/);
  const saved = await (await guidance.GET(get('/api/guidance?' + new URL(next.link).searchParams))).json();
  assert.deepEqual(saved.area.municipality, result.bulletin.municipality);
});

test('the protected typhoon forecast uses the selected area and never dispatches a warning', async () => {
  const scenario = 'jma-typhoon-wind-probability';
  const catalog = await drill.GET().json();
  assert.equal(catalog.forecastAreas[scenario].length, 375);
  const tanegashima = catalog.forecastAreas[scenario].find(a => a.code === '460031');
  assert.equal(tanegashima.name, '種子島地方');
  assert.ok(tanegashima.district);
  const run = (args) => drill.POST(post('/api/drill', { secret: 'drill-secret', scenario, ...args }));
  for (const args of [{}, { areaCode: '46' }, { areaCode: 460031 }, { areaCode: '460031', bulletinId: 'unrelated' },
    { scenario: 'okinawa-typhoon', areaCode: '460031' }]) {
    assert.equal((await run(args)).status, 400);
  }
  assert.equal((await run({ areaCode: '460031', secret: 'wrong' })).status, 401);
  const signup = await subscribe.POST(post('/api/subscribe', {
    channel: 'email', contact: 'wind-drill@example.com', lang: 'en', pref: '46', drill: true,
  }));
  assert.equal(signup.ok, true);
  const { forecast, events, deliveries, previews } = await (await run({ areaCode: '460031' })).json();
  assert.deepEqual([events, deliveries, previews], [[], [], []]);
  assert.equal(forecast.storm, 'DAMREY');
  assert.equal(forecast.area.name, '種子島地方');
  assert.deepEqual(forecast.cumulativeHours, [24, 48, 72, 96, 120]);
  assert.deepEqual(forecast.area.cumulative, [0, 93, 99, 99, 99]);
  assert.equal(forecast.intervalHours, 3);
  assert.deepEqual(forecast.area.threeHourly.slice(8, 13), [0, 5, 29, 60, 79]);
  const daito = await (await run({ areaCode: '472000' })).json();
  assert.deepEqual(daito.forecast.area.cumulative, [100, 100, 100, 100, 100]);
  assert.deepEqual(daito.events, []);
});

test('a locally loaded typhoon archive previews only the selected saved report', async () => {
  // Isolate the dev server's startup configuration from the bundled catalog tests.
  const local = await import('../api/drill.js?archive-history-test');
  const scenario = 'jma-local-typhoon-history';
  const run = (args) => local.POST(post('/api/drill', { secret: 'drill-secret', scenario,
    archiveId: windHistory.archiveId, ...args }));
  const area = { code: '460031', cumulative: [0, 93, 99, 99, 99] };
  const rows = [{ source: 'saved.xml', sourceSha256: 'a'.repeat(64), area, serial: '13' },
    { source: 'cancel.xml', sourceSha256: 'b'.repeat(64), infoType: '取消', notice: 'Report metadata only.' }];
  local.configureWindArchive({ areaCode: area.code, pendingDownloads: 1, retryPending: 1,
    oldestRetryAttemptJst: '2020-09-30T12:15:00.000+09:00', reports: rows }, '2020-09-30');
  const { windHistory } = await local.GET().json();
  assert.ok(windHistory.archiveId);
  assert.equal((await local.GET().json()).windHistory.archiveId, windHistory.archiveId);
  assert.equal(windHistory.areaCode, area.code);
  assert.equal(windHistory.pendingDownloads, 1);
  assert.equal(windHistory.retryPending, 1);
  assert.equal(windHistory.oldestRetryAttemptJst, '2020-09-30T12:15:00.000+09:00');
  assert.equal(windHistory.reports.length, 2);
  assert.deepEqual(windHistory.reports.map(r => [r.sourceSha256, r.noticeOnly]),
    [[rows[0].sourceSha256, false], [rows[1].sourceSha256, true]]);
  assert.equal(Object.hasOwn(windHistory.reports[0], 'area'), false);
  assert.equal((await run({ secret: 'wrong', bulletinId: 'saved.xml' })).status, 401);
  for (const args of [{}, { bulletinId: 'other.xml' }, { bulletinId: 'saved.xml', areaCode: '472000' }]) {
    assert.equal((await run(args)).status, 400);
  }
  const issuance = await (await run({ bulletinId: 'saved.xml' })).json();
  assert.equal(issuance.archiveId, windHistory.archiveId);
  assert.deepEqual(issuance.forecast.area, area);
  assert.equal(issuance.forecast.sourceSha256, rows[0].sourceSha256);
  assert.deepEqual(issuance.deliveries, []);
  const cancellation = await (await run({ bulletinId: 'cancel.xml' })).json();
  assert.equal(cancellation.archiveId, windHistory.archiveId);
  assert.equal(cancellation.forecastNotice.infoType, '取消');
  assert.equal(cancellation.forecastNotice.sourceSha256, rows[1].sourceSha256);
  assert.equal(Object.hasOwn(cancellation, 'forecast'), false);
  assert.deepEqual(cancellation.events, []);
});

test('a tab cannot reuse a bulletin URL after reloading a typhoon archive', async () => {
  const local = await import('../api/drill.js?archive-restart');
  const scenario = 'jma-local-typhoon-history';
  const load = async (code) => {
    local.configureWindArchive({ areaCode: code, pendingDownloads: 0,
      reports: [{ source: 'shared.xml', area: { code } }] }, '2020-09-30');
    return (await local.GET().json()).windHistory.archiveId;
  };
  const run = (archiveId, secret = 'drill-secret') => local.POST(post('/api/drill',
    { scenario, archiveId, secret, bulletinId: 'shared.xml' }));
  assert.equal((await run('old')).status, 409);
  const first = await load('460031');
  const second = await load('460031');
  const current = await load('472000');
  assert.notEqual(first, second);
  assert.notEqual(second, current);
  assert.equal((await run(first, 'wrong')).status, 401);
  for (const stale of [undefined, null, first, second, [current]]) {
    const response = await run(stale);
    assert.equal(response.status, 409);
    assert.deepEqual(Object.keys(await response.json()), ['error']);
  }
  const result = await (await run(current)).json();
  assert.equal(result.forecast.area.code, '472000');
  assert.deepEqual(result.deliveries, []);
});

test('municipal heavy-rain previews follow each area through escalation, downgrade and cancellation', async () => {
  const scenario = 'jma-kanagawa-municipal-rain';
  const catalog = await drill.GET().json();
  const groups = catalog.municipalTimelines[scenario];
  assert.equal(new Set(groups.flatMap(g => g.areas.map(a => a.code))).size, 35);
  const signup = await subscribe.POST(post('/api/subscribe', {
    channel: 'email', contact: 'rain-drill@example.com', lang: 'en', pref: '14', drill: true,
  }));
  assert.equal(signup.ok, true);
  const run = (bulletinId, areaCode) =>
    drill.POST(post('/api/drill', { secret: 'drill-secret', scenario, bulletinId, areaCode }));
  const bulletins = catalog.bulletins[scenario];
  assert.deepEqual(bulletins.map(b => [b.previousLevel, b.level]), [
    [null, 2], [2, 3], [3, 4], [4, 5], [5, 4], [4, 3], [3, 2], [2, null],
  ]);
  for (const bulletin of bulletins) {
    const result = await (await run(bulletin.id)).json();
    assert.deepEqual(result.bulletin, bulletin);
    assert.equal(bulletin.municipality.code, '1410011');
    assert.deepEqual(result.deliveries, []);
    if (bulletin.level === null || bulletin.level < 3) {
      assert.deepEqual([result.events, result.previews], [[], []]);
    } else {
      assert.deepEqual(result.events.map(e => [e.hazard, e.stage, e.drill]), [['rain', 1, true], ['rain', 2, true]]);
      assert.deepEqual(result.previews.map(p => [p.stage, p.lang]), [[1, 'en'], [1, 'ja'], [2, 'en'], [2, 'ja']]);
      assert.match(result.previews[0].text, /Northern Yokohama · heavy rain/);
    }
  }
  const escalated = 'VPWW55_JPTF_170928.xml';
  for (const code of ['1421000', '1438300']) {
    const result = await (await run(escalated, code)).json();
    assert.deepEqual([result.bulletin.level, result.bulletin.status], [3, '継続']);
    const followup = result.previews.find(p => p.stage === 2 && p.lang === 'en');
    assert.equal(followup.action, 'prepare');
    const saved = await (await guidance.GET(get('/api/guidance?' + new URL(followup.link).searchParams))).json();
    assert.equal(saved.area.municipality.code, code);
    assert.deepEqual(result.deliveries, []);
  }
  assert.equal(bulletins.at(-1).status, '解除');
  assert.equal((await run('VPWW56_JPTF_170928.xml', '1410011')).status, 400);
  assert.equal((await run(escalated, '14')).status, 400);
});

test('an archived Okinawa rain warning previews the new issuance for Nago only', async () => {
  const menu = await drill.GET().json();
  const items = Object.entries(menu.scenarios).filter(([key]) => key.startsWith('jma-archived-rain-'));
  assert.equal(items.length, 1);
  const [[scenario, label]] = items;
  assert.match(label, /名護市.*4720900.*2026-11-27/);
  for (const optIn of [false, true]) {
    const response = await subscribe.POST(post('/api/subscribe', {
      channel: 'email', contact: `nago-${optIn}@example.com`, lang: 'ja', pref: '47', drill: optIn,
    }));
    assert.equal(response.status, 200);
  }
  const report = await (await drill.POST(post('/api/drill', { secret: 'drill-secret', scenario }))).json();
  assert.deepEqual(report.events.map(e => e.stage), [1, 2]);
  assert.deepEqual(report.deliveries, []);
  assert.ok(report.previews.length);
  for (const p of report.previews) {
    assert.match(p.stage === 1 ? p.text : p.guidance.title, /名護市/);
  }
  const steps = report.previews.find(p => p.stage === 2 && p.lang === 'en');
  const link = new URL(steps.link);
  assert.equal(link.searchParams.get('p'), '47');
  const result = await (await guidance.GET(new Request('https://daiboju.test/api/guidance' + link.search))).json();
  assert.equal(result.event.facts.bulletin.warning, 'レベル３大雨警報');
  assert.equal(result.event.facts.bulletin.issuedAt, '2026-11-27T02:00:00+09:00');
});

test('fixed municipal archives verify the selected issue before replay without accepting an area override', async () => {
  const catalog = await drill.GET().json();
  for (const scenario of ['jma-nago-rain-history', 'jma-nago-landslide-history']) {
    const row = catalog.bulletins[scenario].find(b => b.status === '解除');
    const play = (expectedIssue, extra = {}) => drill.POST(post('/api/drill', {
      secret: 'drill-secret', scenario, bulletinId: row.id, expectedIssue, ...extra,
    }));
    for (const stale of [null, { ...row, sourceSha256: 'wrong' }, { ...row, previousLevel: 0 },
      { ...row, municipality: { ...row.municipality, code: '0000000' } }])
      assert.equal((await play(stale)).status, 412);
    assert.equal((await play(row, { areaCode: row.municipality.code })).status, 400);
    const result = await play(row);
    assert.equal(result.status, 200);
    const reply = await result.json();
    assert.deepEqual(reply.bulletin, row);
    assert.deepEqual(reply.events, []);
    assert.deepEqual(reply.deliveries, []);
  }
});

test('Nago archived history previews new warnings and reports each subsequent status without re-alerting', async () => {
  const scenario = 'jma-nago-rain-history';
  const catalog = await drill.GET().json();
  const bulletins = catalog.bulletins[scenario];
  assert.equal(bulletins.length, 13);
  const play = (selection) => drill.POST(post('/api/drill', { secret: 'drill-secret', scenario, ...selection }));
  assert.equal((await play({})).status, 400);
  assert.equal((await play({ bulletinId: 'unknown' })).status, 400);
  for (const [i, bulletin] of bulletins.entries()) {
    const res = await play({ bulletinId: bulletin.id });
    assert.equal(res.status, 200);
    const result = await res.json();
    assert.deepEqual(result.bulletin, bulletin);
    assert.equal(bulletin.municipality.code, '4720900');
    assert.deepEqual(result.deliveries, []);
    if (i === 0 || i === 4) {
      assert.deepEqual(result.events.map(e => e.stage), [1, 2]);
      assert.ok(result.previews.length > 0);
    } else {
      assert.deepEqual(result.events, []);
      assert.deepEqual(result.previews, []);
    }
  }
  assert.deepEqual([bulletins[11].previousLevel, bulletins[11].level, bulletins[12].level], [4, 2, null]);
});

test('archived Nago landslide history stages only the newly issued level 4 warning', async () => {
  const scenario = 'jma-nago-landslide-history';
  const { bulletins } = await drill.GET().json();
  assert.equal(bulletins[scenario].length, 11);
  for (const bulletin of bulletins[scenario]) {
    const response = await drill.POST(post('/api/drill', { secret: 'drill-secret', scenario, bulletinId: bulletin.id }));
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.deepEqual(result.bulletin, bulletin);
    assert.deepEqual(result.deliveries, []);
    if (bulletin.issuedAt !== '2026-11-27T03:42:00+09:00') {
      assert.deepEqual(result.events, []);
      assert.deepEqual(result.previews, []);
      continue;
    }
    assert.deepEqual(result.events.map(e => [e.hazard, e.stage, e.drill]), [
      ['landslide', 1, true], ['landslide', 2, true],
    ]);
    const steps = result.previews.find(p => p.stage === 2 && p.lang === 'en');
    const saved = await (await guidance.GET(get('/api/guidance' + new URL(steps.link).search))).json();
    assert.equal(saved.area.municipality.code, '4720900');
    assert.equal(saved.event.facts.bulletin.warning, 'レベル４土砂災害危険警報');
  }
});


test('a local archive selector binds the bulletin and its drill stages to the selected municipality', async (t) => {
  const { archivedAreaScenario, SCENARIOS } = await import('../api/_lib/drills.js');
  const scenario = 'test-local-archive-areas';
  const [first, second] = [{code: '4720900', name: '名護市'}, {code: '4720100', name: '那覇市'}];
  const bulletin = {id: 'fixture', sourceSha256: 'fixture', issuedAt: '2026-11-27T12:00:00+09:00',
    warning: 'レベル３大雨警報', status: '発表', level: 3, previousLevel: null};
  const cancelled = {...bulletin, status: '解除', level: null};
  SCENARIOS[scenario] = archivedAreaScenario('Local archive', [
    {areas:[first], bulletins:[bulletin]}, {areas:[second], bulletins:[cancelled]},
  ], 'rain');
  t.after(() => { delete SCENARIOS[scenario]; });
  const catalog = await drill.GET().json();
  assert.equal(catalog.municipalTimelines[scenario].length, 2);
  const selected = { ...bulletin, municipality: first };
  const guarded = expectedIssue => drill.POST(post('/api/drill', {
    secret: 'drill-secret', scenario, areaCode: first.code, bulletinId: 'fixture', expectedIssue,
  }));
  const build = SCENARIOS[scenario].build;
  let builds = 0;
  SCENARIOS[scenario].build = (...args) => { builds++; return build(...args); };
  for (const stale of [null, [], {}, { ...selected, municipality: second },
    { ...selected, municipality: { ...first, name: 'Different' } },
    ...[{ id: 'other' }, { sourceSha256: 'replaced' }, { issuedAt: 'different' }, { previousLevel: 2 },
        { status: '解除' }, { level: 4 }, { code: 'different' }, { warning: 'revised' }]
      .map(change => ({ ...selected, ...change }))]) {
    const reply = await guarded(stale);
    assert.equal(reply.status, 412);
    assert.deepEqual(Object.keys(await reply.json()), ['error']);
  }
  assert.equal(builds, 0);
  const verified = await (await guarded({ ...selected, unrelated: 'ignored' })).json();
  assert.deepEqual(verified.bulletin, selected);
  assert.equal(builds, 1);
  const run = (areaCode, bulletinId = 'fixture') => drill.POST(post('/api/drill', {
    secret:'drill-secret', scenario, areaCode, bulletinId,
  }));
  const issued = await (await run(first.code)).json();
  assert.deepEqual(issued.events.map(e => [e.stage, e.drill]), [[1, true], [2, true]]);
  const link = issued.previews.find(p => p.stage === 2).link;
  const saved = await (await guidance.GET(get('/api/guidance?' + new URL(link).searchParams))).json();
  assert.deepEqual(saved.area.municipality, first);
  const cleared = await (await run(second.code)).json();
  assert.deepEqual(cleared.bulletin.municipality, second);
  assert.deepEqual(cleared.events, []);
  assert.deepEqual(cleared.deliveries, []);
  assert.equal((await run('0000000')).status, 400);
  assert.equal((await run(first.code, 'unknown')).status, 400);
});

test('followed municipal archive refreshes one shared snapshot and only replays a selected saved issue', async (t) => {
  const local = await import('../api/drill.js?municipal-follow-test');
  const path = '/api/drill?follow=municipal';
  assert.equal(local.GET(get(path)).status, 404);
  const { default: ready } = await import('../api/_lib/jma-nago-rain-history.json', { with: { type: 'json' } });
  const row = ready.bulletins[0];
  const cancelled = ready.bulletins.find(b => b.status === '解除');
  const gaps = [{ issuedAt: '2026-11-27T13:00:00+09:00', count: 2 }];
  let history = { municipality: null, bulletins: [], pendingDownloads: 1, unlistedReports: 2,
    omissionTimes: [{ ...gaps[0], sourceUrl: 'private', id: 'unselectable' }] };
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let reads = 0;
  local.configureMunicipalFollow('rain', '4720900', async () => {
    reads++;
    if (!history) throw Error('fixture read failure');
    return { start: '2026-11-27', end: '2026-11-28', history };
  });
  const snapshot = () => local.GET(get(path));
  const { followId } = (await local.GET().json()).municipalFollow;
  assert.ok(followId);
  const replay = (id, secret = 'drill-secret', expectedIssue = id === row.id ? row : cancelled) => local.POST(post('/api/drill', {
    secret, scenario: 'jma-follow-municipality', bulletinId: id, followId, expectedIssue,
  }));
  const both = await Promise.all([snapshot(), snapshot()]);
  for (const response of both) {
    const data = await response.json();
    assert.equal(data.pendingDownloads, 1);
    assert.deepEqual(data.omissionTimes, gaps);
    assert.deepEqual(data.bulletins, []);
  }
  assert.equal(reads, 1);
  assert.equal((await replay(row.id)).status, 400);
  history = { ...ready, bulletins: [row, cancelled], pendingDownloads: 0, unlistedReports: 0 };
  now += 60000;
  const beforeWrongSecret = reads;
  assert.equal((await replay(row.id, 'wrong')).status, 401);
  assert.equal(reads, beforeWrongSecret);
  const fresh = await (await snapshot()).json();
  assert.equal(fresh.followId, followId);
  assert.deepEqual(fresh.bulletins.map(b => b.id), [row.id, cancelled.id]);
  assert.deepEqual(fresh.bulletins.map(b => b.previousLevel), [row.previousLevel, cancelled.previousLevel]);
  const issued = await (await replay(row.id)).json();
  assert.deepEqual(issued.events.map(e => e.stage), [1, 2]);
  assert.equal(issued.bulletin.id, row.id);
  assert.deepEqual(issued.deliveries, []);
  const lifted = await (await replay(cancelled.id)).json();
  assert.deepEqual(lifted.events, []);
  assert.deepEqual(lifted.deliveries, []);
  assert.equal(lifted.bulletin.status, '解除');
  assert.ok(!Object.hasOwn((await local.GET().json()).scenarios, 'jma-follow-municipality'));
  now += 60000;
  history = null;
  assert.equal((await replay(row.id)).status, 503);
  assert.equal((await snapshot()).status, 503);
  now += 60000;
  history = { ...ready, bulletins: [cancelled], pendingDownloads: 0, unlistedReports: 0 };
  assert.equal((await replay(row.id)).status, 400);
  assert.equal((await replay(cancelled.id)).status, 200);
});

test('municipal replay requires the selected snapshot fields before building any drill', async (t) => {
  const local = await import('../api/drill.js?municipal-snapshot-match');
  const { default: history } = await import('../api/_lib/jma-nago-rain-history.json', { with: { type: 'json' } });
  const original = history.bulletins[0];
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let current = original;
  local.configureMunicipalFollow('rain', '4720900', async () => ({
    start: '2026-11-27', end: '2026-11-28', history: { ...history, bulletins: [current] },
  }));
  const snapshot = async () => (await local.GET(get('/api/drill?follow=municipal'))).json();
  const { followId, bulletins: [issue] } = await snapshot();
  const replay = expectedIssue => local.POST(post('/api/drill', {
    secret: 'drill-secret', scenario: 'jma-follow-municipality', bulletinId: issue.id, followId, expectedIssue,
  }));
  const writes = t.mock.method(_memoryStore, 'set', async () => { throw Error('Unexpected drill write'); });
  for (const expected of [undefined, null, [], {}, { ...issue, id: 'other' },
    { ...issue, issuedAt: 'different' }, { ...issue, status: '解除' },
    { ...issue, level: null }, { ...issue, previousLevel: null }]) {
    assert.equal((await replay(expected)).status, 412);
  }
  // Change the archive without advancing the clock beyond the browsing cache.
  current = { ...original, previousLevel: 4 };
  assert.equal((await replay(issue)).status, 412);
  assert.equal(writes.mock.callCount(), 0);
  writes.mock.restore();
  const refreshed = (await snapshot()).bulletins[0];
  const result = await (await replay({ ...refreshed, municipality: { code: '9999999' } })).json();
  assert.equal(result.bulletin.municipality.code, '4720900');
  assert.equal(result.bulletin.previousLevel, 4);
  assert.deepEqual(result.events.map(event => event.stage), [1, 2]);
  assert.deepEqual(result.deliveries, []);
});

for (const hazard of ['rain', 'landslide']) {
  test(`a followed ${hazard} replay rechecks the immediate predecessor before building a drill`, async t => {
    const local = await import(`../api/drill.js?late-neighbor-${hazard}`);
    const { default: history } = await import(`../api/_lib/jma-nago-${hazard}-history.json`, { with: { type: 'json' } });
    const [first, middle, last] = history.bulletins;
    let bulletins = [first, last];
    local.configureMunicipalFollow(hazard, history.municipality.code, async () => ({
      history: { ...history, bulletins }, start: '2026-11-27', end: '2026-11-28',
    }));
    const { followId, bulletins: [prior, expectedIssue] } =
      await (await local.GET(get('/api/drill?follow=municipal'))).json();
    const replay = expectedPrevious => local.POST(post('/api/drill', {
      scenario: 'jma-follow-municipality', secret: 'drill-secret', bulletinId: last.id,
      followId, expectedIssue, expectedPrevious,
    }));
    const writes = t.mock.method(_memoryStore, 'set', async () => { throw Error('Unexpected drill write'); });
    for (const bad of [null, [], {}, { ...prior, id: 'wrong' }, { ...prior, level: 5 },
      { ...prior, issuedAt: last.issuedAt }, { ...prior, status: '解除' }, { ...prior, previousLevel: 99 }])
      assert.equal((await replay(bad)).status, 412);
    bulletins = [first, middle, last];
    assert.equal((await replay(prior)).status, 412);
    bulletins = [last];
    assert.equal((await replay(prior)).status, 412);
    assert.equal(writes.mock.callCount(), 0);
    writes.mock.restore();
    assert.equal((await replay(null)).status, 200);
    bulletins = [first, last];
    assert.equal((await replay(null)).status, 412);
    const current = await replay(prior);
    assert.equal(current.status, 200);
    assert.deepEqual((await current.json()).deliveries, []);
  });

  test(`a fresh ${hazard} replay rejects an ambiguous archive before selecting the first match`, async (t) => {
    const local = await import(`../api/drill.js?municipal-ambiguity-${hazard}`);
    const { default: history } = await import(`../api/_lib/jma-nago-${hazard}-history.json`, { with: { type: 'json' } });
    const [first, next] = history.bulletins;
    let bulletins = [first, next];
    local.configureMunicipalFollow(hazard, history.municipality.code, async () => ({
      history: { ...history, bulletins }, start: '2026-11-27', end: '2026-11-28',
    }));
    const browse = () => local.GET(get('/api/drill?follow=municipal'));
    const { followId, bulletins: [expectedIssue] } = await (await browse()).json();
    const replay = () => local.POST(post('/api/drill', {
      scenario: 'jma-follow-municipality', secret: 'drill-secret', bulletinId: first.id, followId, expectedIssue,
    }));
    const writes = t.mock.method(_memoryStore, 'set', async () => { throw Error('Unexpected drill write'); });
    t.mock.method(console, 'error', () => {});
    const utc = offsetMs => new Date(Date.parse(first.issuedAt) + offsetMs).toISOString();
    // The selected row is unchanged. Another row invalidates the timeline.
    for (const change of [
      { id: first.id }, { id: ' ' }, { id: 7 }, { issuedAt: utc(0) },
      { issuedAt: utc(-1000) }, { issuedAt: '2026-11-27T02:10:00' },
      { issuedAt: '2026-11-31T05:00:00+09:00' }, { issuedAt: 'unknown' },
      { status: 'other' }, { status: ['継続'] }, { status: '発表', level: null },
      { status: '継続', level: '3' }, { status: '発表', level: 1 }, { status: '発表', level: 6 },
      { status: '解除', level: 3 }, { status: '解除', level: undefined },
      { status: '発表警報・注意報はなし', level: null, previousLevel: 2 },
      { status: '危険警報から警報', previousLevel: 3, level: 3 },
      { status: '特別警報から警報', previousLevel: 5, level: 4 },
      { previousLevel: 2.5 }, { previousLevel: '4' }, { previousLevel: 6 },
    ]) {
      bulletins = [first, { ...next, ...change }];
      for (const result of [await replay(), await browse()]) {
        assert.equal(result.status, 503, JSON.stringify(change));
        assert.deepEqual(Object.keys(await result.json()), ['error']);
      }
    }
    assert.equal(writes.mock.callCount(), 0);
    writes.mock.restore();
    // Accept every supported downgrade, including reports without a prior level.
    for (const [status, previousLevel, level] of [
      ['警報から注意報', 3, 2], ['危険警報から警報', 4, 3], ['危険警報から注意報', 4, 2],
      ['特別警報から警報', 5, 3], ['特別警報から危険警報', 5, 4],
      ['特別警報から危険警報', null, 4], ['解除', 2, null], ['発表警報・注意報はなし', null, null],
    ]) {
      const issue = { ...next, status, previousLevel, level };
      bulletins = [first, issue];
      const response = await local.POST(post('/api/drill', {
        scenario: 'jma-follow-municipality', secret: 'drill-secret', bulletinId: issue.id,
        followId, expectedIssue: issue,
      }));
      assert.equal(response.status, 200, status);
      const result = await response.json();
      assert.deepEqual(result.events, []);
      assert.deepEqual(result.deliveries, []);
    }
    // A valid later instant can fall on the preceding UTC date.
    bulletins = [first, { ...next, issuedAt: utc(60000) }];
    const restored = await replay();
    assert.equal(restored.status, 200);
    assert.deepEqual((await restored.json()).deliveries, []);
    assert.equal((await (await browse()).json()).bulletins.length, 2);
  });
}

test('municipal replay verifies a fresh selection even while an older browsing read is pending', async (t) => {
  const local = await import('../api/drill.js?municipal-replay-freshness');
  const { default: history } = await import('../api/_lib/jma-nago-rain-history.json', { with: { type: 'json' } });
  const original = history.bulletins[0];
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const snapshot = async () => local.GET(get('/api/drill?follow=municipal'));
  const result = bulletins => ({ history: { ...history, bulletins }, start: '2026-11-27', end: '2026-11-28' });
  const slowBrowse = Promise.withResolvers();
  const slowCheck = Promise.withResolvers();
  let reads = 0;
  local.configureMunicipalFollow('rain', '4720900', async () => {
    reads++;
    if (reads === 2) return slowBrowse.promise;
    if (reads === 3) return slowCheck.promise;
    if (reads === 4) throw Error('fixture archive unavailable');
    return result([original]);
  });
  const { followId, bulletins: [expectedIssue] } = await (await snapshot()).json();
  const replay = () => local.POST(post('/api/drill', {
    secret: 'drill-secret', scenario: 'jma-follow-municipality', bulletinId: original.id, followId, expectedIssue,
  }));
  now += 5001;
  const browsing = snapshot();
  const first = replay();
  const second = replay();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 3);
  slowCheck.resolve(result([]));
  assert.equal((await first).status, 400);
  assert.equal((await second).status, 400);
  slowBrowse.resolve(result([original]));
  assert.deepEqual((await (await browsing).json()).bulletins, []);
  assert.deepEqual((await (await snapshot()).json()).bulletins, []);
  assert.equal(reads, 3);
  assert.equal((await replay()).status, 503);
  assert.equal((await snapshot()).status, 503);
  assert.equal((await replay()).status, 200);
  assert.equal((await snapshot()).status, 200);
  assert.equal(reads, 5);
});

test('a superseded archive read cannot return a bulletin after a failed replay check', async () => {
  const local = await import('../api/drill.js?municipal-pending-failure');
  const { default: history } = await import('../api/_lib/jma-nago-rain-history.json', { with: { type: 'json' } });
  const pending = Promise.withResolvers();
  let reads = 0;
  local.configureMunicipalFollow('rain', '4720900', async () => {
    if (++reads === 1) return pending.promise;
    throw Error('fixture archive unavailable');
  });
  const { followId } = (await local.GET().json()).municipalFollow;
  const browse = () => local.GET(get('/api/drill?follow=municipal'));
  const first = browse();
  const second = browse();
  const expectedIssue = history.bulletins[0];
  const response = await local.POST(post('/api/drill', {
    secret: 'drill-secret', scenario: 'jma-follow-municipality', bulletinId: expectedIssue.id, followId, expectedIssue,
  }));
  assert.equal(response.status, 503);
  pending.resolve({ history, start: '2026-11-27', end: '2026-11-28' });
  for (const reply of await Promise.all([first, second, browse()])) assert.equal(reply.status, 503);
  assert.equal(reads, 2);
});

test('a municipal browse expires if the reader changes during the read', async () => {
  const local = await import('../api/drill.js?municipal-browse-reader');
  const { default: history } = await import('../api/_lib/jma-nago-rain-history.json', { with: { type: 'json' } });
  const result = { history, start: '2026-11-27', end: '2026-11-28' };
  local.configureMunicipalFollow('rain', '4720900', async () => {
    local.configureMunicipalFollow('rain', '4720900', async () => result);
    return result;
  });
  const browse = () => local.GET(get('/api/drill?follow=municipal'));
  const expired = await browse();
  assert.equal(expired.status, 409);
  assert.equal((await expired.json()).bulletins, undefined);
  const current = (await local.GET().json()).municipalFollow;
  assert.equal((await (await browse()).json()).followId, current.followId);
});

test('a stale municipal tab cannot replay a shared source under a different reader', async () => {
  const local = await import('../api/drill.js?municipal-reconfigured');
  const { default: history } = await import('../api/_lib/jma-nago-rain-history.json', { with: { type: 'json' } });
  const bulletinId = history.bulletins[0].id;
  const replay = followId => local.POST(post('/api/drill', {
    secret: 'drill-secret', scenario: 'jma-follow-municipality', bulletinId, followId,
    expectedIssue: history.bulletins[0],
  }));
  const catalog = async () => (await local.GET().json()).municipalFollow;
  const snapshot = { history, start: '2026-11-27', end: '2026-11-28' };
  let reads = 0;
  const install = () => local.configureMunicipalFollow('rain', '4720900', async () => {
    reads++;
    return snapshot;
  });
  install();
  const first = await catalog();
  install();
  const second = await catalog();
  assert.notEqual(first.followId, second.followId);
  for (const stale of [undefined, '', first.followId]) assert.equal((await replay(stale)).status, 409);
  assert.equal(reads, 0);
  assert.equal((await replay(second.followId)).status, 200);
  assert.equal(reads, 1);

  local.configureMunicipalFollow('rain', '4720900', async () => {
    install();
    return snapshot;
  });
  assert.equal((await replay((await catalog()).followId)).status, 409);
  local.configureMunicipalFollow('rain', '0000000', async () => snapshot);
  assert.equal((await replay((await catalog()).followId)).status, 503);
});

test('a failed metrics write cannot stop the next alert stage or replace a processing error', async (t) => {
  const { handleEvents } = await import('../api/_lib/pipeline.js');
  t.mock.method(console, 'info', () => { throw new Error('log unavailable'); });
  const event = { id: 'log-outage', hazard: 'rain', facts: {}, drill: true, areas: [{ prefCode: '43', level: 4 }] };
  const result = await handleEvents([1, 2].map(stage => ({ ...event, stage })));
  assert.deepEqual(result.events.map(row => row.stage), [1, 2]);
  const failure = new Error('storage failure');
  t.mock.method(_memoryStore, 'set', async () => { throw failure; });
  await assert.rejects(handleEvents([{ ...event, stage: 1 }]), err => err === failure);
});

test('volcano archive binds the report and municipality to a single local load without delivery', async () => {
  const local = await import('../api/drill.js?volcano-archive-test');
  const { default: sample } = await import('./fixtures/jma/kusatsu-shirane.json', { with: { type: 'json' } });
  const scenario = 'jma-local-volcano-history';
  const selection = { secret: 'drill-secret', scenario, bulletinId: 'report.xml', areaCode: '1042600' };
  const request = (extra = {}) => local.POST(post('/api/drill', { ...selection, ...extra }));
  assert.equal((await local.GET().json()).volcanoHistory, undefined);
  assert.equal((await request()).status, 409);
  const snapshot = { volcanoCode: '350', start: '2020-07-31', end: '2020-07-31',
    pendingDownloads: 3, retryPending: 1, oldestRetryAttemptJst: null, reports: [
      { ...sample, source: selection.bulletinId, infoType: '発表' },
      { source: 'correct.xml', infoType: '訂正', issuedAt: sample.issuedAt, sourceSha256: 'b'.repeat(64),
        municipalities: [], projectionNote: 'Source only.' },
    ] };
  local.configureVolcanoArchive(snapshot);
  const { volcanoHistory } = await local.GET().json();
  assert.ok(volcanoHistory.archiveId);
  assert.equal(volcanoHistory.retryPending, 1);
  const [normal, revision] = volcanoHistory.reports;
  assert.deepEqual(normal.areas, sample.municipalities.map(({ code, name, warning, response }) =>
    ({ code, name, hasWarning: !!warning, hasResponse: !!response })));
  assert.equal(normal.municipalities, undefined);
  assert.equal(normal.volcano, undefined);
  assert.deepEqual(revision.areas, []);
  selection.archiveId = volcanoHistory.archiveId;
  assert.equal((await request({ secret: 'wrong' })).status, 401);
  for (const args of [{ bulletinId: 'unknown' }, { areaCode: '1438200' }, { areaCode: undefined },
    { bulletinId: 'correct.xml' }]) assert.equal((await request(args)).status, 400);
  for (const area of sample.municipalities) {
    const result = await (await request({ areaCode: area.code })).json();
    assert.equal(result.archiveId, selection.archiveId);
    assert.deepEqual(result.volcanoBulletin.municipality, area);
    assert.deepEqual(result.volcanoBulletin.volcano, sample.volcano);
    assert.equal(result.volcanoBulletin.municipalities, undefined);
    for (const list of ['previews', 'deliveries', 'events']) assert.deepEqual(result[list], []);
  }
  const meta = await (await request({ bulletinId: revision.source, areaCode: undefined })).json();
  assert.equal(meta.volcanoBulletin.projectionNote, 'Source only.');
  assert.equal(meta.volcanoBulletin.municipality, undefined);
  assert.deepEqual(meta.deliveries, []);
  local.configureVolcanoArchive(snapshot);
  assert.equal((await request()).status, 409);
});

test('the local reader preserves distinct issue times in the same millisecond', async () => {
  const local = await import('../api/drill.js?municipal-precision');
  const { default: history } = await import('../api/_lib/jma-nago-rain-history.json', { with: { type: 'json' } });
  const [first, second] = history.bulletins;
  const bulletins = [
    { ...first, issuedAt: '2026-11-26T17:00:00.999998Z' },
    { ...second, issuedAt: '2026-11-27T02:00:00.999999+09:00' },
  ];
  local.configureMunicipalFollow('rain', history.municipality.code, async () => ({
    history: { ...history, bulletins }, start: '2026-11-27', end: '2026-11-28',
  }));
  const response = await local.GET(get('/api/drill?follow=municipal'));
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data.bulletins.map(row => row.issuedAt), bulletins.map(row => row.issuedAt));
});

test('municipal replay plans agree with individual dry runs for both Nago histories', async () => {
  for (const hazard of ['rain', 'landslide']) {
    const local = await import('../api/drill.js?plan-' + hazard);
    const { default: source } = await import('../api/_lib/jma-nago-' + hazard + '-history.json', { with: { type: 'json' } });
    const history = { ...source, pendingDownloads: 0, unlistedReports: 0 };
    local.configureMunicipalFollow(hazard, history.municipality.code, async () =>
      ({ start: '2026-11-27', end: '2026-11-28', history }));
    const { followId, bulletins, replayPlan } = await (await local.GET(get('/api/drill?follow=municipal'))).json();
    assert.equal(replayPlan.length, history.bulletins.length);
    assert.equal(replayPlan.filter(row => row.stages.length).length, hazard === 'rain' ? 2 : 1);
    for (const [i, row] of bulletins.entries()) {
      const res = await local.POST(post('/api/drill', {
        scenario: 'jma-follow-municipality', secret: 'drill-secret', followId, bulletinId: row.id,
        expectedIssue: row, expectedPrevious: bulletins[i - 1] ?? null,
      }));
      assert.equal(res.status, 200);
      const { events, deliveries } = await res.json();
      assert.deepEqual(replayPlan[i], { id: row.id, stages: events.map(event => event.stage) });
      assert.deepEqual(deliveries, []);
    }
  }
});
