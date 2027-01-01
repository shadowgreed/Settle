/**
 * Vercel serverless function — TMDB proxy
 * Client calls: GET /api/tmdb?_p=discover/movie&sort_by=...
 * Proxied to:   GET https://api.themoviedb.org/3/discover/movie?api_key=<secret>&sort_by=...
 */
const { enforceRateLimit } = require('../lib/rateLimit');

// The exact endpoints the client uses. Whole-path patterns rather than prefixes:
// a prefix check can be walked out of with encoded dot segments ("movie/%2e%2e/…"
// survives a '..' check, then new URL() resolves it), turning this into an open
// relay to the rest of the TMDB API. Calling a new endpoint from
// src/services/tmdb.js means adding it here.
const ALLOWED_PATHS = [
  /^discover\/(movie|tv)$/,
  /^genre\/(movie|tv)\/list$/,
  /^movie\/now_playing$/,
  /^(movie|tv)\/\d{1,10}$/,
  /^(movie|tv)\/\d{1,10}\/(recommendations|videos|watch\/providers)$/,
  /^movie\/\d{1,10}\/release_dates$/,
  /^collection\/\d{1,10}$/,
];

// Likewise the exact query params the client sends. Anything else is dropped —
// notably `api_key`, which would otherwise replace ours.
const ALLOWED_PARAMS = new Set([
  'page', 'language', 'region', 'sort_by', 'watch_region', 'with_watch_providers',
  'with_genres', 'with_keywords', 'without_keywords', 'with_origin_country',
  'with_original_language', 'with_release_type',
  'certification_country', 'certification.lte',
  'vote_average.gte', 'vote_count.gte', 'popularity.lte',
  'primary_release_date.gte', 'primary_release_date.lte',
  'first_air_date.gte', 'first_air_date.lte',
]);

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  if (!process.env.TMDB_KEY) {
    console.error('[TMDB proxy] TMDB_KEY not configured');
    return res.status(503).json({ error: 'TMDB service not configured' });
  }

  const { _p: tmdbPath = '', ...queryParams } = req.query;

  if (typeof tmdbPath !== 'string' || !ALLOWED_PATHS.some(re => re.test(tmdbPath))) {
    return res.status(403).json({ error: 'Endpoint not allowed' });
  }

  // High ceiling: one pick legitimately fans out to dozens of calls, and these
  // requests are anonymous, so everyone behind a shared IP shares the bucket.
  // CDN cache hits never reach this function and don't count.
  const gate = await enforceRateLimit(req, {
    endpoint: 'tmdb', userMax: 900, ipMax: 900, window: '60 s',
  });
  if (!gate.ok) {
    if (gate.retryAfter) res.setHeader('Retry-After', String(gate.retryAfter));
    return res.status(429).json({ error: 'Too many requests — please slow down.' });
  }

  const url = new URL(`https://api.themoviedb.org/3/${tmdbPath}`);
  url.searchParams.set('api_key', process.env.TMDB_KEY);

  for (const [key, value] of Object.entries(queryParams)) {
    if (ALLOWED_PARAMS.has(key)) url.searchParams.set(key, String(value).slice(0, 500));
  }

  try {
    const upstream = await fetch(url.toString());
    const data = await upstream.json();
    const isStatic = tmdbPath.startsWith('genre/') || tmdbPath.startsWith('collection/');
    res.setHeader('Cache-Control', isStatic
      ? 's-maxage=86400, stale-while-revalidate=604800'
      : 's-maxage=1800, stale-while-revalidate=3600'
    );
    return res.status(upstream.status).json(data);
  } catch (err) {
    console.error('[TMDB proxy]', err.message);
    return res.status(502).json({ error: 'Upstream TMDB unavailable' });
  }
};
