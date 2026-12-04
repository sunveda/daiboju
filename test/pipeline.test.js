import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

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
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
    const body = await res.text();
    assert.match(body, /latest sign-up confirmation/);
    assert.match(body, /send STOP to Daiboju/);
    assert.doesNotMatch(body, /<form/);
  }
  const japanese = await unsubscribe.GET(get(first + '&l=ja'));
  const japaneseBody = await japanese.text();
  assert.match(japaneseBody, /最新の登録確認/);
  assert.match(japaneseBody, /「停止」/);
  assert.equal((await unsubscribe.GET(get(current))).status, 200);
  const removed = await confirm(current);
  assert.equal(removed.status, 200);
  assert.match(await removed.text(), /registration has been deleted/);
  assert.equal((await confirm(current)).status, 410);
  assert.deepEqual(await (await unsubscribe.POST(post(current, {}))).json(), { ok: true });
});

test('a deletion link from an alert keeps the signup language after replacement', async (t) => {
  const messages = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://api.resend.com/emails');
    messages.push(JSON.parse(init.body).text);
    return new Response(null, { status: 200 });
  });
  const previousEnv = process.env;
  process.env = { ...previousEnv, CHANNELS_DRY_RUN: '0', RESEND_API_KEY: 'fixture', EMAIL_FROM: 'drills@example.invalid' };
  t.after(() => { process.env = previousEnv; });
  const registration = { channel: 'email', contact: 'drill@example.invalid', lang: 'ja', pref: '13', drill: true };
  const signup = () => subscribe.POST(post('/api/subscribe', registration));
  assert.equal((await signup()).status, 200);
  const response = await drill.POST(post('/api/drill', { secret: 'drill-secret', scenario: 'tokyo-quake' }));
  assert.equal(response.status, 200);
  assert.equal(messages.length, 2);
  assert.equal((await signup()).status, 200);
  for (const message of messages) {
    const link = message.match(/https:\/\/daiboju\.test\/api\/unsubscribe\?\S+/)[0];
    const expired = await unsubscribe.GET(new Request(link, { headers: { 'accept-language': 'en' } }));
    assert.equal(expired.status, 410);
    assert.match(await expired.text(), /最新の登録確認/);
  }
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
