import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { send } from '../api/_lib/channels.js';
import { _memoryStore } from '../api/_lib/store.js';
import { TEMPLATE_LANGS, ui, stage1Text } from '../api/_lib/templates.js';
import { GET as config } from '../api/config.js';
import { POST as subscribe } from '../api/subscribe.js';
import { handleEvents } from '../api/_lib/pipeline.js';

const first = 'HX' + 'a'.repeat(32);
const second = 'HX' + 'b'.repeat(32);
const recipient = '+819000000000';
const baseUrl = 'https://daiboju.example';
function signup(lang, drill = true) {
  return subscribe(new Request(baseUrl + '/api/subscribe', { method: 'POST',
    body: JSON.stringify({ channel: 'whatsapp', contact: recipient, lang, pref: '13', drill }),
  }));
}

beforeEach(() => {
  for (const lang of TEMPLATE_LANGS) for (const stage of [1, 2]) {
    delete process.env[`TWILIO_WHATSAPP_STAGE${stage}_${lang.toUpperCase()}`];
  }
  Object.assign(process.env, { TWILIO_ACCOUNT_SID: 'ACtest', TWILIO_AUTH_TOKEN: 'offline',
    TWILIO_SMS_FROM: '+810000000000', TWILIO_WHATSAPP_FROM: '+810000000001',
    TWILIO_WHATSAPP_STAGE1_JA: first, TWILIO_WHATSAPP_STAGE2_JA: second,
    CHANNELS_DRY_RUN: '0', SIGNUP_OPEN: '1' });
  for (const key of ['GEMINI_API_KEY', 'UPSTASH_REDIS_REST_URL', 'KV_REST_API_URL', 'DATA_KEY', 'VERCEL_ENV']) delete process.env[key];
  _memoryStore._reset();
});

test('both alert stages use the selected Japanese templates and scoped links in a real pipeline drill', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://api.twilio.com/2010-04-01/Accounts/ACtest/Messages.json');
    requests.push(Object.fromEntries(init.body));
    return new Response('{}', { status: 201 });
  });
  const sub = await (await signup('ja')).json();
  assert.ok(sub.id);
  const event = { id: 'wapp-test', hazard: 'earthquake', source: 'drill', drill: true,
    areas: [{ prefCode: '13', scale: 55 }], facts: {} };
  const report = await handleEvents([1, 2].map(stage => ({ ...event, stage })), { baseUrl, publicUrl:baseUrl });
  assert.deepEqual(report.deliveries.map(d => d.status), ['sent', 'sent']);
  assert.deepEqual(requests.map(r => r.ContentSid), [first, second]);
  const stop = baseUrl + '/api/unsubscribe?id=' + sub.id + '&t=' + sub.unsubToken;
  for (const row of requests) {
    assert.equal(row.To, 'whatsapp:' + recipient);
    assert.equal(row.From, 'whatsapp:+810000000001');
    assert.equal(row.Body, undefined);
  }
  assert.deepEqual(JSON.parse(requests[0].ContentVariables), { 1: ui('drill','ja') + stage1Text('earthquake','ja'), 2: stop });
  const next = JSON.parse(requests[1].ContentVariables);
  assert.ok(next[1].startsWith(ui('drill', 'ja')));
  assert.equal(next[2], baseUrl + '/go?e=wapp-test&p=13&l=ja&h=earthquake');
  assert.equal(next[3], stop);
});

test('sign-up requires two configured templates for its selected language and exposes only language codes', async () => {
  process.env.TWILIO_WHATSAPP_STAGE1_EN = first;
  process.env.TWILIO_WHATSAPP_STAGE2_EN = 'malformed';
  const cfg = await config().json();
  assert.equal(cfg.channels.whatsapp, true);
  assert.deepEqual(cfg.whatsappLanguages, ['ja']);
  assert.ok(!JSON.stringify(cfg).includes(first));
  assert.equal((await signup('en')).status, 400);
  assert.equal((await signup('ja')).status, 200);
  delete process.env.TWILIO_WHATSAPP_STAGE2_JA;
  assert.equal((await config().json()).channels.whatsapp, false);
  process.env.CHANNELS_DRY_RUN = '1';
  assert.equal((await signup('en')).status, 200);
});

test('a missing template, missing guidance or dry run makes no provider request', async (t) => {
  const provider = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected'); });
  const msg = { lang:'ja', stage:2, text:'test', unsubUrl:baseUrl };
  assert.equal((await send('whatsapp',recipient,msg)).error, 'whatsapp_template_data_missing');
  assert.equal((await send('whatsapp',recipient,{ ...msg, lang:'en' })).error, 'whatsapp_template_unavailable');
  process.env.CHANNELS_DRY_RUN = '1';
  assert.equal((await send('whatsapp',recipient,msg)).status, 'simulated');
  assert.equal(provider.mock.callCount(), 0);
});

test('provider rejection stays an error without a free-form retry, and SMS keeps its own payload', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(Object.fromEntries(init.body));
    return requests.length === 1 ? Response.json({code: 63027, message: recipient}, {status:400}) : new Response('{}', {status:201});
  });
  const msg = { lang: 'ja', stage:1, text:'line\n\t two', unsubUrl:baseUrl };
  assert.deepEqual(await send('whatsapp',recipient,msg), {status:'error', error:'twilio 400 (code 63027)'});
  assert.equal(requests.length, 1);
  assert.equal(JSON.parse(requests[0].ContentVariables)[1], 'line two');
  assert.deepEqual(await send('sms',recipient,msg), {status:'sent'});
  assert.deepEqual(requests[1], {To:recipient,From:'+810000000000',Body:'line\n\t two\nStop: '+baseUrl});
});
