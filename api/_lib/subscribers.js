// A subscriber is the minimum needed to warn someone:
//   { id, ch, c (encrypted contact), lang, pref, drill, t }
// No name, no address, no location history, no account.
import { store } from './store.js';
import { decrypt, encrypt, keyedHash, randomId } from './crypto.js';

// Web Push subscriptions are identified by their endpoint (the keys and expiry can be re-serialised).
const contactKey = (ch, contact) => {
  if (ch !== 'webpush') return String(contact);
  try { return (typeof contact === 'string' ? JSON.parse(contact) : contact).endpoint || String(contact); } catch { return String(contact); }
};
const rotationKey = (id) => `push-rotation:${id}`;
const lookupKey = (ch, contact) => `lookup:${ch}:${keyedHash('lookup', `${ch}:${contactKey(ch, contact)}`)}`;

export async function upsertSubscriber({ ch, contact, lang, pref, drill = false }) {
  const s = store();
  const lk = lookupKey(ch, contact);
  const sub = {
    id: randomId(), ch, c: encrypt(typeof contact === 'string' ? contact : JSON.stringify(contact)),
    lk, lang, pref, drill: Boolean(drill), t: Date.now(),
  };
  for (;;) {
    const previousId = await s.get(lk);
    const checks = [[lk, previousId]];
    const changes = [];
    if (previousId) {
      const raw = await s.get(`sub:${previousId}`);
      checks.push([`sub:${previousId}`, raw]);
      const previous = raw && JSON.parse(raw);
      if (previous && (!previous.lk || previous.lk === lk)) {
        changes.push(['SREM', `area:${previous.pref}`, previousId], ['DEL', `sub:${previousId}`]);
        if (previous.ch === 'webpush') changes.push(['DEL', rotationKey(previousId)]);
      }
    }
    changes.push(['DEL', `renew:${lk}`], ['SET', `sub:${sub.id}`, JSON.stringify(sub)],
      ['SET', lk, sub.id], ['SADD', `area:${pref}`, sub.id]);
    if (await s.commitIfCurrent(checks, changes)) return sub;
  }
}

export async function getDeletionRecord(id) {
  const raw = await store().get(`sub:${id}`);
  return raw ? JSON.parse(raw) : null;
}

export async function getSubscriber(id) {
  const record = await getDeletionRecord(id);
  return record?.c ? record : null;
}

export async function findSubscriber(ch, contact) {
  const lk = lookupKey(ch, contact);
  const id = await store().get(lk);
  const sub = id && await getSubscriber(id);
  return sub && (!sub.lk || sub.lk === lk) ? sub : null;
}

const renewalSeconds = 30 * 24 * 3600;

export async function deleteSubscriber(id, { renewable = false, deliveredContact } = {}) {
  const s = store();
  const key = `sub:${id}`;
  for (;;) {
    const raw = await s.get(key);
    if (!raw) return false;
    const sub = JSON.parse(raw);
    // An in-flight delivery can report an old endpoint gone after the browser rotated it.
    if (renewable && (!sub.c || (deliveredContact && sub.c !== deliveredContact))) return false;
    const checks = [[key, raw]];
    const changes = [['SREM', `area:${sub.pref}`, id]];
    if (sub.ch === 'webpush') changes.push(['DEL', rotationKey(id)]);
    const owner = sub.lk && await s.get(sub.lk);
    if (sub.lk) checks.push([sub.lk, owner]);
    if (renewable && sub.lk && owner === id) {
      const pending = { id, lk: sub.lk, ch: sub.ch, lang: sub.lang, pref: sub.pref, drill: sub.drill };
      changes.push(['SET', key, JSON.stringify(pending), 'EX', renewalSeconds],
        ['SET', sub.lk, id, 'EX', renewalSeconds]);
    } else {
      changes.push(['DEL', key]);
      if (sub.lk && owner === id) changes.push(['DEL', sub.lk], ['DEL', `renew:${sub.lk}`]);
    }
    if (await s.commitIfCurrent(checks, changes)) return true;
  }
}

// Keep the sign-up deletion link across rotations, including an expiry before renewal.
// Older expiry notes lack the ID needed to honor a deletion and require a fresh opt-in.
export async function renewPush(oldEndpoint, contact) {
  const s = store();
  const from = lookupKey('webpush', { endpoint: oldEndpoint });
  const to = lookupKey('webpush', contact);
  const noteKey = `renew:${from}`;
  for (;;) {
    const id = await s.get(from);
    const key = id && `sub:${id}`;
    const raw = key && await s.get(key);
    if (!raw) {
      if (await s.get(from) !== id) continue;
      // The first response may have been lost after this exact subscription was installed.
      const active = await findSubscriber('webpush', contact);
      if (active && await s.get(rotationKey(active.id)) === from) {
        const installed = JSON.parse(contactOf(active));
        if (installed.keys.p256dh === contact.keys.p256dh && installed.keys.auth === contact.keys.auth) return 200;
      }
      return 410;
    }
    const previous = JSON.parse(raw);
    if (previous.lk !== from || previous.ch !== 'webpush') {
      if (await s.get(from) !== id) continue;
      return 410;
    }
    const checks = [[from, id], [key, raw]];
    if (to !== from) {
      if (await s.get(to) !== null || await s.get(`renew:${to}`) !== null) {
        if (await s.get(from) !== id || await s.get(key) !== raw) continue;
        return 409;
      }
      checks.push([to, null], [`renew:${to}`, null]);
    }
    const sub = { id, ch: 'webpush', c: encrypt(JSON.stringify(contact)), lk: to,
      lang: previous.lang, pref: previous.pref, drill: previous.drill, t: previous.t ?? Date.now() };
    const changes = [['DEL', noteKey]];
    if (to !== from) {
      changes.push(['DEL', from], ['SET', rotationKey(id), from, 'EX', renewalSeconds]);
    }
    changes.push(['SET', `sub:${sub.id}`, JSON.stringify(sub)], ['SET', to, sub.id],
      ['SADD', `area:${sub.pref}`, sub.id]);
    if (await s.commitIfCurrent(checks, changes)) return 200;
  }
}

export async function subscribersIn(prefCode, { drill = false } = {}) {
  const ids = await store().smembers(`area:${prefCode}`);
  const subs = (await Promise.all(ids.map(getSubscriber))).filter(Boolean);
  // Drills go only to people who signed up for drills, so real users are never spammed.
  return drill ? subs.filter((x) => x.drill) : subs;
}

export const contactOf = (sub) => decrypt(sub.c);

export const unsubToken = (id) => keyedHash('unsub', id);
