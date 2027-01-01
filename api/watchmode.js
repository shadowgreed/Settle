/**
 * Vercel serverless function — Watchmode proxy
 * Client calls: GET /api/watchmode?_p=search&search_field=tmdb_movie_id&search_value=123
 * Proxied to:   GET https://api.watchmode.com/v1/search/?apiKey=<secret>&search_field=...
 */
// The client only ever hits two endpoint families: title-ID search and a
// title's streaming sources. Watchmode's free tier is a hard monthly request
// quota, so locking the proxy to these prevents it being used as an open relay
// that drains the quota. Whole-path patterns: a prefix check lets "title/../x"
// through to any other endpoint.
const ALLOWED_PATHS = [/^search$/, /^title\/\d{1,12}\/sources$/];

// Only the three query params the client actually sends. Forwarding arbitrary
// query params turns the proxy into an open relay that can trigger unintended
// Watchmode API behaviour (parameter pollution, quota draining on endpoints we
// don't use, etc.). Everything else is silently dropped.
const ALLOWED_PARAMS = new Set(['search_field', 'search_value', 'regions']);

const { enforceRateLimit } = require('../lib/rateLimit');

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  if (!process.env.WATCHMODE_KEY) {
    console.error('[Watchmode proxy] WATCHMODE_KEY not configured');
    return res.status(503).json({ error: 'Watchmode service not configured' });
  }

  const { _p: wmPath = '', ...queryParams } = req.query;

  if (typeof wmPath !== 'string' || !ALLOWED_PATHS.some(re => re.test(wmPath))) {
    return res.status(403).json({ error: 'Endpoint not allowed' });
  }

  // Rate-limit before spending the (hard monthly) Watchmode quota. Two-tier
  // (per-user uid + per-IP backstop); fail-open if Upstash is unreachable.
  const gate = await enforceRateLimit(req, {
    endpoint: 'watchmode', userMax: 30, ipMax: 120, window: '60 s',
  });
  if (!gate.ok) {
    if (gate.retryAfter) res.setHeader('Retry-After', String(gate.retryAfter));
    return res.status(429).json({ error: 'Too many requests — please slow down.' });
  }

  const url = new URL(`https://api.watchmode.com/v1/${wmPath}/`);
  url.searchParams.set('apiKey', process.env.WATCHMODE_KEY);

  for (const [key, value] of Object.entries(queryParams)) {
    if (ALLOWED_PARAMS.has(key)) url.searchParams.set(key, String(value).slice(0, 200));
  }

  try {
    const upstream = await fetch(url.toString());
    const data = await upstream.json();
    // `public`: shared (non-user-specific) response, safe for the CDN to cache
    // even though the request now carries an Authorization header (used only
    // for per-user rate limiting — it never varies the body).
    res.setHeader('Cache-Control', 'public, s-maxage=86400, stale-while-revalidate=604800');
    return res.status(upstream.status).json(data);
  } catch (err) {
    console.error('[Watchmode proxy]', err.message);
    return res.status(502).json({ error: 'Upstream Watchmode unavailable' });
  }
};
