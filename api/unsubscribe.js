// Delete everything stored about a subscriber. One tap, no login.
//   GET  ?id=&t=  → confirmation page only. Never deletes, because email/SMS link scanners
//                  and previewers prefetch links and would otherwise unsubscribe people silently.
//   POST ?id=&t=  → deletes. The confirm button submits a form (HTML response);
//                  fetch() callers get JSON.
import { html, json } from './_lib/http.js';
import { deleteSubscriber, getSubscriber, unsubToken } from './_lib/subscribers.js';
import { safeEqual } from './_lib/crypto.js';

function params(request) {
  const url = new URL(request.url);
  const id = url.searchParams.get('id') || '';
  const t = url.searchParams.get('t') || '';
  return { id, t, valid: Boolean(id) && safeEqual(t, unsubToken(id)) };
}

const page = (body, status = 200) => html(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Daiboju</title>
<body style="font:18px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem">
<h1>Daiboju</h1>${body}</body></html>`, status);

const INVALID = '<p>This link is not valid or was already used.<br><span lang="ja">このリンクは無効か、すでに使用されています。</span></p>';

const INACTIVE = '<p>This link belongs to an inactive registration. If you signed up again, use the deletion link from your latest sign-up confirmation. On LINE, send STOP to Daiboju.<br><span lang="ja">このリンクの登録はすでに無効です。再登録した場合は、最新の登録確認にある削除リンクを使用してください。LINE の場合は Daiboju に「停止」と送信してください。</span></p>';

export async function GET(request) {
  const { id, t, valid } = params(request);
  if (!valid) return page(INVALID, 400);
  if (!await getSubscriber(id)) return page(INACTIVE, 410);
  return page(`<p>Stop alerts and delete your data?<br><span lang="ja">通知を止めて、データを削除しますか？</span></p>
<form method="post" action="?id=${encodeURIComponent(id)}&amp;t=${encodeURIComponent(t)}">
<button type="submit" style="font:inherit;font-weight:700;padding:.8rem 1.2rem;border:0;border-radius:10px;background:#b42f1a;color:#fff;cursor:pointer">Delete my data · <span lang="ja">削除する</span></button>
</form>`);
}

export async function POST(request) {
  const { id, valid } = params(request);
  const wantsHtml = (request.headers.get('content-type') || '').includes('application/x-www-form-urlencoded');
  if (!valid) return wantsHtml ? page(INVALID, 400) : json({ ok: false }, 400);
  const deleted = await deleteSubscriber(id);
  if (wantsHtml && !deleted) return page(INACTIVE, 410);
  if (wantsHtml) return page('<p>This alert registration has been deleted.<br><span lang="ja">この通知登録のデータを削除しました。</span></p>');
  return json({ ok: true }, 200);
}

// CORS preflight for the pages hosted at sunveda.tech/app/daiboju (headers come from server.mjs).
export function OPTIONS() {
  return new Response(null, { status: 204 });
}
