import { test } from 'node:test';
import assert from 'node:assert/strict';
import { confirmsSignup, lineCodeExpiresAt, pushTestOutcome } from '../public/signup-confirmation.js';

test('a LINE confirmation has a six-digit code for the requested channel', () => {
  const receipt = { ok: true, channel: 'line', code: '012345' };
  assert.equal(confirmsSignup(receipt, 'line'), true);
  for (const code of [undefined, 123456, '12345', '1234567', 'ABCDEF']) {
    assert.equal(confirmsSignup({ ...receipt, code }, 'line'), false);
  }
  assert.equal(confirmsSignup(receipt, 'email'), false);
});

test('a completed signup has both deletion fields for the requested channel', () => {
  for (const channel of ['email', 'sms', 'whatsapp', 'webpush']) {
    const receipt = { ok: true, channel, id: 'fixture-id', unsubToken: 'fixture-token' };
    assert.equal(confirmsSignup(receipt, channel), true);
    const incompleteReceipts = [
      null, {}, { ...receipt, ok: false }, { ...receipt, channel: 'line' },
      { ...receipt, id: '' }, { ...receipt, unsubToken: ' ' }, { ...receipt, unsubToken: 7 },
    ];
    for (const incomplete of incompleteReceipts) {
      assert.equal(confirmsSignup(incomplete, channel), false);
    }
  }
});

test('LINE code lifetime starts at the request and is bounded by the pending record TTL', () => {
  const start = 10_000;
  assert.equal(lineCodeExpiresAt({}, start), 910_000);
  assert.equal(lineCodeExpiresAt({ expiresInSec: 900 }, start), 910_000);
  assert.equal(lineCodeExpiresAt({ expiresInSec: 60 }, start), 70_000);
  assert.equal(lineCodeExpiresAt({ expiresInSec: 901 }, start), 910_000);
  for (const expiresInSec of [0, -1, null, '900', 0.5]) {
    assert.equal(lineCodeExpiresAt({ expiresInSec }, start), start);
  }
});

test('a browser test distinguishes a retired receipt from a temporary failure', () => {
  for (const status of [403, 410]) {
    assert.equal(pushTestOutcome(status, null), 'pushTestUnavailable');
  }
  assert.equal(pushTestOutcome(429, null), 'limited');
  assert.equal(pushTestOutcome(503, null), 'pushFailed');
});

test('a browser test confirms only a matching status and delivery result', () => {
  assert.equal(pushTestOutcome(202, { status: 'accepted' }), 'pushAccepted');
  assert.equal(pushTestOutcome(200, { status: 'simulated' }), 'pushSimulated');
  assert.equal(pushTestOutcome(200, { status: 'accepted' }), 'pushFailed');
  assert.equal(pushTestOutcome(202, { status: 'simulated' }), 'pushFailed');
  assert.equal(pushTestOutcome(202, null), 'pushFailed');
});
