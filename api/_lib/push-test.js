import { keyedHash } from './crypto.js';

// Only established browser push services may receive an on-demand test.
export function testablePushEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    return url.href === endpoint && url.protocol === 'https:' && !url.port &&
      !url.username && !url.password && !url.hash && url.pathname.length > 1 &&
      (url.hostname.endsWith('.push.apple.com') || (url.hostname === 'fcm.googleapis.com' && /^\/(?:wp|fcm\/send)\/.+/.test(url.pathname)) ||
       (url.hostname === 'updates.push.services.mozilla.com' && /^\/(?:wpush|push)\/.+/.test(url.pathname)));
  } catch {
    return false;
  }
}

export const pushTestToken = (id) => keyedHash('push-test', id);
