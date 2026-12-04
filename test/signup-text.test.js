import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { LANGUAGES } from '../api/_lib/templates.js';
import { signupLanguage, signupText, tourNavigationHref } from '../public/signup-text.js';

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

test('signup and tour links carry the selected language and drill flag under the hosting directory', () => {
  const base = 'https://example.invalid/app/daiboju/';
  for (const language of Object.keys(LANGUAGES)) {
    for (const drill of [true, false]) {
      const tour = new URL(tourNavigationHref('tour.html', language, drill), base);
      const signup = new URL(tourNavigationHref('./', language, drill), tour);
      assert.equal(tour.pathname, '/app/daiboju/tour.html');
      assert.equal(signup.pathname, '/app/daiboju/');
      for (const url of [tour, signup]) {
        assert.equal(url.searchParams.get('l'), language);
        assert.equal(url.searchParams.get('drill'), drill ? '1' : null);
        assert.equal(signupLanguage([url.searchParams.get('l'), 'en-US']), language);
      }
    }
  }
});
