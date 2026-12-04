// Delete everything stored about a subscriber. One tap, no login.
//   GET  ?id=&t=  → confirmation page only. Never deletes, because email/SMS link scanners
//                  and previewers prefetch links and would otherwise unsubscribe people silently.
//   POST ?id=&t=  → deletes. The confirm button submits a form (HTML response);
//                  fetch() callers get JSON.
import { html, json } from './_lib/http.js';
import { deleteSubscriber, getSubscriber, unsubToken } from './_lib/subscribers.js';
import { unsubscribeText, deletionLanguage } from './_lib/unsubscribe-text.js';
import { safeEqual } from './_lib/crypto.js';

function params(request) {
  const url = new URL(request.url);
  const id = url.searchParams.get('id') || '';
  const t = url.searchParams.get('t') || '';
  return { id, t, valid: Boolean(id) && safeEqual(t, unsubToken(id)) };
}

function page(lang, body, status = 200) {
  const response = html(`<!doctype html><html lang="${lang === 'zh' ? 'zh-Hans' : lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Daiboju</title>
<body style="font:18px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem">
<h1>Daiboju</h1>${body}</body></html>`, status);
  response.headers.set('Cache-Control', 'private, no-store');
  response.headers.set('Referrer-Policy', 'no-referrer');
  return response;
}

export async function GET(request) {
  const { id, t, valid } = params(request);
  const fallback = deletionLanguage(request);
  if (!valid) return page(fallback, `<p>${unsubscribeText[fallback].invalid}</p>`, 400);
  let sub;
  try {
    sub = await getSubscriber(id);
  } catch {
    return page(fallback, `<p>${unsubscribeText[fallback].retry}</p>`, 503);
  }
  const lang = sub && Object.hasOwn(unsubscribeText, sub.lang) ? sub.lang : fallback;
  const words = unsubscribeText[lang];
  if (!sub) return page(lang, `<p>${words.inactive}</p>`, 410);
  return page(lang, `<p>${words.ask}</p>
<form method="post" action="?id=${encodeURIComponent(id)}&amp;t=${encodeURIComponent(t)}&amp;l=${lang}">
<button type="submit" style="font:inherit;font-weight:700;padding:.8rem 1.2rem;border:0;border-radius:10px;background:#d9381e;color:#fff;cursor:pointer">${words.remove}</button>
</form>`);
}

export async function POST(request) {
  const { id, valid } = params(request);
  const wantsHtml = (request.headers.get('content-type') || '').includes('application/x-www-form-urlencoded');
  const lang = deletionLanguage(request);
  let removed = false;
  if (valid) {
    try {
      removed = await deleteSubscriber(id);
    } catch {
      return wantsHtml ? page(lang, `<p>${unsubscribeText[lang].retry}</p>`, 503) : json({ ok: false }, 503);
    }
  }
  if (wantsHtml) {
    const words = unsubscribeText[lang];
    if (!valid) return page(lang, `<p>${words.invalid}</p>`, 400);
    return page(lang, `<p>${removed ? words.done : words.inactive}</p>`, removed ? 200 : 410);
  }
  return json({ ok: valid }, valid ? 200 : 400);
}

// CORS preflight for the pages hosted at sunveda.tech/app/daiboju (headers come from vercel.json).
export function OPTIONS() {
  return new Response(null, { status: 204 });
}
