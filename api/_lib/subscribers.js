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
const lookupKey = (ch, contact) => `lookup:${ch}:${keyedHash('lookup', `${ch}:${contactKey(ch, contact)}`)}`;

function registration({ ch, contact, lang, pref, drill }) {
  return {
    id: randomId(),
    ch,
    c: encrypt(typeof contact === 'string' ? contact : JSON.stringify(contact)),
    lk: lookupKey(ch, contact),
    lang,
    pref,
    drill: Boolean(drill),
    t: Date.now(),
  };
}

function insert(sub) {
  return [
    ['SET', `sub:${sub.id}`, JSON.stringify(sub)],
    ['SET', sub.lk, sub.id],
    ['SADD', `area:${sub.pref}`, sub.id],
    ['DEL', `renew:${sub.lk}`],
  ];
}

function remove(sub, { keepLookup = false } = {}) {
  return [
    ['SREM', `area:${sub.pref}`, sub.id],
    ['DEL', `sub:${sub.id}`],
    ...(sub.lk && !keepLookup ? [['DEL', sub.lk]] : []),
  ];
}

export async function upsertSubscriber(input) {
  const s = store();
  const sub = registration(input);
  // A concurrent signup can change both the id and prefecture. Re-read before replacing it.
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = await s.get(sub.lk);
    const current = id ? await getSubscriber(id) : null;
    const writes = [...(current ? remove(current) : []), ...insert(sub)];
    if (await s.writeIf([[sub.lk, id]], writes)) return sub;
  }
  throw new Error('Registration changed repeatedly during signup');
}

export async function getSubscriber(id) {
  const raw = await store().get(`sub:${id}`);
  return raw ? JSON.parse(raw) : null;
}

export async function findSubscriber(ch, contact) {
  const id = await store().get(lookupKey(ch, contact));
  return id ? getSubscriber(id) : null;
}

const preferences = ({ lang, pref, drill }) => JSON.stringify({ lang, pref, drill });

// Only an expired address leaves a renewal note, never an explicit unsubscribe.
export async function deleteSubscriber(id, { renewable = false } = {}) {
  const s = store();
  const key = `sub:${id}`;
  const raw = await s.get(key);
  if (!raw) return false;
  const sub = JSON.parse(raw);
  const checks = [[key, raw]];
  const writes = remove(sub);
  if (sub.lk) {
    checks.push([sub.lk, id]);
    const note = `renew:${sub.lk}`;
    writes.push(renewable
      ? ['SET', note, preferences(sub), 30 * 24 * 3600]
      : ['DEL', note]);
  }
  if (await s.writeIf(checks, writes)) return true;
  // Earlier concurrent signups could leave an orphan in the old area. Its owner
  // can still erase that exact record without touching the new lookup or note.
  if (!sub.lk) return false;
  const owner = await s.get(sub.lk);
  if (owner === id) return false;
  return s.writeIf([[key, raw], [sub.lk, owner]], remove(sub, { keepLookup: true }));
}

// Consume either a live registration or its single-use expiry note in the same
// operation that creates the replacement. Never transfer preferences over another signup.
export async function renewPush(endpoint, contact) {
  const s = store();
  const lk = lookupKey('webpush', { endpoint });
  const note = `renew:${lk}`;
  const id = await s.get(lk);
  const live = id ? await getSubscriber(id) : null;
  const raw = live ? null : await s.get(note);
  if (!live && !raw) return 'gone';
  const { lang, pref, drill } = live || JSON.parse(raw);
  const sub = registration({ ch: 'webpush', contact, lang, pref, drill });
  const destination = sub.lk === lk ? [] : [[sub.lk, null]];
  if (live && await s.writeIf([[lk, id], ...destination], [...remove(live), ...insert(sub)])) {
    return 'renewed';
  }
  // Delivery may have marked the source expired after the read above. Only
  // accept a matching note while there is no newer signup for this endpoint.
  const expected = live ? preferences(live) : raw;
  if (await s.writeIf([[lk, null], [note, expected], ...destination], [['DEL', note], ...insert(sub)])) {
    return 'renewed';
  }
  // Do not tell the service worker to clear its local registration on a conflict.
  return (await s.get(lk)) || (await s.get(note)) ? 'conflict' : 'gone';
}

export async function subscribersIn(prefCode, { drill = false } = {}) {
  const ids = await store().smembers(`area:${prefCode}`);
  const subs = (await Promise.all(ids.map(getSubscriber))).filter(Boolean);
  // Drills go only to people who signed up for drills, so real users are never spammed.
  return drill ? subs.filter((x) => x.drill) : subs;
}

export const contactOf = (sub) => decrypt(sub.c);

export const unsubToken = (id) => keyedHash('unsub', id);
