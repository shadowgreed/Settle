// ─────────────────────────────────────────────────────────────────────────────
// Upstash-backed store for Web Push profiles — the "Vercel KV path".
//
// WHY THIS EXISTS: the push cron used to read subscriptions from Firestore via
// firebase-admin, which needs a service-account key. The org policy
// `iam.disableServiceAccountKeyCreation` forbids creating that key (it's the
// same wall that blocked push for the whole of Phase 3). Storing push profiles
// in Upstash instead means the cron reads them over plain REST with the token
// we already have for rate limiting — no service-account key, ever.
//
// Data model (small user base — flat is fine):
//   push:uids        → SET of uids that currently have ≥1 subscription
//   push:u:<uid>     → JSON {
//                        subs:           [ PushSubscription JSON, ... ],
//                        topGenres:      [ TMDB genre id, ... ],
//                        services:       [ provider name, ... ],
//                        lastSeenAt:     ms epoch (refreshed every app open),
//                        lastNotifiedAt: ms epoch (0 until first push),
//                      }
//
// The data here is non-sensitive: a push endpoint + its public keys, a handful
// of genre ids, and streaming-service names. No coordinates, no PII.
//
// All writes throw if the store isn't configured; callers decide how to degrade
// (the endpoints 503, the cron skips). The @upstash/redis client auto-serialises
// objects to JSON on set and parses them on get.
// ─────────────────────────────────────────────────────────────────────────────

const { Redis } = require('@upstash/redis');
const { isAllowedPushEndpoint } = require('./pushEndpoint');

// Accept either Upstash's native var names or Vercel's KV-integration names.
const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

let redis = null;
if (REDIS_URL && REDIS_TOKEN) {
  try {
    redis = new Redis({ url: REDIS_URL, token: REDIS_TOKEN });
  } catch (err) {
    console.error('[pushStore] Redis init failed:', err.message);
  }
}

const SET_KEY = 'push:uids';
const profileKey = (uid) => `push:u:${uid}`;

// Devices kept per user. Every stored device costs one outbound request per
// notification, so this must be bounded; the oldest is dropped first.
const MAX_DEVICES = 10;

const usableSubs = (subs) =>
  (Array.isArray(subs) ? subs : []).filter((s) => s && isAllowedPushEndpoint(s.endpoint));

/** True if Upstash creds are present and the client initialised. */
function isEnabled() {
  return !!redis;
}

/**
 * Upsert one device subscription + targeting data for a user. Dedupes devices
 * by endpoint (re-subscribing the same browser replaces, never duplicates).
 * Also doubles as the heartbeat: every call refreshes lastSeenAt.
 */
async function saveSubscription(uid, { subscription, topGenres, services, partnerUid }) {
  if (!redis) throw new Error('push store not configured');
  const key = profileKey(uid);
  const existing = (await redis.get(key)) || {};

  // Replace any existing entry with the same endpoint, then append this one.
  const subs = usableSubs(existing.subs)
    .filter((s) => s.endpoint !== subscription.endpoint)
    .concat(subscription)
    .slice(-MAX_DEVICES);

  const profile = {
    subs,
    topGenres: Array.isArray(topGenres) ? topGenres : existing.topGenres || [],
    services: Array.isArray(services) ? services : existing.services || [],
    // partnerUid attests "this user's linked partner". /api/ballot/notify uses
    // it to confirm a notification's sender is actually the recipient's partner,
    // so the endpoint can't be used to push arbitrary users. undefined (an old
    // client that doesn't send it) preserves the prior value; null clears it.
    partnerUid:
      partnerUid === undefined ? existing.partnerUid || null : partnerUid || null,
    lastSeenAt: Date.now(),
    lastNotifiedAt: existing.lastNotifiedAt || 0,
  };

  await redis.set(key, profile);
  await redis.sadd(SET_KEY, uid);
  return profile;
}

/**
 * Remove one device subscription by endpoint. If it was the user's last one,
 * drop the whole record and de-index the uid so the cron stops scanning it.
 */
async function removeSubscription(uid, endpoint) {
  if (!redis) throw new Error('push store not configured');
  const key = profileKey(uid);
  const existing = await redis.get(key);
  if (!existing) return;

  const subs = (Array.isArray(existing.subs) ? existing.subs : []).filter(
    (s) => s && s.endpoint !== endpoint
  );

  if (subs.length === 0) {
    await redis.del(key);
    await redis.srem(SET_KEY, uid);
  } else {
    existing.subs = subs;
    await redis.set(key, existing);
  }
}

/**
 * Delete a user's ENTIRE push profile outright — every device's subscription,
 * targeting data, and watch-loop state — regardless of how many subs exist.
 * Used by account deletion (SEC-03 audit fix): removeSubscription above only
 * ever removes one device by endpoint, which left every OTHER device's
 * subscription (and the profile itself) live in Upstash after a user deleted
 * their account, since deleteUserData() only ever touched the Firestore doc.
 * Idempotent — safe to call on a uid with no profile at all.
 */
async function deleteProfile(uid) {
  if (!redis) return;
  await redis.del(profileKey(uid));
  await redis.srem(SET_KEY, uid);
}

/**
 * One user's push profile, or null if they have no usable subscription.
 */
async function getProfile(uid) {
  if (!redis) throw new Error('push store not configured');
  const p = await redis.get(profileKey(uid));
  if (!p) return null;
  const subs = usableSubs(p.subs).slice(-MAX_DEVICES);
  return subs.length > 0 ? { uid, ...p, subs } : null;
}

/**
 * Cron: list every push profile as [{ uid, subs, topGenres, services, ... }].
 * Skips records with no live subscriptions.
 */
async function listProfiles() {
  if (!redis) throw new Error('push store not configured');
  const uids = await redis.smembers(SET_KEY);
  if (!uids || uids.length === 0) return [];

  const values = await redis.mget(...uids.map(profileKey));
  const out = [];
  for (let i = 0; i < uids.length; i++) {
    const p = values[i];
    if (!p) continue;
    const subs = usableSubs(p.subs).slice(-MAX_DEVICES);
    if (subs.length > 0) out.push({ uid: uids[i], ...p, subs });
  }
  return out;
}

/**
 * Cron: after a send pass for a user, persist the surviving subscriptions
 * (stale 404/410 endpoints pruned out) and optionally stamp lastNotifiedAt.
 * Only stamp when at least one push actually went out, so an all-transient-
 * failure run is retried on the next cron rather than silenced for a week.
 */
async function commitAfterSend(uid, { subs, notified }) {
  if (!redis) throw new Error('push store not configured');
  const key = profileKey(uid);
  const existing = await redis.get(key);
  if (!existing) return;

  existing.subs = Array.isArray(subs) ? subs : existing.subs;
  if (notified) existing.lastNotifiedAt = Date.now();

  if (!Array.isArray(existing.subs) || existing.subs.length === 0) {
    await redis.del(key);
    await redis.srem(SET_KEY, uid);
  } else {
    await redis.set(key, existing);
  }
}

/**
 * Schedule a "how was it?" watch-loop push for ~20h from now. Stored on the
 * user's push profile as `watchLoopPending: { titleName, sendAfter }`.
 * Only one pending watch-loop item per user at a time — a new one replaces
 * the old (the most recent watch is the most relevant thing to ask about).
 */
async function scheduleWatchLoop(uid, { titleName }) {
  if (!redis) return; // fail silently — push notification is optional
  const key = profileKey(uid);
  const existing = await redis.get(key);
  if (!existing) return; // no push profile = user isn't subscribed

  existing.watchLoopPending = {
    titleName: String(titleName || '').slice(0, 100),
    sendAfter:  Date.now() + 20 * 60 * 60 * 1000, // 20h from now
  };
  await redis.set(key, existing);
}

/**
 * Cron helper: clear the watchLoopPending field after the push is sent so
 * the same title isn't nudged twice.
 */
async function clearWatchLoop(uid) {
  if (!redis) return;
  const key = profileKey(uid);
  const existing = await redis.get(key);
  if (!existing) return;
  existing.watchLoopPending = null;
  await redis.set(key, existing);
}

module.exports = {
  isEnabled,
  saveSubscription,
  removeSubscription,
  deleteProfile,
  getProfile,
  listProfiles,
  commitAfterSend,
  scheduleWatchLoop,
  clearWatchLoop,
};
