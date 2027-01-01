// Runs the real api/ handlers with their edges faked: no network, no Redis.
const Module = require('module');

const store = new Map();      // fake Redis contents
const state = { uid: 'u1', limited: false, limits: [], fetched: [], pushed: [] };

class Redis {
  async get(k) { return store.has(k) ? structuredClone(store.get(k)) : null; }
  async set(k, v) { store.set(k, structuredClone(v)); return 'OK'; }
  async del(k) { store.delete(k); }
  async sadd(k, v) { store.set(k, [...new Set([...(store.get(k) || []), v])]); }
  async srem(k, v) { store.set(k, (store.get(k) || []).filter((x) => x !== v)); }
  async smembers(k) { return store.get(k) || []; }
  async mget(...ks) { return ks.map((k) => store.get(k) ?? null); }
}

Object.assign(process.env, {
  UPSTASH_REDIS_REST_URL: 'https://redis.test', UPSTASH_REDIS_REST_TOKEN: 't',
  TMDB_KEY: 'SECRET', WATCHMODE_KEY: 'SECRET',
  VAPID_PUBLIC_KEY: 'p', VAPID_PRIVATE_KEY: 'p', VAPID_SUBJECT: 'mailto:a@example.com',
});

const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === '@upstash/redis') return { Redis };
  if (request.endsWith('/firebaseAuth')) return { verifyFirebaseToken: async () => state.uid };
  if (request.endsWith('/rateLimit')) {
    return {
      enforceRateLimit: async (req, o) => {
        state.limits.push(o.endpoint);
        return state.limited ? { ok: false, retryAfter: 7 } : { ok: true };
      },
    };
  }
  if (request === 'web-push') {
    return {
      setVapidDetails() {},
      sendNotification: async (sub, body, opts) => { state.pushed.push({ sub, body, opts }); },
    };
  }
  return realLoad.call(this, request, ...rest);
};

global.fetch = async (url) => {
  state.fetched.push(String(url));
  return { ok: true, status: 200, json: async () => ({}) };
};

function reset() {
  store.clear();
  Object.assign(state, { uid: 'u1', limited: false, limits: [], fetched: [], pushed: [] });
}

async function call(path, { method = 'GET', query = {}, body } = {}) {
  const res = {
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(s) { this.statusCode = s; return this; },
    json(b) { this.body = b; return this; },
  };
  await require(`../../api/${path}`)({ method, query, body, headers: {} }, res);
  return res;
}

module.exports = { call, reset, state, store };
