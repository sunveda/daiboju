import { keyedHash, safeEqual } from './crypto.js';

// Only established browser push services may receive an on-demand test.
export function testablePushEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    if (url.href !== endpoint || url.protocol !== 'https:' || url.port ||
        url.username || url.password || url.hash || url.pathname.length < 2) return false;
    if (url.hostname === 'fcm.googleapis.com') return /^\/(?:wp|fcm\/send)\/.+/.test(url.pathname);
    if (url.hostname === 'updates.push.services.mozilla.com') return /^\/(?:wpush|push)\/.+/.test(url.pathname);
    return url.hostname.endsWith('.push.apple.com');
  } catch {
    return false;
  }
}

const signature = (id, expires) => keyedHash('push-test', id + ':' + expires);

export function pushTestToken(id) {
  const expires = Date.now() + 15 * 60_000;
  return expires + '.' + signature(id, expires);
}

export function validPushTestToken(id, token) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{16}$/.test(id) || typeof token !== 'string') return false;
  const match = /^(\d{13})\.([0-9a-f]{32})$/.exec(token);
  return Boolean(match && Number(match[1]) > Date.now() && safeEqual(match[2], signature(id, match[1])));
}
