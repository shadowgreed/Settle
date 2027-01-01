// ─────────────────────────────────────────────────────────────────────────────
// Lazy-loaded analytics. PostHog is ~30 KB gzipped — eagerly importing it
// bloats the initial bundle and blocks first paint for a feature that isn't
// needed until the user has done something worth tracking.
//
// We dynamic-import posthog-js on first event, await initialisation once,
// then re-use the singleton. All `track*` calls become async no-ops if the
// import fails (e.g. blocked by a content blocker) — silent by design.
// ─────────────────────────────────────────────────────────────────────────────

import { scrubUrl, scrubProps } from '../utils/scrubUrl';

const IS_DEV = process.env.NODE_ENV === 'development';

// Storage-consent gate (security/privacy audit PRIV-01) — the Privacy Policy
// and ToS both state "Analytics are only activated after you accept the
// storage consent prompt," but nothing previously checked consent before
// capturing events; trackAppLoaded fired unconditionally on every mount.
// Same localStorage key App.js's consent banner/toggle already reads and
// writes (`sd_consent`) — checked here, once, rather than threaded through
// every track*() call site, so it can't be forgotten at a new call site.
// Gates loadPosthog() itself, not just capture() — an undecided or declined
// user never downloads or initialises the PostHog SDK at all, matching
// "activated" in the policy's own wording, not just "not captured."
function hasConsent() {
  try { return localStorage.getItem('sd_consent') === 'true'; }
  catch { return false; }
}

let posthogPromise = null;

// Resolves to the initialised posthog client, or null if init was disabled
// or the import failed. Cached so subsequent calls don't re-init.
function loadPosthog() {
  if (posthogPromise) return posthogPromise;
  if (IS_DEV) {
    // Never load PostHog in dev — events would inflate prod metrics.
    posthogPromise = Promise.resolve(null);
    return posthogPromise;
  }
  posthogPromise = import(/* webpackChunkName: "posthog" */ 'posthog-js')
    .then(({ default: posthog }) => {
      posthog.init(process.env.REACT_APP_POSTHOG_KEY, {
        api_host:         'https://us.i.posthog.com',
        autocapture:      false,
        capture_pageview: false,
        persistence:      'localStorage',
        // We use no feature flags, and that request carries the full first-visit
        // URL without passing through before_send.
        advanced_disable_flags: true,
        respect_dnt:      true, // promised in the Privacy Policy
        before_send: (event) => event && {
          ...event,
          properties: scrubProps(event.properties),
          ...(event.$set && { $set: scrubProps(event.$set) }),
          ...(event.$set_once && { $set_once: scrubProps(event.$set_once) }),
        },
      });
      return posthog;
    })
    .catch((e) => {
      console.warn('[Analytics] PostHog failed to load:', e.message);
      return null;
    });
  return posthogPromise;
}

/** Vercel Analytics `beforeSend`: page path only, no query string. */
export const scrubPageview = (event) => ({ ...event, url: scrubUrl(event.url) });

async function track(eventName, properties = {}) {
  if (IS_DEV) {
    console.log(`[Analytics] ${eventName}`, properties);
    return;
  }
  if (!hasConsent()) return;
  const posthog = await loadPosthog();
  if (posthog) posthog.capture(eventName, properties);
}

/**
 * Clear the local PostHog identity (security audit SEC-03 — account
 * deletion). Only acts if PostHog was actually loaded this session
 * (`posthogPromise` set by a prior consented track() call) — if it was
 * never loaded, no identity was ever created, so there's nothing to reset
 * and no reason to load the SDK just to immediately discard it.
 */
export async function resetAnalytics() {
  if (!posthogPromise) return;
  const posthog = await posthogPromise;
  if (posthog) posthog.reset();
}

// ── Tracked genre keys ────────────────────────────────────────────────────────
// Canonical identifiers for non-numeric (virtual) genres recognised by
// analytics. Numeric TMDB genre IDs are tracked as-is; these strings are
// the additional shapes a `genre_id` property might carry. Adding a new
// virtual genre? Add its key here so downstream dashboards know it exists.
export const VIRTUAL_GENRE_KEYS = Object.freeze({
  ANIME:      'anime',
  STANDUP:    'standup',
  DECADE_80S: 'decade-80s',
  DECADE_90S: 'decade-90s',
  DECADE_00S: 'decade-00s',
});

// ── Public event API ──────────────────────────────────────────────────────────

/**
 * Fired once on app mount.
 * Captures mode (solo/couples/theater) and whether it's a returning user.
 */
export function trackAppLoaded({ mode, isReturningUser }) {
  track('app_loaded', { mode, returning_user: isReturningUser });
}

/**
 * Fired every time the engine surfaces a result.
 * Captures the pick's service, type, rating, mode, and whether it was a hidden gem.
 */
export function trackPickGenerated({ service, type, rating, mode, isHiddenGem }) {
  track('pick_generated', {
    service,
    type,          // 'Movie' | 'Series'
    rating,
    mode,          // 'solo' | 'couple' | 'theater'
    hidden_gem: isHiddenGem,
  });
}

/**
 * Privacy-control events. No PII — just an aggregate count of users
 * exercising their data rights so we can monitor the rate.
 */
export function trackConsentRevoked()  { track('consent_revoked'); }
export function trackAccountDeleted()  { track('account_deleted'); }

/**
 * Push-notification opt-in funnel events. No PII.
 *   prompt_shown  → opt-in banner appeared (after 3rd successful pick)
 *   accepted      → user tapped accept + browser granted permission
 *   denied        → user dismissed banner OR browser denied permission
 *   unsubscribed  → user later turned off notifications via Settings
 */
export function trackPushPromptShown()   { track('push_prompt_shown'); }
export function trackPushAccepted()      { track('push_accepted'); }
export function trackPushDenied(reason)  { track('push_denied', { reason }); }
export function trackPushUnsubscribed()  { track('push_unsubscribed'); }

/**
 * Theater Mode 2.0 events (PM spec). Note: raw coordinates NEVER appear
 * in any of these — distance is bucketed and ZIP is logged as a presence
 * flag, not its value.
 */
export function trackShowtimesOpened({ titleId, theaterCount, hasLocationPermission }) {
  track('showtimes_opened', {
    title_id: titleId,
    theater_count: theaterCount,
    has_location_permission: !!hasLocationPermission,
  });
}

export function trackLocationPermissionResult({ result, promptType }) {
  track('location_permission_result', {
    result,        // 'granted' | 'denied'
    prompt_type:   promptType, // 'first' | 'retry'
  });
}

export function trackZipEntered({ firstTime }) {
  track('zip_entered', { first_time: !!firstTime });
}

/**
 * One-shot migration event — fired once per affected user when we detect
 * a pre-swap "Easy Watch" fingerprint in their stored genre selection
 * (the Mood Swap spec, May 2026: Easy Watch → Sci-Fi). Lets us size the
 * affected segment without showing any migration UI to the user.
 */
export function trackMoodMigrationEasyWatchToFun() {
  track('mood_migration_easy_watch_to_fun');
}

/**
 * Retention signal — user tapped "Watch trailer" on a pick. Captures
 * the title's service + type + mode so we can correlate trailer plays
 * with downstream "We're watching this" conversions.
 */
export function trackTrailerPlayed({ service, type, mode, fromSurface }) {
  track('trailer_played', {
    service,
    type,
    mode,
    from_surface: fromSurface, // 'result_card' | 'cinema_mode'
  });
}

/**
 * Conversion event — user tapped "Open on [Service]" to leave Settle for
 * the streaming platform. The funnel's terminal step: pick_generated →
 * trailer_played (optional) → deep_link_opened. Without this we can't
 * answer "are users actually opening Netflix when we tell them to?"
 */
export function trackDeepLinkOpened({ service, titleId, mode, surface }) {
  track('deep_link_opened', {
    service,
    title_id: titleId,
    mode,
    surface, // 'result_card' | 'cinema_mode' | 'showtimes_sheet'
  });
}

/**
 * Feedback event — user rated a pick up or down (or skipped) via the
 * rating popup. `timeSincePick` is the gap between when the pick was
 * surfaced and when the user voted, in seconds. Useful for distinguishing
 * "watched then loved it" (long gap) from "rejected on sight" (short gap).
 */
export function trackVoteSubmitted({ titleId, vote, service, timeSincePick }) {
  track('vote_submitted', {
    title_id: titleId,
    vote,              // 'up' | 'down' | 'skip'
    service,
    time_since_pick: timeSincePick, // seconds, or null if unavailable
  });
}

// ── Home redesign events (July 2026 handoff spec §7) ──────────────────────────
// `ballot_sent` already existed (couple.js) and is unchanged by this batch.

/** Fired on every Solo/Couples/In Theaters tab switch. */
export function trackModeSelected({ mode }) {
  track('mode_selected', { mode });
}

/** Fired when a Couples-mode fork card is tapped (Live vs Quick pick). */
export function trackCoupleFlowSelected({ flow }) {
  track('couple_flow_selected', { flow }); // 'live' | 'quick'
}

/** Fired when a player-tab name edit commits to a new value. No PII — just
 *  which slot changed, never the name itself. */
export function trackPartnerRenamed({ person }) {
  track('partner_renamed', { person }); // 1 | 2
}

/** Fired when a Min Rating pill is tapped. */
export function trackRatingStepSelected({ value }) {
  track('rating_step_selected', { value });
}

/** Fired whenever the live match-count estimate resolves and updates the
 *  sticky CTA bar's summary line. `filtersHash` is a short, non-reversible
 *  join of the filter values driving the count — lets us see which filter
 *  combos get shown without logging genre IDs/services as separate dims. */
export function trackMatchCountShown({ count, filtersHash }) {
  track('match_count_shown', { count, filters_hash: filtersHash });
}

/** Fired when the sticky CTA bar's primary button is tapped. */
export function trackCtaTapped({ mode, flow, vibeCount, matchCount }) {
  track('cta_tapped', {
    mode,
    flow,             // 'live' | 'quick' | null (solo)
    vibe_count: vibeCount,
    match_count: matchCount,
  });
}

/** Fired when the CTA bar's zero-match message renders. */
export function trackZeroMatchesShown({ filtersHash }) {
  track('zero_matches_shown', { filters_hash: filtersHash });
}

// ── Settings redesign events (July 2026 handoff spec) ─────────────────────────

/** Fired when a user confirms unlinking from their partner in Settings. */
export function trackPartnerUnlinked() {
  track('partner_unlinked');
}

/** Fired when the account-deletion confirmation step (type-to-confirm) is
 *  first shown — pairs with the existing trackAccountDeleted() to measure
 *  drop-off between "started" and "completed". */
export function trackAccountDeleteStarted() {
  track('account_delete_started');
}

// ── Result card + Watch History events (July 2026 handoff spec) ──────────────

/** Fired when "Watching this" is tapped — the win condition. */
export function trackPickAccepted({ tmdbId, mode, matchedMoods, service }) {
  track('pick_accepted', { tmdb_id: tmdbId, mode, matched_moods: matchedMoods, service });
}

/** Fired when "Try another" is tapped. */
export function trackPickRejected({ tmdbId, rejectionCountThisSession }) {
  track('pick_rejected', { tmdb_id: tmdbId, rejection_count_this_session: rejectionCountThisSession });
}

/** Fired on the "I've seen this — don't pick it again" veto. */
export function trackPickMarkedSeen({ tmdbId }) {
  track('pick_marked_seen', { tmdb_id: tmdbId });
}

/** Fired when the synopsis "more" toggle expands (not on collapse). */
export function trackResultSynopsisExpanded({ tmdbId }) {
  track('result_synopsis_expanded', { tmdb_id: tmdbId });
}

/** Fired on every History row rating change (row thumbs or menu). */
export function trackHistoryItemRated({ tmdbId, rating, source }) {
  track('history_item_rated', { tmdb_id: tmdbId, rating, source }); // rating: 'up'|'down'|'cleared', source: 'row'|'menu'
}

/** Fired when the "Rate N more" nudge banner is tapped. */
export function trackHistoryRateNudgeTapped({ unratedCount }) {
  track('history_rate_nudge_tapped', { unrated_count: unratedCount });
}

/** Fired when "More like this" is tapped from a History row. */
export function trackMoreLikeThisTapped({ seedTmdbId, resultFound }) {
  track('more_like_this_tapped', { seed_tmdb_id: seedTmdbId, result_found: resultFound });
}

/** Fired when history is cleared via the header overflow menu. */
export function trackHistoryCleared({ itemCount }) {
  track('history_cleared', { item_count: itemCount });
}

// ── Linking + confirmation modal events (July 2026 handoff spec) ─────────────

/** Fired when the partner-linking modal (CoupleSessionIntro) is opened, or
 *  when the equivalent linking UI becomes visible in Settings. */
export function trackLinkModalOpened({ source }) {
  track('link_modal_opened', { source }); // 'settings' | 'couples_fork' | 'other'
}

/** Fired when a new invite code is successfully generated. */
export function trackLinkCodeGenerated() {
  track('link_code_generated');
}

/** Fired when the code is sent to a partner, by either path. */
export function trackLinkCodeShared({ method }) {
  track('link_code_shared', { method }); // 'share_sheet' | 'copy'
}

/** Fired when the linking modal's escape hatch routes into Quick Pick
 *  instead of completing the link. */
export function trackLinkModalSkippedToQuickPick() {
  track('link_modal_skipped_to_quickpick');
}

/** Fired when the pick-confirmation modal is dismissed. `openedService`
 *  distinguishes a completed hand-off (they tapped Open on Service/Get
 *  tickets first) from a bare dismissal. */
export function trackConfirmModalDismissed({ via, openedService }) {
  track('confirm_modal_dismissed', { via, opened_service: !!openedService }); // via: 'x' | 'backdrop'
}

// ── Shareable Pick Card events (July 2026 handoff spec) ───────────────────────

/** Fired when the "Your Pick Card" sheet opens (card generation begins). */
export function trackShareCardOpened({ tmdbId, mode }) {
  track('share_card_opened', { tmdb_id: tmdbId, mode });
}

/** Fired when the card is actually shared or copied — after the fact, not
 *  just tapped, so it reflects a completed hand-off. */
export function trackShareCardShared({ fmt, method }) {
  track('share_card_shared', { fmt, method }); // method: 'share_sheet' | 'copy'
}

/** Fired when the sheet's format picker changes the active format. */
export function trackShareCardFormatChanged({ fmt }) {
  track('share_card_format_changed', { fmt });
}
