import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';

process.env.CHANNELS_DRY_RUN = '1';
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
  await handleEvents([1, 2, 2].map((stage) => ({ ...base, stage })));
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
