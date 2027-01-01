// ─────────────────────────────────────────────────────────────────────────────
// Couple-mode services — Firestore CRUD for partner linking and async ballots.
//
// Data model:
//   users/{uid}.couplePartnerUid  — uid of the linked partner (string | null)
//   users/{uid}.couplePendingCode — code P1 is currently showing (string | null)
//
//   pendingBallots/{ballotId}     — async ballot document
//     initiatorUid  string
//     partnerUid    string
//     title         { id, title, year, type, service, posterPath, rating, genres }
//     initiatorVote 'up' | 'down'
//     partnerVote   null | 'up' | 'down'
//     status        'pending' | 'matched' | 'missed' | 'expired'
//     createdAt     Timestamp
//     expiresAt     Timestamp    (48 h from creation)
//     initiatorName string
//     partnerName   string
// ─────────────────────────────────────────────────────────────────────────────

import {
  doc, setDoc, updateDoc, writeBatch,
  collection, query, where,
  onSnapshot, Timestamp, addDoc, runTransaction,
} from 'firebase/firestore';
import { db } from './firebase';
import { authHeader } from './authHeader';

const userRef  = (uid) => doc(db, 'users', uid);
// The only part of a profile the linked partner can read: name + saved list.
const viewRef  = (uid) => doc(db, 'partnerViews', uid);
const ballotsRef = () => collection(db, 'pendingBallots');

const BALLOT_TTL_MS = 48 * 60 * 60 * 1000; // 48 hours

// ── Partner linking ───────────────────────────────────────────────────────────

// Link state lives in the user doc (the rules trust only that) and is mirrored
// into the partner view so the other device notices an unlink live. Until the
// rules that know about partnerViews are published, the view write is refused
// and takes the batch down with it, so fall back to the user doc alone.
async function writeLink(uid, partnerUid, writeView) {
  try {
    const batch = writeBatch(db);
    batch.set(userRef(uid), { couplePartnerUid: partnerUid }, { merge: true });
    writeView(batch);
    await batch.commit();
  } catch (err) {
    if (err?.code !== 'permission-denied') throw err;
    await setDoc(userRef(uid), { couplePartnerUid: partnerUid }, { merge: true });
  }
}

/**
 * Write couplePartnerUid to the current user's own docs. Called by both P1
 * and P2 once linking is confirmed (each writes their own docs only).
 */
export function savePartnerLink(uid, partnerUid) {
  return writeLink(uid, partnerUid, (batch) =>
    batch.set(viewRef(uid), { couplePartnerUid: partnerUid }, { merge: true }));
}

/**
 * Clear couplePartnerUid (unlink) and empty what the partner could see.
 */
export function clearPartnerLink(uid) {
  return writeLink(uid, null, (batch) =>
    batch.set(viewRef(uid), { couplePartnerUid: null, displayName: null, savedForLater: [] }));
}

/** Update what the linked partner sees. Best-effort: retried on the next change. */
export async function publishPartnerView(uid, partnerUid, { displayName, savedForLater }) {
  try {
    await setDoc(viewRef(uid), {
      couplePartnerUid: partnerUid,
      displayName:      displayName || null,
      savedForLater:    (savedForLater || []).slice(0, 50),
    });
  } catch (err) {
    if (err?.code !== 'permission-denied') console.warn('[couple] partner view:', err?.code || err?.message);
  }
}

/**
 * Generate an invite code via the server API. Returns the code string.
 */
export async function generateInviteCode(displayName) {
  const res = await fetch('/api/couple/code', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeader()) },
    body: JSON.stringify({ displayName }),
  });
  if (!res.ok) throw new Error(`code generation failed: ${res.status}`);
  const { code } = await res.json();
  return code;
}

/**
 * Verify an invite code P2 typed. Returns { partnerUid, partnerName }.
 * Throws on invalid/expired code.
 */
export async function verifyInviteCode(code) {
  const res = await fetch('/api/couple/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeader()) },
    body: JSON.stringify({ code }),
  });
  const json = await res.json();
  if (!res.ok) {
    if (res.status === 404) throw new Error('Code not found or expired. Check it and try again.');
    if (res.status === 409) throw new Error("That's your own code. Share it with your partner.");
    throw new Error(json.error || 'Verification failed');
  }
  return json; // { partnerUid, partnerName }
}

/**
 * Check if a pending link is waiting for this user (P1 discovers P2's link).
 * Returns { partnerUid } or { partnerUid: null }.
 */
export async function checkPendingLink() {
  try {
    const res = await fetch('/api/couple/pending', { headers: await authHeader() });
    if (!res.ok) return { partnerUid: null };
    return res.json();
  } catch {
    return { partnerUid: null };
  }
}

/**
 * Live subscription to what the partner shares: displayName, savedForLater and
 * `couplePartnerUid`, which the caller uses to detect an unlink (if it no longer
 * points back at us, they unlinked, so we unlink too). cb(data | null).
 *
 * The rules only allow the read while the link is mutual, so:
 *   • denied  → not mutual. Happens on unlink and for the first few seconds of a
 *     new link (they haven't claimed it yet). It also ends the listener, so
 *     report null and keep retrying until unsubscribed.
 *   • allowed but missing → linked, and the partner hasn't opened a version of
 *     the app that writes the view yet. NOT an unlink.
 *
 * Before reporting "denied" we try the partner's user doc, which is where this
 * lived before partnerViews: older published rules refuse the view but allow
 * that. Under the current rules it is always refused. The fallback can go once
 * the partnerViews rules are live.
 */
const PARTNER_RETRY_MS = 3000;
export function subscribePartnerDoc(uid, partnerUid, cb) {
  let stopped = false;
  let unsub = null;
  let retryTimer = null;
  const listen = (ref, onMissing, onDenied) => {
    unsub = onSnapshot(
      ref,
      (snap) => {
        if (snap.exists()) cb(snap.data());
        else if (!snap.metadata.fromCache) onMissing(); // offline says nothing
      },
      (err) => {
        if (stopped) return;
        if (err?.code === 'permission-denied') onDenied();
        else console.warn('[couple] partner listen error:', err?.code || err?.message);
      },
    );
  };
  const listenView = () => listen(
    viewRef(partnerUid),
    () => cb({ couplePartnerUid: uid }),
    () => listen(userRef(partnerUid), () => cb(null), () => {
      retryTimer = setTimeout(listenView, PARTNER_RETRY_MS);
      cb(null);
    }),
  );
  listenView();
  return () => {
    stopped = true;
    clearTimeout(retryTimer);
    unsub?.();
  };
}

// ── Live two-device ballot ─────────────────────────────────────────────────────
//
// Both partners are linked and (usually) together. P1 starts a ballot on a
// pick; it appears live on P2's device via onSnapshot. Each casts a HIDDEN vote
// on their own phone — neither vote is shown until both are in, then both
// devices reveal together. Status stays 'pending' through the voting phase
// (so the existing Firestore rules apply unchanged), flipping to
// 'matched' / 'missed' only when the second vote lands.

/**
 * P1 starts a LIVE two-device secret ballot for a specific title. Both votes
 * begin null — each partner casts their own hidden vote on their own device.
 * Sends a push to wake P2. Returns the new ballot document ID.
 */
export async function createLiveBallot({
  initiatorUid,
  partnerUid,
  initiatorName,
  partnerName,
  title,
}) {
  const now = Timestamp.now();
  const expiresAt = Timestamp.fromMillis(Date.now() + BALLOT_TTL_MS);

  const docRef = await addDoc(ballotsRef(), {
    initiatorUid,
    partnerUid,
    initiatorName: initiatorName || 'Your partner',
    partnerName:   partnerName   || 'Your partner',
    title: {
      id:         title.id,
      title:      title.title,
      year:       title.year      || null,
      type:       title.type      || null,
      service:    title.service   || null,
      posterPath: title.posterPath || null,
      rating:     title.rating    || null,
      genres:     title.genres    || [],
    },
    initiatorVote: null,
    partnerVote:   null,
    status:        'pending',
    createdAt:     now,
    expiresAt,
  });

  // Best-effort push notification — ballot is in Firestore regardless.
  fetch('/api/ballot/notify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeader()) },
    body: JSON.stringify({
      partnerUid,
      eventType:  'ballot_sent',
      titleName:  title.title,
      senderName: initiatorName || 'Your partner',
      ballotId:   docRef.id,
    }),
  }).catch(() => {});

  return docRef.id;
}

/**
 * Subscribe to incoming (pending) ballots for the current user (P2 side).
 * from their linked partner.
 * Calls `onBallot(ballotDoc | null)` whenever the latest pending ballot changes.
 * Returns an unsubscribe function.
 */
export function subscribeToIncomingBallot(uid, partnerUid, onBallot) {
  // IMPORTANT: a single equality filter only — `partnerUid == uid`. Combining a
  // second `where('status'...)` with `orderBy('createdAt')` would require a
  // Firestore COMPOSITE INDEX (not auto-created), and the listener would throw
  // until it's built — so the partner would never discover the ballot. We do the
  // status + freshness filter and newest-first selection client-side instead.
  //
  // FRESHNESS: a live secret vote is meant to be acted on immediately. We only
  // surface ballots created in the last 15 min, so an abandoned 'pending' ballot
  // (partner closed the app, or an old test ballot) can't keep re-popping on
  // every refresh. Combined with expiring on dismiss, stale votes don't haunt.
  //
  // PARTNER: only ballots from the CURRENT partner count. One left over from a
  // previous link must not pop up after linking with someone new.
  const FRESH_MS = 15 * 60 * 1000;
  const q = query(ballotsRef(), where('partnerUid', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const cutoff = Date.now() - FRESH_MS;
      const open = snap.docs
        .map(d => ({ id: d.id, ...d.data() }))
        .filter(b => b.initiatorUid === partnerUid && b.status === 'pending' && (b.createdAt?.toMillis?.() || 0) > cutoff)
        .sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
      onBallot(open[0] || null);
    },
    (err) => { console.warn('[couple] ballot listen error:', err?.code || err?.message); onBallot(null); },
  );
}

/**
 * Subscribe to a SPECIFIC ballot document by id. Both partners use this once
 * they're engaged in a live ballot — unlike the query listener above, a direct
 * doc listener keeps firing through the status change to matched/missed, so the
 * reveal isn't lost when the doc drops out of the 'pending' query.
 * Calls `onBallot(ballotDoc | null)`. Returns an unsubscribe function.
 */
export function subscribeBallot(ballotId, onBallot) {
  return onSnapshot(
    doc(db, 'pendingBallots', ballotId),
    (snap) => onBallot(snap.exists() ? { id: snap.id, ...snap.data() } : null),
    () => onBallot(null),
  );
}

/**
 * Cast this device's secret vote in a live ballot.
 *   role: 'initiator' | 'partner'  — which side this device is voting as.
 *   vote: 'up' | 'down'
 *
 * Runs in a transaction so two near-simultaneous votes can't lose an update.
 * When this vote completes the pair, the same write flips status to the outcome.
 * Returns 'matched' | 'missed' if this vote resolved the ballot, else null
 * (partner hasn't voted yet — UI shows a waiting state, driven by the snapshot).
 */
export async function castVote(ballotId, role, vote) {
  const ref = doc(db, 'pendingBallots', ballotId);
  let outcome = null;
  let snapshotData = null;

  await runTransaction(db, async (tx) => {
    // reset per-attempt (transactions can retry)
    outcome = null;
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new Error('ballot no longer exists');
    const data = snap.data();
    snapshotData = data;
    if (data.status !== 'pending') return; // already resolved/expired — no-op

    const myField = role === 'initiator' ? 'initiatorVote' : 'partnerVote';
    const iv = role === 'initiator' ? vote : data.initiatorVote;
    const pv = role === 'partner'   ? vote : data.partnerVote;

    const update = { [myField]: vote };
    if (iv != null && pv != null) {
      outcome = iv === 'up' && pv === 'up' ? 'matched' : 'missed';
      update.status = outcome;
    }
    tx.update(ref, update);
  });

  // On match, best-effort push to the OTHER party in case their app is
  // backgrounded. The reveal itself is driven live by the snapshot.
  if (outcome === 'matched' && snapshotData) {
    const otherUid =
      role === 'initiator' ? snapshotData.partnerUid : snapshotData.initiatorUid;
    const myName =
      role === 'initiator' ? snapshotData.initiatorName : snapshotData.partnerName;
    fetch('/api/ballot/notify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(await authHeader()) },
      body: JSON.stringify({
        partnerUid: otherUid,
        eventType:  'ballot_match',
        titleName:  snapshotData.title?.title || 'the pick',
        senderName: myName || 'Your partner',
        ballotId,
      }),
    }).catch(() => {});
  }

  return outcome;
}

/**
 * Dismiss a ballot (P2 chose not to vote, or it's expired).
 */
export async function dismissBallot(ballotId) {
  try {
    await updateDoc(doc(db, 'pendingBallots', ballotId), { status: 'expired' });
  } catch {}
}

// ── Live couple session (collaborative mood → pick) ────────────────────────────
//
// Extends the two-device model back to mood selection. Each partner picks their
// moods on their own phone; when both are ready, the INITIATOR runs the pick and
// broadcasts the result so both screens show the same title. The existing
// LiveBallot then handles the secret vote on that result.
//
// coupleSessions/{id}:
//   initiatorUid, partnerUid, initiatorName, partnerName
//   initiatorGenres [], partnerGenres []   — each partner writes only their own
//   initiatorReady, partnerReady (bool)
//   status: 'selecting' | 'result' | 'closed'
//   result: null | { picked title object }
//   createdAt, expiresAt

const sessionsRef = () => collection(db, 'coupleSessions');

/** Initiator starts a session. Returns the new session id. Wakes the partner. */
export async function createCoupleSession({ initiatorUid, partnerUid, initiatorName, partnerName }) {
  const now = Timestamp.now();
  const expiresAt = Timestamp.fromMillis(Date.now() + BALLOT_TTL_MS);

  const docRef = await addDoc(sessionsRef(), {
    initiatorUid,
    partnerUid,
    initiatorName:   initiatorName || 'Your partner',
    partnerName:     partnerName   || 'Your partner',
    initiatorGenres: [],
    partnerGenres:   [],
    initiatorReady:  false,
    partnerReady:    false,
    status:          'selecting',
    result:          null,
    createdAt:       now,
    expiresAt,
  });

  // Best-effort push to wake the partner.
  fetch('/api/ballot/notify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeader()) },
    body: JSON.stringify({
      partnerUid,
      eventType:  'session_started',
      titleName:  '',
      senderName: initiatorName || 'Your partner',
      ballotId:   docRef.id,
    }),
  }).catch(() => {});

  return docRef.id;
}

/** Partner discovery — a session where this user is the partner and selecting. */
export function subscribeIncomingSession(uid, partnerUid, cb) {
  // Single equality filter only (see subscribeToIncomingBallot) — a multi-field
  // query + orderBy needs a composite index that isn't auto-created, which would
  // make the listener throw and the partner would never discover the session.
  const q = query(sessionsRef(), where('partnerUid', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const open = snap.docs
        .map(d => ({ id: d.id, ...d.data() }))
        // Current partner only — see PARTNER note in subscribeToIncomingBallot.
        .filter(s => s.initiatorUid === partnerUid && s.status === 'selecting')
        .sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
      cb(open[0] || null);
    },
    (err) => { console.warn('[couple] session listen error:', err?.code || err?.message); cb(null); },
  );
}

/** Direct doc subscription (both sides, full lifecycle incl. result/closed). */
export function subscribeCoupleSession(id, cb) {
  return onSnapshot(
    doc(db, 'coupleSessions', id),
    (snap) => cb(snap.exists() ? { id: snap.id, ...snap.data() } : null),
    () => cb(null),
  );
}

/**
 * Live-sync only this device's genre selection (without touching ready). Called
 * as the user toggles moods so the partner's compatibility % updates in real
 * time, mirroring the single-device meter.
 */
export async function updateSessionGenres(id, role, genres) {
  const field = role === 'initiator' ? 'initiatorGenres' : 'partnerGenres';
  await updateDoc(doc(db, 'coupleSessions', id), {
    [field]: Array.isArray(genres) ? genres : [],
  });
}

/** Write this device's genre selection + ready flag. */
export async function setSessionReady(id, role, genres, ready) {
  const field = role === 'initiator' ? 'initiator' : 'partner';
  await updateDoc(doc(db, 'coupleSessions', id), {
    [`${field}Genres`]: Array.isArray(genres) ? genres : [],
    [`${field}Ready`]:  !!ready,
  });
}

/** Initiator broadcasts the picked result to both devices. */
export async function broadcastSessionResult(id, result) {
  // JSON round-trip strips undefined fields (Firestore rejects them).
  const clean = result ? JSON.parse(JSON.stringify(result)) : null;
  await updateDoc(doc(db, 'coupleSessions', id), { result: clean, status: 'result' });
}

/** End the session. */
export async function closeCoupleSession(id) {
  try {
    await updateDoc(doc(db, 'coupleSessions', id), { status: 'closed' });
  } catch {}
}
