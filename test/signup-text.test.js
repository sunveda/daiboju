import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { LANGUAGES } from '../api/_lib/templates.js';
import { signupLanguage, signupText, availableSignupLanguages } from '../public/signup-text.js';

test('each offered language has the complete signup catalog and page bindings', () => {
  assert.deepEqual(Object.keys(signupText).sort(), Object.keys(LANGUAGES).sort());
  const expected = Object.keys(signupText.en).sort();
  const page = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  for (const words of Object.values(signupText)) {
    assert.deepEqual(Object.keys(words).sort(), expected);
    for (const text of Object.values(words)) assert.ok(text.trim());
    for (const [, key] of page.matchAll(/data-(?:text|aria)="([a-zA-Z]+)"/g)) assert.ok(words[key], key);
  }
});

test('selects a supported language in browser preference order and respects the service catalog', () => {
  assert.equal(signupLanguage(['fr-FR', 'pt-BR', 'ja']), 'pt');
  assert.equal(signupLanguage(['ZH-Hans-CN']), 'zh');
  assert.equal(signupLanguage(['ja', 'es-MX'], { es: 'Español', en: 'English' }), 'es');
  assert.equal(signupLanguage(['fr']), 'en');
  assert.equal(signupLanguage([], { ko: '한국어' }), 'ko');
});

test('only known, nonempty service languages can be offered on the registration form', () => {
  for (const bad of [undefined, null, [], 'en', { fr: 'Français' }, { ja: ' ', en: {} }]) {
    assert.deepEqual(availableSignupLanguages(bad), {});
  }
  const offered = availableSignupLanguages({ en: false, ja: '日本語', fr: 'Français', ko: '한국어' });
  assert.deepEqual(offered, { ja: '日本語', ko: '한국어' });
  assert.equal(signupLanguage(['en', 'ko-KR'], offered), 'ko');
});

test('each catalog distinguishes simulated delivery, pending codes and unverified confirmations', () => {
  for (const words of Object.values(signupText)) {
    const states = ['saving', 'success', 'unconfirmed', 'drillOn', 'drillOff', 'simulated',
      'unknownDelivery', 'lineStep', 'expired', 'pushFailed'];
    assert.equal(new Set(states.map(key => words[key].trim())).size, states.length);
  }
});
