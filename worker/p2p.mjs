// P2P地震情報 feed: real-time WebSocket, with JSON-history polling while the socket is down.
// Calls onMessage(msg) once per message id for codes 551 (earthquake), 552 (tsunami), 556 (EEW).
// Node 22+, no dependencies. Used by server.mjs (Cloud Run) and listener.mjs (standalone).
const WS_URL = process.env.P2P_WS_URL || 'wss://api.p2pquake.net/v2/ws';
const HISTORY_URL = process.env.P2P_HISTORY_URL || 'https://api.p2pquake.net/v2/history?codes=551&codes=552&codes=556&limit=20';
const CODES = new Set([551, 552, 556]);

// BasicData.time is the provider's receipt time. Comparing its normalized fields
// needs neither the host clock nor a conversion to the host time zone.
function receiptTime(msg) {
  const parts = /^(\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?$/.exec(msg.time);
  return parts ? parts[1] + '.' + (parts[2] || '').padEnd(3, '0') : '';
}

export function startP2P(onMessage) {
  const state = { connected: false, lastMessageAt: 0, seen: new Set() };

  let historyReady = false;
  let polling = false;
  let boundary;

  function remember(id) {
    state.seen.add(id);
    if (state.seen.size > 5000) state.seen.delete(state.seen.values().next().value);
  }

  function handle(msg, live = false) {
    if (!msg || !CODES.has(msg.code) || !msg.id || state.seen.has(msg.id)) return;
    if (live && !historyReady) {
      const time = receiptTime(msg);
      if (!boundary || time >= boundary.time) boundary = { id: msg.id, time };
    }
    remember(msg.id);
    Promise.resolve(onMessage(msg)).catch((err) => console.error(`[p2p] handler failed for ${msg.id}: ${err.message}`));
  }

  function connect(delay = 1000) {
    const ws = new WebSocket(WS_URL);
    ws.addEventListener('open', () => {
      state.connected = true;
      delay = 1000;
      console.log(`[p2p] connected ${WS_URL}`);
    });
    ws.addEventListener('message', (e) => {
      state.lastMessageAt = Date.now();
      try {
        handle(JSON.parse(e.data), true);
      } catch {
        /* ignore non-JSON frames */
      }
    });
    ws.addEventListener('close', () => {
      state.connected = false;
      const next = Math.min(delay * 2, 30000);
      console.warn(`[p2p] closed, reconnecting in ${next} ms`);
      setTimeout(() => connect(next), next);
    });
    ws.addEventListener('error', () => console.warn('[p2p] socket error'));
  }

  async function poll() {
    if (polling) return;
    polling = true;
    try {
      const response = await fetch(HISTORY_URL, { signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error(`history HTTP ${response.status}`);
      const list = await response.json();
      if (!Array.isArray(list) || !list.every((msg) =>
        msg && typeof msg.id === 'string' && msg.id.length > 0 && Number.isInteger(msg.code)
      )) {
        throw new Error('invalid history response');
      }
      const reports = list.filter((msg) => CODES.has(msg.code)).reverse();
      if (!historyReady && !boundary && reports.length) {
        const last = reports.at(-1);
        boundary = { id: last.id, time: receiptTime(last) };
      }
      const anchor = boundary ? reports.findLastIndex((msg) => msg.id === boundary.id) : -1;
      for (const [index, msg] of reports.entries()) {
        // An overlapping ID distinguishes separate reports with the same receipt time.
        // When it rotates out, only strictly later provider times establish newness.
        const newer = anchor >= 0
          ? index > anchor
          : !boundary || (boundary.time !== '' && receiptTime(msg) > boundary.time);
        if (newer) handle(msg);
        else remember(msg.id);
      }
      historyReady = true;
    } catch (err) {
      console.warn(`[p2p] poll failed: ${err.message}`);
    } finally {
      polling = false;
    }
  }

  poll().then(() => {
    connect();
    setInterval(() => (!historyReady || !state.connected) && poll(), 10000);
  });
  return state;
}
