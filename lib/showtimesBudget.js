// Daily spending cap for paid SerpAPI searches, on top of the per-minute limits
// in rateLimit.js. Two counters, both reset at 00:00 UTC:
//   • per visitor (Firebase uid, else IP) so one person can't use up the day
//   • whole app, set with SHOWTIMES_DAILY_LIMIT in the Vercel env
//
// Unlike the rate limiter this does NOT fail open: if Redis is missing or down,
// each serverless instance counts in memory, so spend stays bounded.
const { Redis } = require('@upstash/redis');

const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

const DEFAULT_DAILY_LIMIT = 150;
const VISITOR_DAILY_LIMIT = 60;
const TTL_SECONDS = 2 * 24 * 60 * 60;

let redis = null;
if (REDIS_URL && REDIS_TOKEN) {
  try {
    redis = new Redis({ url: REDIS_URL, token: REDIS_TOKEN });
  } catch (err) {
    console.error('[showtimesBudget] Redis init failed:', err.message);
  }
}

// An explicit 0 is honoured: it switches paid searches off.
function dailyLimit() {
  const raw = (process.env.SHOWTIMES_DAILY_LIMIT || '').trim();
  return /^\d+$/.test(raw) ? Number(raw) : DEFAULT_DAILY_LIMIT;
}

let local = { day: '', counts: new Map() };

async function bump(day, name) {
  if (redis) {
    try {
      const key = `st:budget:${day}:${name}`;
      const n = await redis.incr(key);
      if (n === 1) await redis.expire(key, TTL_SECONDS);
      return n;
    } catch (err) {
      console.warn('[showtimesBudget] counting in memory:', err.message);
    }
  }
  if (local.day !== day) local = { day, counts: new Map() };
  const n = (local.counts.get(name) || 0) + 1;
  local.counts.set(name, n);
  return n;
}

/** Count one paid search. False means today's allowance is used up. */
async function claimShowtimesSearch(visitor) {
  const day = new Date().toISOString().slice(0, 10);
  if (await bump(day, `v:${visitor}`) > VISITOR_DAILY_LIMIT) return false;
  const limit = dailyLimit();
  const total = await bump(day, 'all');
  if (total === limit + 1) console.warn(`[showtimesBudget] daily limit of ${limit} reached`);
  return total <= limit;
}

module.exports = { claimShowtimesSearch, VISITOR_DAILY_LIMIT, DEFAULT_DAILY_LIMIT };
