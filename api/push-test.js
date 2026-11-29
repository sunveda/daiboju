// Send a fixed drill message to the browser belonging to a recent registration.
import { send } from './_lib/channels.js';
import { safeEqual, keyedHash } from './_lib/crypto.js';
import { json, readJson } from './_lib/http.js';
import { pushTestToken, testablePushEndpoint } from './_lib/push-test.js';
import { store } from './_lib/store.js';
import { contactOf, deleteSubscriber, getSubscriber } from './_lib/subscribers.js';
import { ui } from './_lib/templates.js';
import { signupText } from '../public/signup-text.js';

export async function POST(request) {
  const { id, token } = (await readJson(request)) ?? {};
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{16}$/.test(id) ||
      typeof token !== 'string' || !safeEqual(token, pushTestToken(id))) return json({ error: 'Unavailable' }, 403);
  const sub = await getSubscriber(id);
  if (sub?.ch !== 'webpush' || sub.drill !== true || !Number.isFinite(sub.t) || Date.now() >= sub.t + 15 * 60_000)
    return json({ error: 'Registration unavailable' }, 410);
  const contact = contactOf(sub);
  const { endpoint } = JSON.parse(contact);
  if (!testablePushEndpoint(endpoint)) return json({ error: 'Unsupported push service' }, 422);
  const key = 'rl:push-test:' + keyedHash('push-test-endpoint', endpoint);
  if (!await store().set(key, '1', { nx: true, ex: 60 })) return json({ error: 'Try again later' }, 429);
  // A deletion, new sign-up or rotation may have occurred while taking the cooldown.
  const current = await getSubscriber(id);
  if (current?.c !== sub.c || !current.drill) return json({ error: 'Registration changed' }, 410);
  const result = await send('webpush', contact, {
    title: ui('drill', sub.lang) + 'Daiboju',
    text: signupText[sub.lang].pushMessage,
    tag: 'setup-test',
    url: './?drill=1',
  });
  if (result.status === 'sent') return json({ status: 'accepted' }, 202);
  if (result.status === 'simulated') return json({ status: 'simulated' });
  if (result.status === 'gone') {
    await deleteSubscriber(id, { renewable: true, deliveredContact: sub.c });
    return json({ error: 'Subscription expired' }, 410);
  }
  return json({ error: 'Delivery unavailable' }, 503);
}

export function OPTIONS() {
  return new Response(null, { status: 204 });
}
