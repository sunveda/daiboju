// POST { channel, contact, lang, pref, drill? }
//   channel: webpush (contact = PushSubscription JSON) | email | sms | whatsapp (contact = +E.164) | line (no contact)
// For LINE the user is not known yet, so we return a 6-digit code to send to the official account.
import { json, readJson, clientIp } from './_lib/http.js';
import { store } from './_lib/store.js';
import { prefByCode } from './_lib/areas.js';
import { LANGUAGES } from './_lib/templates.js';
import { CHANNELS, validContact } from './_lib/channels.js';
import { upsertSubscriber, unsubToken, renewPush } from './_lib/subscribers.js';
import { pushTestToken, testablePushEndpoint } from './_lib/push-test.js';
import { randomCode } from './_lib/crypto.js';

export const signupOpen = () => process.env.SIGNUP_OPEN === '1';

export async function POST(request) {
  const s = store();
  if ((await s.incr(`rl:sub:${clientIp(request)}`, 3600)) > 30) return json({ error: 'Too many requests' }, 429);

  const body = await readJson(request);
  if (!body) return json({ error: 'Invalid JSON' }, 400);
  const { channel, contact, lang, pref, drill, renews } = body;
  // Browser push renewal: allowed only while a record for the old endpoint exists, so a person
  // who deleted their data is never re-subscribed. The new record replaces the old one.
  if (renews !== undefined) {
    if (channel !== 'webpush' || typeof renews !== 'string' || !validContact('webpush', contact)) return json({ error: 'Invalid renewal' }, 400);
    const status = await renewPush(renews, contact);
    if (status === 410) return json({ error: 'Subscription no longer exists' }, 410);
    if (status === 409) return json({ error: 'Endpoint already registered' }, 409);
    return json({ ok: true, channel, renewed: true });
  }
  if (drill !== undefined && typeof drill !== 'boolean') return json({ error: 'Invalid drill preference' }, 400);
  // Launch gate, enforced here and not only in the page: until SIGNUP_OPEN=1 (set once the
  // privacy policy covers alert contacts) only drill opt-ins are accepted.
  if (!drill && !signupOpen()) return json({ error: 'Sign-up is not open yet' }, 403);

  if (!CHANNELS.includes(channel)) return json({ error: 'Unknown channel' }, 400);
  if (typeof lang !== 'string' || !Object.hasOwn(LANGUAGES, lang)) return json({ error: 'Unsupported language' }, 400);
  if (!prefByCode(pref)) return json({ error: 'Unknown prefecture' }, 400);

  if (channel === 'line') {
    const expiresInSec = 15 * 60;
    const pending = JSON.stringify({ lang, pref: prefByCode(pref).code, drill: Boolean(drill) });
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = randomCode();
      if (await s.set(`pending:${code}`, pending, { ex: expiresInSec, nx: true })) {
        return json({ ok: true, channel, code, lineAddUrl: process.env.LINE_ADD_URL || null, expiresInSec });
      }
    }
    return json({ error: 'Could not reserve a LINE code. Please try again.' }, 503);
  }

  const value = typeof contact === 'string' ? contact.trim() : contact;
  if (!validContact(channel, value)) return json({ error: 'Invalid contact for this channel' }, 400);

  const sub = await upsertSubscriber({ ch: channel, contact: value, lang, pref: prefByCode(pref).code, drill });
  const receipt = { ok: true, channel, id: sub.id, unsubToken: unsubToken(sub.id) };
  if (channel === 'webpush' && sub.drill && testablePushEndpoint(value.endpoint))
    receipt.pushTestToken = pushTestToken(sub.id);
  return json(receipt);
}

// CORS preflight for the pages hosted at sunveda.tech/app/daiboju (headers come from vercel.json).
export function OPTIONS() {
  return new Response(null, { status: 204 });
}
