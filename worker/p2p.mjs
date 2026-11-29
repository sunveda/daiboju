// P2P地震情報 feed: real-time WebSocket, with JSON-history polling while the socket is down.
// Calls onMessage(msg) once per message id for codes 551 (earthquake), 552 (tsunami), 556 (EEW).
// Node 22+, no dependencies. Used by server.mjs (Cloud Run) and listener.mjs (standalone).
const WS_URL = process.env.P2P_WS_URL || 'wss://api.p2pquake.net/v2/ws';
const HISTORY_URL = process.env.P2P_HISTORY_URL || 'https://api.p2pquake.net/v2/history?codes=551&codes=552&codes=556&limit=20';
const CODES = new Set([551, 552, 556]);

export function startP2P(onMessage) {
  const state = { connected: false, lastMessageAt: 0, seen: new Set() };

  let historyReady = false;
  let polling = false;
  let latestLiveId;

  function remember(id) {
    state.seen.add(id);
    if (state.seen.size > 5000) state.seen.delete(state.seen.values().next().value);
  }

  function handle(msg, live = false) {
    if (!msg || !CODES.has(msg.code) || !msg.id || state.seen.has(msg.id)) return;
    if (live && !historyReady) latestLiveId = msg.id;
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
      if (!Array.isArray(list) || !list.every((msg) => msg && typeof msg.id === 'string' && msg.id && Number.isInteger(msg.code))) {
        throw new Error('invalid history response');
      }
      const reports = list.filter((msg) => CODES.has(msg.code)).reverse();
      if (!historyReady) {
        // History is newest first on the wire. Only a known live ID proves that
        // the following records in chronological order arrived after startup.
        const anchor = reports.findLastIndex((msg) => msg.id === latestLiveId);
        const baseline = anchor < 0 ? reports.length : anchor + 1;
        for (const msg of reports.slice(0, baseline)) remember(msg.id);
        historyReady = true;
        for (const msg of reports.slice(baseline)) handle(msg);
      } else {
        for (const msg of reports) handle(msg);
      }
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
