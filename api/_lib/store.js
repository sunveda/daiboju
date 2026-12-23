// Key-value store. Upstash Redis over REST in production; in-memory map for dev and tests.
// Only the commands below are used, so swapping providers means re-implementing this file only.

const mem = { kv: new Map(), sets: new Map() };

function memExpired(key) {
  const e = mem.kv.get(key);
  if (e && e.exp && e.exp < Date.now()) {
    mem.kv.delete(key);
    return true;
  }
  return false;
}

const memoryStore = {
  kind: 'memory',
  async get(key) {
    memExpired(key);
    return mem.kv.has(key) ? mem.kv.get(key).v : null;
  },
  async set(key, value, { ex, nx } = {}) {
    memExpired(key);
    if (nx && mem.kv.has(key)) return false;
    mem.kv.set(key, { v: String(value), exp: ex ? Date.now() + ex * 1000 : 0 });
    return true;
  },
  async del(key) {
    mem.kv.delete(key);
    mem.sets.delete(key);
  },
  async incr(key, ex) {
    memExpired(key);
    const cur = Number(mem.kv.get(key)?.v || 0) + 1;
    const exp = mem.kv.get(key)?.exp || (ex ? Date.now() + ex * 1000 : 0);
    mem.kv.set(key, { v: String(cur), exp });
    return cur;
  },
  async sadd(key, member) {
    if (!mem.sets.has(key)) mem.sets.set(key, new Set());
    mem.sets.get(key).add(member);
  },
  async srem(key, member) {
    mem.sets.get(key)?.delete(member);
  },
  async smembers(key) {
    return [...(mem.sets.get(key) || [])];
  },
  // Check and update without yielding, like the single Redis script below.
  async writeIf(checks, writes) {
    for (const [key, expected] of checks) {
      memExpired(key);
      if ((mem.kv.get(key)?.v ?? null) !== expected) return false;
    }
    for (const [op, key, value, ttl] of writes) {
      switch (op) {
        case 'SET': mem.kv.set(key, { v: value, exp: ttl ? Date.now() + ttl * 1000 : 0 }); break;
        case 'DEL': mem.kv.delete(key); break;
        case 'SADD':
          if (!mem.sets.has(key)) mem.sets.set(key, new Set());
          mem.sets.get(key).add(value);
          break;
        case 'SREM': mem.sets.get(key)?.delete(value); break;
        default: throw new Error('Unknown registration operation');
      }
    }
    return true;
  },
  _reset() {
    mem.kv.clear();
    mem.sets.clear();
  },
};

// Each key has three arguments (operation, value, optional expiry in seconds).
// All reads precede all writes. A stale registration therefore changes nothing.
const WRITE_IF = `
for i, key in ipairs(KEYS) do
  local j = 3 * i
  local op, value, ttl = ARGV[j-2], ARGV[j-1], ARGV[j]
  if op == 'MISSING' then
    if redis.call('EXISTS', key) == 1 then return 0 end
  elseif op == 'MATCH' then
    if redis.call('GET', key) ~= value then return 0 end
  elseif op == 'DEL' then redis.call('DEL', key)
  elseif op == 'SET' and ttl ~= '' then redis.call('SET', key, value, 'EX', ttl)
  elseif op == 'SET' or op == 'SREM' or op == 'SADD' then redis.call(op, key, value)
  else return redis.error_reply('Unknown registration operation') end
end
return 1`;

function upstashStore(url, token) {
  async function cmd(...args) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args.map(String)),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(`upstash ${args[0]}: ${data.error || res.status}`);
    return data.result;
  }
  return {
    kind: 'upstash',
    get: (k) => cmd('GET', k),
    async set(k, v, { ex, nx } = {}) {
      const args = ['SET', k, v];
      if (ex) args.push('EX', ex);
      if (nx) args.push('NX');
      return (await cmd(...args)) === 'OK';
    },
    async del(k) {
      await cmd('DEL', k);
    },
    async incr(k, ex) {
      const n = await cmd('INCR', k);
      if (n === 1 && ex) await cmd('EXPIRE', k, ex);
      return n;
    },
    async sadd(k, m) {
      await cmd('SADD', k, m);
    },
    async srem(k, m) {
      await cmd('SREM', k, m);
    },
    smembers: (k) => cmd('SMEMBERS', k),
    async writeIf(checks, writes) {
      const rows = [
        ...checks.map(([key, value]) => value === null ? ['MISSING', key] : ['MATCH', key, value]),
        ...writes,
      ];
      const keys = rows.map(row => row[1]);
      const args = rows.flatMap(([op, , value = '', ttl = '']) => [op, value, ttl]);
      const result = await cmd('EVAL', WRITE_IF, keys.length, ...keys, ...args);
      if (result !== 0 && result !== 1) throw new Error('Unexpected registration write result');
      return result === 1;
    },
  };
}

let cached;
export function store() {
  if (cached) return cached;
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  cached = url && token ? upstashStore(url, token) : memoryStore;
  return cached;
}

export const _memoryStore = memoryStore;
