import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { send } from '../api/_lib/channels.js';
import { smsSegments } from '../api/_lib/sms-budget.js';

const counter = 'https://counter.example';
const provider = 'https://api.twilio.com/2010-04-01/Accounts/ACtest/Messages.json';
const recipient = '+819000000000';
const message = { title: 'Test', text: 'Test' };

beforeEach(() => {
  Object.assign(process.env, {
    CHANNELS_DRY_RUN: '0', UPSTASH_REDIS_REST_URL: counter, UPSTASH_REDIS_REST_TOKEN: 'fixture',
    TWILIO_ACCOUNT_SID: 'ACtest', TWILIO_AUTH_TOKEN: 'fixture', TWILIO_SMS_FROM: '+18005550100',
  });
  delete process.env.SMS_LIVE_DAILY_SEGMENTS;
  delete process.env.SMS_DRILL_DAILY_SEGMENTS;
});

test('GSM extensions and Unicode character pairs stay together at segment boundaries', () => {
  for (const [body, expected] of [
    ['A'.repeat(160), 1], ['A'.repeat(161), 2], ['^'.repeat(80), 1], ['^'.repeat(153), 3],
    ['日'.repeat(70), 1], ['日'.repeat(71), 2], ['A'.repeat(70) + '日', 2], ['😀'.repeat(67), 3],
    ['€'.repeat(80), 1], ['A'.repeat(305), 2], ['日'.repeat(133), 2],
  ]) assert.equal(smsSegments(body), expected);
  assert.equal(smsSegments('A'.repeat(305), { shortMultipart: true }), 3);
  assert.equal(smsSegments('日'.repeat(133), { shortMultipart: true }), 3);
});

test('concurrent recipients reserve whole messages separately by event mode and UTC day', async (t) => {
  const start = Date.UTC(2026, 10, 30, 23, 59, 59);
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const totals = new Map();
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === provider) {
      bodies.push(init.body.get('Body'));
      return Response.json({});
    }
    assert.equal(url, counter);
    const [cmd, , keys, key, amount, limit] = JSON.parse(init.body);
    assert.equal(cmd, 'EVAL');
    assert.equal(keys, '1');
    const next = (totals.get(key) || 0) + Number(amount);
    if (next > Number(limit)) return Response.json({result: 0});
    totals.set(key, next);
    return Response.json({result: 1});
  });
  process.env.SMS_DRILL_DAILY_SEGMENTS = '5';
  process.env.SMS_LIVE_DAILY_SEGMENTS = '2';
  const msg = { ...message, text: 'A'.repeat(140), url: 'https://example.test/go', unsubUrl: 'https://example.test/stop', drill: true };
  const batch = await Promise.all(Array.from({length: 12}, () => send('sms', recipient, msg)));
  assert.equal(batch.filter(row => row.status === 'sent').length, 2);
  assert.equal(batch.filter(row => row.error === 'sms_daily_segment_limit').length, 10);
  assert.equal(bodies[0], [msg.text, msg.url, 'Stop: ' + msg.unsubUrl].join('\n'));
  assert.equal((await send('sms', recipient, {...message, drill: true})).status, 'sent');
  assert.equal((await send('sms', recipient, {...msg, drill: false})).status, 'sent');
  t.mock.timers.tick(1000);
  assert.equal((await send('sms', recipient, msg)).status, 'sent');
  assert.deepEqual(Object.fromEntries(totals), {
    'sms:segments:drill:2026-11-30': 5, 'sms:segments:live:2026-11-30': 2, 'sms:segments:drill:2026-12-01': 2,
  });
});

test('zero, invalid, and toll-free over-budget messages skip the provider', async (t) => {
  const network = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected request'); });
  for (const value of ['-1', '1.1', ' ', 'NaN', '9007199254740992']) {
    process.env.SMS_LIVE_DAILY_SEGMENTS = value;
    assert.equal((await send('sms', recipient, message)).error, 'sms_budget_invalid');
  }
  process.env.SMS_LIVE_DAILY_SEGMENTS = '0';
  assert.equal((await send('sms', recipient, message)).error, 'sms_daily_segment_limit');
  process.env.SMS_LIVE_DAILY_SEGMENTS = '2';
  assert.equal((await send('sms', '+14155550123', {...message, text:'a'.repeat(305)})).error, 'sms_daily_segment_limit');
  process.env.CHANNELS_DRY_RUN = '1';
  assert.equal((await send('sms', recipient, message)).status, 'simulated');
  assert.equal(network.mock.callCount(), 0);
});

test('counter failures block paid requests and provider failures keep their reservations', async (t) => {
  let used = false;
  let mode = 'http';
  let paidCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url === provider) {
      paidCalls++;
      return Response.json({ code: 21211, message: recipient }, {status: 400});
    }
    assert.equal(url, counter);
    if (mode === 'http') return Response.json({error:'internal detail'}, {status:503});
    if (mode === 'malformed') return Response.json({result:'unknown'});
    if (mode === 'offline') throw Error('counter offline');
    if (used) return Response.json({result:0});
    used = true;
    return Response.json({result:1});
  });
  process.env.SMS_LIVE_DAILY_SEGMENTS = '1';
  for (mode of ['http', 'malformed', 'offline']) {
    assert.equal((await send('sms', recipient, message)).error, 'sms_budget_unavailable');
  }
  mode = 'ok';
  assert.equal((await send('sms', recipient, message)).error, 'twilio 400 (code 21211)');
  assert.equal((await send('sms', recipient, message)).error, 'sms_daily_segment_limit');
  assert.equal(paidCalls, 1);
});

test('an unusually long guidance URL still delivers the original alert within the existing SMS limit', async (t) => {
  const msg = { ...message, url: 'https://example.test/go?e=' + 'a'.repeat(1600) };
  let reserved;
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === counter) {
      reserved = Number(JSON.parse(init.body)[4]);
      return Response.json({result: 1});
    }
    assert.equal(url, provider);
    sent.push(init.body.get('Body'));
    return Response.json({});
  });
  const expected = [msg.text, msg.url].join('\n').slice(0, 1500);
  assert.equal((await send('sms', recipient, msg)).status, 'sent');
  assert.equal(reserved, undefined);
  process.env.SMS_LIVE_DAILY_SEGMENTS = '10';
  assert.equal((await send('sms', recipient, msg)).status, 'sent');
  assert.equal(reserved, 10);
  assert.deepEqual(sent, [expected, expected]);
});
