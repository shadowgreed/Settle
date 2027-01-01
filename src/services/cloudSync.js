import {
  doc, getDoc, setDoc, deleteDoc, runTransaction, serverTimestamp,
  collection, query, where, getDocsFromServer, writeBatch,
} from 'firebase/firestore';
import { db, firestoreReady } from './firebase';
import { clearPartnerLink } from './couple';

const userDoc = (uid) => doc(db, 'users', uid);

// Rules published before these deletes were allowed refuse them. That must not
// stop someone deleting their account, so only that refusal is skipped.
const skipIfRefused = async (what, fn) => {
  try { await fn(); } catch (err) {
    if (err?.code !== 'permission-denied') throw err;
    console.warn(`[Sync] Rules refused deleting ${what}`);
  }
};

// Every secret vote / live session this user took part in, on either side.
const deleteShared = async (name, uid) => {
  const col = collection(db, name);
  const [started, joined] = await Promise.all(
    ['initiatorUid', 'partnerUid'].map(f => getDocsFromServer(query(col, where(f, '==', uid))))
  );
  const refs = [...started.docs, ...joined.docs].map(d => d.ref);
  for (let i = 0; i < refs.length; i += 400) {
    const batch = writeBatch(db);
    refs.slice(i, i + 400).forEach(ref => batch.delete(ref));
    await batch.commit();
  }
};

// Delete everything the user has in Firestore. Used by the account-deletion
// flow. Unlinks first so the partner's device lets go before the docs vanish,
// and removes the user doc last so a failure part-way can simply be retried.
// Throws on failure so the caller can show an error state instead of
// silently telling the user their data is gone.
export const deleteUserData = async (uid) => {
  await clearPartnerLink(uid);
  await skipIfRefused('votes',        () => deleteShared('pendingBallots', uid));
  await skipIfRefused('sessions',     () => deleteShared('coupleSessions', uid));
  await skipIfRefused('partner view', () => deleteDoc(doc(db, 'partnerViews', uid)));
  await deleteDoc(userDoc(uid));
};

// ── Pull ─────────────────────────────────────────────────────────────────────
// Returns the stored profile object, or null if this is a brand-new account.
export const pullUserData = async (uid) => {
  try {
    await firestoreReady();
    const snap = await getDoc(userDoc(uid));
    return snap.exists() ? snap.data() : null;
  } catch (err) {
    console.error('[Sync] Pull failed:', err.message);
    return null;
  }
};

// ── Push (additive merge) ────────────────────────────────────────────────────
// Default sync path. Runs in a Firestore transaction so two tabs adding picks
// concurrently can't clobber each other's writes:
//   • watchHistory + savedForLater are merged by `id` — local wins on
//     conflict (the local entry is fresher, e.g. has the latest vote).
//   • recentPicks is a set-union (IDs only, capped at 100).
//   • All other fields take the local value (last writer wins per field).
//
// NOTE: this is "additive" — if a user removes an entry locally, it would be
// re-added from the cloud copy. Explicit clears/removes must call
// pushUserDataAuthoritative() instead so cloud is overwritten, not merged.
export const pushUserData = async (uid, payload) => {
  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(userDoc(uid));
      const cloud = snap.exists() ? snap.data() : {};
      tx.set(userDoc(uid), {
        ...payload,
        watchHistory:  mergeArrayById(cloud.watchHistory,  payload.watchHistory),
        savedForLater: mergeArrayById(cloud.savedForLater, payload.savedForLater),
        recentPicks:   mergeIdSet(cloud.recentPicks, payload.recentPicks, 100),
        updatedAt:     serverTimestamp(),
      }, { merge: true });
    });
  } catch (err) {
    console.error('[Sync] Push (merge) failed:', err.message);
  }
};

// ── Push (authoritative overwrite) ───────────────────────────────────────────
// Used when the local state is the canonical truth — e.g. after a "Clear
// history" or "Remove all saved picks" action. Skips the merge transaction
// and overwrites the cloud arrays directly so a concurrent tab can't
// resurrect entries the user just deleted.
//
// Still uses { merge: true } at the field level so untouched top-level fields
// (e.g. tasteProfile, prefs) aren't wiped.
export const pushUserDataAuthoritative = async (uid, payload) => {
  try {
    await setDoc(userDoc(uid), {
      ...payload,
      updatedAt: serverTimestamp(),
    }, { merge: true });
  } catch (err) {
    console.error('[Sync] Push (authoritative) failed:', err.message);
  }
};

// Union two arrays of objects by `id` field. Local entry wins on conflict
// because the local copy reflects the most recent vote/state from this tab.
function mergeArrayById(cloudArr, localArr) {
  if (!Array.isArray(cloudArr) && !Array.isArray(localArr)) return [];
  const map = new Map();
  (cloudArr || []).forEach(item => { if (item && item.id != null) map.set(item.id, item); });
  (localArr || []).forEach(item => { if (item && item.id != null) map.set(item.id, item); });
  return Array.from(map.values());
}

// Union two arrays of primitives (IDs) into a set, cap to most recent N.
// "Recent" here means later in the array — recentPicks already appends.
function mergeIdSet(cloudArr, localArr, cap) {
  const combined = [...(cloudArr || []), ...(localArr || [])];
  const seen = new Set();
  const out = [];
  // Iterate from the end so the most recent occurrence wins position.
  for (let i = combined.length - 1; i >= 0; i--) {
    const id = combined[i];
    if (!seen.has(id)) {
      seen.add(id);
      out.unshift(id);
    }
  }
  return out.slice(-cap);
}

// Drop the transient `session` genre slot before persisting — it only holds a
// device's in-progress picks during a live couple session.
const stripSessionSlot = (genres) => {
  if (!genres || typeof genres !== 'object') return genres;
  const { session, ...rest } = genres;
  return rest;
};

// ── Payload builder ───────────────────────────────────────────────────────────
// Shapes current app state into the Firestore document structure.
//
// Note: push subscriptions are NOT stored in Firestore at all — they live in
// Upstash (see lib/pushStore.js, written via /api/push/subscribe). Likewise
// `couplePartnerUid` is written directly by src/services/couple.js, not here.
// buildPayload only owns the taste/prefs/history portion of the user doc.
export const buildPayload = (state) => ({
  tasteProfile:  state.tasteProfile,
  recentPicks:   state.recentPicks,
  savedForLater: state.savedForLater,
  watchHistory:  state.watchHistory,
  playerNames:   state.playerNames,
  // displayName is the Firebase Auth identity (Google display name or email
  // prefix). Stored here so linked partners can read a real name rather than
  // the couples-ballot label (playerNames.p1 = "You"/"Partner" by default).
  displayName:   state.displayName   || null,
  consent:       state.consent,
  onboarded:     true,
  prefs: {
    mode:             state.mode,
    services:         state.selectedServices,
    // Strip the transient `session` slot — it only holds this device's picks
    // during an active couple session and must never persist to the cloud.
    genres:           stripSessionSlot(state.selectedGenres),
    formats:          state.selectedFormats,
    minRating:        state.minRating,
    maxCertification: state.maxCertification ?? null,
    // maxRuntime removed — runtime filter retired in P2.2 (runtime now
    // surfaced on the result card metadata row instead).
  },
});

// ── First-login merge ─────────────────────────────────────────────────────────
// When a user signs in for the first time on a device that already has local
// data, migrate that data to the cloud so it isn't lost.
// Strategy: if the cloud has a profile, cloud wins. If cloud is empty, push local.
// Caller is responsible for guaranteeing the local data belongs to this account
// (App.js clears localStorage on signOut to prevent cross-account leakage).
export const migrateLocalToCloud = async (uid) => {
  const cloudData = await pullUserData(uid);
  if (cloudData) return cloudData; // cloud is canonical — use it

  // No cloud data yet — promote localStorage to cloud (only if it looks like
  // a real user with at least one persisted preference, to avoid pushing
  // an empty default payload from a brand-new device.) Uploading needs storage
  // consent; without it the data stays here, and the normal sync effect uploads
  // it if the user opts in later.
  const local = readLocalData();
  if (local && hasMeaningfulData(local)) {
    if (local.consent) await pushUserData(uid, local);
    return local;
  }
  return null;
};

// True if local data contains anything worth preserving — at least one
// taste vote, history entry, saved pick, or non-default preference.
const hasMeaningfulData = (local) => {
  if (!local) return false;
  const profileNonEmpty = Object.values(local.tasteProfile || {}).some(
    p => p && Object.keys(p).length > 0
  );
  return (
    profileNonEmpty
    || (local.watchHistory?.length ?? 0) > 0
    || (local.savedForLater?.length ?? 0) > 0
    || (local.recentPicks?.length ?? 0) > 0
    || local.onboarded === true
  );
};

// Read everything from localStorage into the payload shape.
const readLocalData = () => {
  const safe = (key, fallback) => {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
    catch { return fallback; }
  };

  const prefs = safe('streaming-prefs', {});
  return {
    tasteProfile:  safe('streaming-taste-profile', { solo: {}, p1: {}, p2: {} }),
    recentPicks:   safe('streaming-seen', []),
    savedForLater: safe('settle-saved', []),
    watchHistory:  safe('streaming-history', []),
    playerNames:   safe('streaming-player-names', { p1: 'You', p2: 'Partner' }),
    consent:       localStorage.getItem('sd_consent') === 'true',
    onboarded:     localStorage.getItem('sd_onboarded') === 'true',
    prefs: {
      mode:             prefs.mode             ?? 'solo',
      services:         prefs.services         ?? [],
      genres:           prefs.genres           ?? { solo: [], p1: [], p2: [], theater: [] },
      formats:          prefs.formats          ?? ['Movie', 'Series'],
      minRating:        prefs.minRating        ?? 0,
      maxCertification: prefs.maxCertification ?? null,
      // maxRuntime intentionally dropped — runtime filter retired in P2.2.
    },
  };
};
