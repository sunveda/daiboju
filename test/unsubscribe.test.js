import test from 'node:test';
import assert from 'node:assert/strict';
import { GET, POST } from '../api/unsubscribe.js';
import { getSubscriber, unsubToken, upsertSubscriber } from '../api/_lib/subscribers.js';
import { unsubscribeText } from '../api/_lib/unsubscribe-text.js';
import { LANGUAGES } from '../api/_lib/templates.js';
import { _memoryStore } from '../api/_lib/store.js';

test('each registered language survives a link preview, confirmed deletion and receipt', async () => {
  assert.deepEqual(Object.keys(unsubscribeText).sort(), Object.keys(LANGUAGES).sort());
  for (const [lang, words] of Object.entries(unsubscribeText)) {
    const { id } = await upsertSubscriber({
      ch: 'email',
      contact: lang + '@example.invalid',
      lang,
      pref: '13',
      drill: true,
    });
    const url = 'https://example.invalid/api/unsubscribe?id=' + id + '&t=' + unsubToken(id);
    const confirm = await GET(new Request(url, { headers: { 'accept-language': 'de-DE,en;q=0.3' } }));
    assert.equal(confirm.status, 200);
    assert.equal(confirm.headers.get('cache-control'), 'private, no-store');
    assert.equal(confirm.headers.get('referrer-policy'), 'no-referrer');
    const body = await confirm.text();
    assert.ok(body.includes(words.ask) && body.includes(words.remove));
    assert.ok(body.includes('<html lang="' + (lang === 'zh' ? 'zh-Hans' : lang) + '">'));
    assert.ok(await getSubscriber(id));
    const action = /<form method="post" action="([^"]+)"/.exec(body)[1].replaceAll('&amp;', '&');
    const confirmationUrl = new URL(action, url);
    const submit = new Request(confirmationUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'accept-language': 'en' },
    });
    const receipt = await POST(submit);
    assert.equal(receipt.status, 200);
    assert.ok((await receipt.text()).includes(words.done));
    assert.equal(await getSubscriber(id), null);
    const reopened = await GET(new Request(confirmationUrl));
    assert.equal(reopened.status, 410);
    const staleSubmit = await POST(submit);
    assert.equal(staleSubmit.status, 410);
    assert.ok((await staleSubmit.text()).includes(words.inactive));
    const again = await reopened.text();
    assert.ok(again.includes(words.inactive));
    assert.ok(!again.includes('<form'));
  }
});

test('invalid links respect browser preferences and JSON callers retain their response shape', async () => {
  const url = 'https://example.invalid/api/unsubscribe?id=missing&t=invalid&l=constructor';
  const headers = { 'accept-language': 'ko;q=0, fr-FR, pt-BR;q=0.3, es-MX;q=0.9' };
  const invalid = await GET(new Request(url, { headers }));
  assert.equal(invalid.status, 400);
  assert.ok((await invalid.text()).includes(unsubscribeText.es.invalid));
  const result = await POST(new Request(url, { method: 'POST', headers }));
  assert.equal(result.status, 400);
  assert.deepEqual(await result.json(), { ok: false });
});

test('an unavailable store yields a retryable status before and after confirmation', async (t) => {
  const id = 'fixture',
    url = 'https://example.invalid/api/unsubscribe?l=vi&id=' + id + '&t=' + unsubToken(id);
  t.mock.method(_memoryStore, 'get', async () => {
    throw new Error('synthetic outage');
  });
  const get = await GET(new Request(url));
  assert.equal(get.status, 503);
  assert.ok((await get.text()).includes(unsubscribeText.vi.retry));
  const post = await POST(
    new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    }),
  );
  assert.equal(post.status, 503);
  assert.ok((await post.text()).includes(unsubscribeText.vi.retry));
});

test('an outage offers a localized link that rechecks registration without deleting it', async (t) => {
  for (const [lang, words] of Object.entries(unsubscribeText)) {
    const { id } = await upsertSubscriber({
      ch: 'email', contact: 'retry-' + lang + '@example.invalid', lang, pref: '13', drill: true,
    });
    const url = new URL('https://example.invalid/api/unsubscribe');
    url.search = new URLSearchParams({ id, t: unsubToken(id), l: lang });
    const failure = t.mock.method(_memoryStore, 'get', async () => { throw new Error('synthetic outage'); });
    const responses = [
      await GET(new Request(url)),
      await POST(new Request(url, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      })),
    ];
    failure.mock.restore();
    for (const response of responses) {
      assert.equal(response.status, 503);
      const body = await response.text();
      assert.ok(!body.includes('<form'));
      const link = /<a href="([^"]+)">([^<]+)<\/a>/.exec(body);
      assert.ok(link, 'Expected a link to check registration again');
      assert.equal(link[2], words.checkAgain);
      const target = new URL(link[1].replaceAll('&amp;', '&'), url);
      assert.equal(target.href, url.href);
      const recovered = await GET(new Request(target));
      assert.equal(recovered.status, 200);
      assert.ok((await recovered.text()).includes(words.ask));
      assert.ok(await getSubscriber(id));
    }
  }
});
