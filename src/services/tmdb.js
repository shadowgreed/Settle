import axios from 'axios';

// All TMDB requests route through /api/tmdb — a Vercel serverless proxy that
// injects the API key server-side. The key is never compiled into the JS bundle.
const TMDB_BASE_URL = '/api/tmdb';

// Streaming provider IDs (TMDB Watch Provider IDs for US region)
const PROVIDER_IDS = {
  'Netflix':      8,
  'Max':          1899,
  'Disney+':      337,
  'Apple TV':     350,
  'Prime Video':  9,      // Amazon Prime Video (US)
  'Hulu':         15,
  // TMDB splits these two by tier. We use the BASE tier on purpose
  // (Paramount Plus Essential / Peacock Premium) so every pick is watchable
  // by any subscriber — the higher tiers (2303 / 387) include titles a
  // base-tier subscriber can't play. The legacy un-tiered Paramount+ id
  // (531) is effectively empty now; don't use it.
  'Paramount+':   2616,
  'Peacock':      386,
};

// In-memory LRU cache for TMDB responses. Bounded so a long-running session
// can't grow the cache indefinitely — each entry can hold up to ~80 normalized
// titles (≈40-50 KB), so 200 entries caps memory at roughly 8-10 MB.
const cache = new Map();
const CACHE_DURATION = 1000 * 60 * 30; // 30 minutes
const MAX_CACHE_SIZE = 200;

class TMDBService {
  constructor() {
    // No api_key param here — the proxy adds it server-side.
    // Request interceptor converts the URL path into a `_p` query param so
    // all calls go to /api/tmdb?_p=<endpoint> — avoids Vercel catch-all routing.
    this.api = axios.create({ baseURL: TMDB_BASE_URL });
    this.api.interceptors.request.use(config => {
      const path = (config.url || '').replace(/^\//, '');
      if (path) {
        config.url = '';
        config.params = { _p: path, ...config.params };
      }
      return config;
    });
  }

  // Get cached data or fetch new. Map iteration order = insertion order,
  // so on a hit we delete-and-reinsert to bump the entry to the "newest"
  // position (proper LRU). On a miss-with-full-cache we evict the oldest
  // entry — the first key Map yields.
  async getCached(key, fetchFn) {
    const cached = cache.get(key);
    if (cached && Date.now() - cached.timestamp < CACHE_DURATION) {
      cache.delete(key);
      cache.set(key, cached);
      return cached.data;
    }
    const data = await fetchFn();
    if (cache.size >= MAX_CACHE_SIZE) {
      const oldest = cache.keys().next().value;
      cache.delete(oldest);
    }
    cache.set(key, { data, timestamp: Date.now() });
    return data;
  }

  // Discover content by streaming service and filters
  async discoverContent({ service, type = 'movie', genre = null, keywords = null, excludeKeywords = null, originCountry = null, originalLanguage = null, minRating = 0, voteCountFloor = null, hiddenGems = false, maxCertification = null, maxPages = null, dateGte = null, dateLte = null }) {
    const cacheKey = `discover-${service}-${type}-${genre}-${keywords}-${excludeKeywords}-${originCountry}-${originalLanguage}-${minRating}-${voteCountFloor}-${hiddenGems}-${maxCertification}-${dateGte}-${dateLte}`;

    return this.getCached(cacheKey, async () => {
      const providerId = PROVIDER_IDS[service];
      if (!providerId) throw new Error(`Unknown service: ${service}`);

      // Catalog tuning:
      //   • vote_count.gte = 50 (regular) / 200 (hidden gems) — opens up
      //     deeper-catalog indie / foreign titles. Popularity sort still
      //     buries true noise on its own. Callers can override via
      //     `voteCountFloor` (Anime queries lower it to 20).
      //   • Page caps see `pageCap` below — all pages fire in parallel
      //     so raising the cap costs near-zero extra latency.
      const params = hiddenGems
        ? {
            with_watch_providers: providerId,
            watch_region: 'US',
            sort_by: 'vote_average.desc',
            'vote_average.gte': 7.5,
            'vote_count.gte': 200,
            'popularity.lte': 50
          }
        : {
            with_watch_providers: providerId,
            watch_region: 'US',
            sort_by: 'popularity.desc',
            'vote_average.gte': minRating,
            // voteCountFloor lets specific callers (e.g. Anime queries) relax
            // the default 50-vote floor. Anime catalogs include legit titles
            // with smaller TMDB audiences; the popularity sort still buries
            // noise without the floor.
            'vote_count.gte': voteCountFloor ?? 50
          };

      if (genre) params.with_genres = genre;
      if (keywords) params.with_keywords = keywords;
      // `excludeKeywords` maps to TMDB's `without_keywords` — used by the
      // Comedy-containing queries to suppress stand-up specials so they
      // only ever surface when the user explicitly selects Stand-up.
      if (excludeKeywords) params.without_keywords = excludeKeywords;
      // Origin country / original language — added for Anime mood. TMDB's
      // metadata is inconsistent (some titles have origin_country but not
      // original_language and vice versa), so callers can pass either or
      // both to widen reach.
      if (originCountry) params.with_origin_country = originCountry;
      if (originalLanguage) params.with_original_language = originalLanguage;
      // Certification filter applies to movies only (TV uses a separate rating system)
      if (maxCertification && type === 'movie') {
        params.certification_country = 'US';
        params['certification.lte'] = maxCertification;
      }
      // Runtime filter retired in P2.2 — runtime now displayed on the
      // result card metadata row, not pre-filtered server-side.
      // Decade-mood date range. Movies use primary_release_date, TV uses
      // first_air_date — same logical year filter, different field name.
      if (dateGte || dateLte) {
        const dateField = type === 'tv' ? 'first_air_date' : 'primary_release_date';
        if (dateGte) params[`${dateField}.gte`] = dateGte;
        if (dateLte) params[`${dateField}.lte`] = dateLte;
      }

      const endpoint = type === 'movie' ? '/discover/movie' : '/discover/tv';
      // Page cap priority: explicit caller override > hidden gems (3) >
      // genre-filtered (2 — combined OR query already covers the mood well,
      // 2 pages = 40 titles per service+format) > unfiltered browse (4,
      // widest net for random variety).
      const pageCap = maxPages !== null ? maxPages : hiddenGems ? 3 : genre ? 2 : 4;

      // Fire all pages in parallel from the start. Previously we awaited
      // page 1 to read `total_pages`, then fired remaining pages — two
      // sequential round-trips. Firing 1..pageCap in parallel costs the
      // same wall-time as a single page fetch and lets us raise pageCap
      // without proportionally raising latency. TMDB returns an empty
      // `results` array for over-range pages (no error), so we just keep
      // every fulfilled response and flatten.
      const pageNums  = Array.from({ length: pageCap }, (_, i) => i + 1);
      const responses = await Promise.allSettled(
        pageNums.map(p => this.api.get(endpoint, { params: { ...params, page: p } }))
      );

      return responses
        .filter(r => r.status === 'fulfilled')
        .flatMap(r => r.value.data.results.map(item => this.normalizeContent(item, type, service)));
    });
  }

  // Get genre list
  async getGenres(type = 'movie') {
    const cacheKey = `genres-${type}`;
    
    return this.getCached(cacheKey, async () => {
      const endpoint = type === 'movie' ? '/genre/movie/list' : '/genre/tv/list';
      const response = await this.api.get(endpoint);
      return response.data.genres;
    });
  }

  // Normalize content format
  normalizeContent(item, type, service) {
    const isMovie = type === 'movie';
    const dateStr = isMovie ? item.release_date : item.first_air_date;
    const year = dateStr ? new Date(dateStr).getFullYear() : null;

    return {
      id: item.id,
      title: isMovie ? item.title : item.name,
      year: Number.isFinite(year) ? year : null,
      releaseDate: dateStr || null,
      rating: parseFloat((item.vote_average || 0).toFixed(1)),
      votes: this.formatVotes(item.vote_count || 0),
      description: item.overview || '',
      genres: item.genre_ids || [],
      posterPath: item.poster_path,
      service: service,
      type: isMovie ? 'Movie' : 'Series',
      popularity: item.popularity || 0
    };
  }

  // Format vote count (e.g., 1234 -> "1.2K")
  formatVotes(count) {
    if (count >= 1000000) {
      return `${(count / 1000000).toFixed(1)}M`;
    }
    if (count >= 1000) {
      return `${(count / 1000).toFixed(1)}K`;
    }
    return count.toString();
  }

  // Fetch movies currently playing in US theaters.
  // Uses the dedicated /movie/now_playing endpoint (TMDB-managed list) and applies
  // a 45-day client-side guard to drop anything older than a typical theatrical run.
  // Cache is keyed by calendar date so it auto-invalidates at midnight without
  // requiring a longer TTL — stale listings across days are the main failure mode.
  async getNowPlaying() {
    const dateStr = new Date().toISOString().split('T')[0]; // 'YYYY-MM-DD'
    const cacheKey = `now-playing-${dateStr}`;
    return this.getCached(cacheKey, async () => {
      const today = new Date();
      // 45 days — covers wide releases + limited expansions without surfacing
      // films that have almost certainly left theaters (90 days was too broad).
      const cutoff = new Date(today.getTime() - 45 * 24 * 60 * 60 * 1000);

      const first = await this.api.get('/movie/now_playing', {
        params: { language: 'en-US', region: 'US', page: 1 }
      });
      // Cap at 3 pages — US theatrical slate rarely exceeds ~60 active titles.
      const totalPages = Math.min(first.data.total_pages, 3);

      // Page 1 already fetched — collect remaining pages without re-hitting page 1.
      const remainingNums = Array.from({ length: Math.max(0, totalPages - 1) }, (_, i) => i + 2);
      const remaining = await Promise.allSettled(
        remainingNums.map(p => this.api.get('/movie/now_playing', {
          params: { language: 'en-US', region: 'US', page: p }
        }))
      );

      const allPages = [
        first,
        ...remaining.filter(r => r.status === 'fulfilled').map(r => r.value)
      ];

      return allPages.flatMap(res =>
        res.data.results
          .filter(item => {
            const releaseDate = new Date(item.release_date);
            return releaseDate >= cutoff && releaseDate <= today;
          })
          // All items from this endpoint are TMDB-curated as currently playing.
          .map(item => ({ ...this.normalizeContent(item, 'movie', 'In Theaters'), verifiedTheater: true }))
      );
    });
  }

  // Check if a movie belongs to a collection and return full franchise parts
  async getMovieCollection(movieId) {
    const cacheKey = `collection-${movieId}`;
    return this.getCached(cacheKey, async () => {
      const movieRes = await this.api.get(`/movie/${movieId}`);
      const collectionInfo = movieRes.data.belongs_to_collection;
      if (!collectionInfo) return null;

      const colRes = await this.api.get(`/collection/${collectionInfo.id}`);
      const parts = colRes.data.parts
        .map(p => ({ id: p.id, title: p.title, year: p.release_date ? new Date(p.release_date).getFullYear() : null }))
        .filter(p => p.year)
        .sort((a, b) => a.year - b.year);

      return { name: colRes.data.name, parts };
    });
  }

  // Theater mode with certification filter (family-friendly path).
  // Uses /discover/movie with theatrical release types so TMDB-side cert filtering works
  // (the /movie/now_playing endpoint doesn't support certification params).
  // Date window mirrors getNowPlaying: 45 days.
  // Cross-references the curated /movie/now_playing list to tag verifiedTheater items —
  // discover results confirmed by TMDB's own list are weighted higher in the picker.
  async getNowPlayingWithOptions({ maxCertification = null } = {}) {
    const dateStr = new Date().toISOString().split('T')[0];
    const cacheKey = `now-playing-opts-${dateStr}-${maxCertification}`;
    return this.getCached(cacheKey, async () => {
      const today = new Date();
      const cutoff = new Date(today.getTime() - 45 * 24 * 60 * 60 * 1000);

      const params = {
        with_release_type: '2|3',   // 2 = limited theatrical, 3 = theatrical
        region: 'US',
        'primary_release_date.gte': cutoff.toISOString().split('T')[0],
        'primary_release_date.lte': today.toISOString().split('T')[0],
        sort_by: 'popularity.desc',
        'vote_count.gte': 10,       // low floor — new releases accumulate votes slowly
      };

      if (maxCertification) {
        params.certification_country = 'US';
        params['certification.lte'] = maxCertification;
      }

      // Fetch discover pages and TMDB's curated now_playing list in parallel.
      // The now_playing IDs are used to tag verifiedTheater — items on both lists
      // are more confidently still screening and get a weight boost in the picker.
      const [first, npCheck] = await Promise.allSettled([
        this.api.get('/discover/movie', { params: { ...params, page: 1 } }),
        this.api.get('/movie/now_playing', { params: { language: 'en-US', region: 'US', page: 1 } }),
      ]);

      if (first.status === 'rejected') throw first.reason;

      const verifiedIds = new Set(
        npCheck.status === 'fulfilled'
          ? npCheck.value.data.results.map(m => m.id)
          : []
      );

      // 3 pages is plenty for a filtered 45-day US theatrical window
      const totalPages = Math.min(first.value.data.total_pages, 3);
      const remainingNums = Array.from({ length: Math.max(0, totalPages - 1) }, (_, i) => i + 2);
      const remaining = await Promise.allSettled(
        remainingNums.map(p => this.api.get('/discover/movie', { params: { ...params, page: p } }))
      );

      const allPages = [
        first.value,
        ...remaining.filter(r => r.status === 'fulfilled').map(r => r.value)
      ];
      return allPages.flatMap(res =>
        res.data.results.map(item => ({
          ...this.normalizeContent(item, 'movie', 'In Theaters'),
          verifiedTheater: verifiedIds.has(item.id),
        }))
      );
    });
  }

  // Fetch US certification (G/PG/PG-13/R) and wide-vs-limited release type for a movie.
  // Used to enrich the theater result card without bloating the main catalog fetch.
  async getMovieReleaseInfo(movieId) {
    const cacheKey = `release-info-${movieId}`;
    return this.getCached(cacheKey, async () => {
      const res = await this.api.get(`/movie/${movieId}/release_dates`);
      const usEntry = res.data.results?.find(r => r.iso_3166_1 === 'US');
      if (!usEntry?.release_dates?.length) return null;

      // type 3 = theatrical (wide), type 2 = limited theatrical
      const theatricals = usEntry.release_dates.filter(r => r.type === 3 || r.type === 2);
      const wide    = theatricals.find(r => r.type === 3);
      const limited = theatricals.find(r => r.type === 2);
      const best    = wide || limited;

      // Prefer cert from the theatrical entry; fall back to any cert on record.
      const certification = best?.certification ||
        usEntry.release_dates.find(r => r.certification)?.certification || null;

      return {
        certification: certification || null,
        isWideRelease: !!wide,
      };
    });
  }

  // Fetch runtime data for the pick card metadata row (P2.2).
  //
  // Movies return `{ runtimeMin: 102 }` — total runtime in minutes.
  // Series return `{ episodes: 8, avgEpisodeMin: 45 }` — episode count and
  // average episode length. TMDB's episode_run_time is an array (some shows
  // vary widely); we use the median so a single 90-min finale doesn't skew.
  //
  // Returns null if the fetch fails — the card just renders without runtime
  // (graceful degradation, no broken layout).
  async getRuntimeInfo(id, type = 'movie') {
    const endpoint = type === 'tv' ? 'tv' : 'movie';
    const cacheKey = `runtime-${endpoint}-${id}`;
    return this.getCached(cacheKey, async () => {
      try {
        const res = await this.api.get(`/${endpoint}/${id}`);
        if (type === 'movie') {
          const r = parseInt(res.data?.runtime, 10);
          return Number.isFinite(r) && r > 0 ? { runtimeMin: r } : null;
        }
        const episodes = parseInt(res.data?.number_of_episodes, 10);
        const runtimes = Array.isArray(res.data?.episode_run_time)
          ? res.data.episode_run_time.filter(n => Number.isFinite(n) && n > 0)
          : [];
        // Median runtime — robust against outlier episode lengths.
        let avgEpisodeMin = null;
        if (runtimes.length > 0) {
          const sorted = [...runtimes].sort((a, b) => a - b);
          avgEpisodeMin = sorted[Math.floor(sorted.length / 2)];
        }
        return {
          episodes:       Number.isFinite(episodes) && episodes > 0 ? episodes : null,
          avgEpisodeMin,
        };
      } catch (e) {
        console.warn('[TMDB] getRuntimeInfo failed:', e.message);
        return null;
      }
    });
  }

  // Count new releases ("dropped this week") matching the user's top genres
  // and currently-selected services. Used by the "New in your genres" home
  // screen card (PM roadmap 3.2). Returns just the count via `total_results`
  // — we don't need the actual items, only the headline number for the card.
  // The card's tap behavior re-runs the normal pickContent flow.
  async getNewReleasesCount({ services = [], genreIds = [], days = 7 } = {}) {
    if (!Array.isArray(genreIds) || genreIds.length === 0) return 0;
    if (!Array.isArray(services) || services.length === 0) return 0;

    const providerIds = services
      .map(s => PROVIDER_IDS[s])
      .filter(Boolean)
      .join('|'); // TMDB OR query — title needs to be on ANY of these services
    if (!providerIds) return 0;

    // Date floor — last N days. UTC midnight to keep the cache stable
    // through the day instead of inching forward minute-by-minute.
    const floor = new Date();
    floor.setUTCHours(0, 0, 0, 0);
    floor.setUTCDate(floor.getUTCDate() - days);
    const floorStr = floor.toISOString().slice(0, 10);

    const cacheKey = `newrel-${providerIds}-${genreIds.join(',')}-${floorStr}`;
    return this.getCached(cacheKey, async () => {
      try {
        // Count movies + tv separately; sum total_results for the headline.
        const [m, tv] = await Promise.all([
          this.api.get('/discover/movie', { params: {
            with_watch_providers: providerIds,
            watch_region: 'US',
            sort_by: 'primary_release_date.desc',
            'primary_release_date.gte': floorStr,
            with_genres: genreIds.join('|'),
            'vote_count.gte': 5, // light floor — very new titles have few votes
            page: 1,
          }}),
          this.api.get('/discover/tv', { params: {
            with_watch_providers: providerIds,
            watch_region: 'US',
            sort_by: 'first_air_date.desc',
            'first_air_date.gte': floorStr,
            with_genres: genreIds.join('|'),
            'vote_count.gte': 5,
            page: 1,
          }}),
        ]);
        return (m.data?.total_results || 0) + (tv.data?.total_results || 0);
      } catch (e) {
        console.warn('[TMDB] getNewReleasesCount failed:', e.message);
        return 0;
      }
    });
  }

  // Live match-count estimate for the sticky CTA bar summary line (spec
  // §3.3). Fires one page:1 discover call per selected format (Movie/Series),
  // summing total_results across the selected services in a single OR query
  // each — an ESTIMATE, not the exact pick-flow result count (it doesn't
  // dedupe titles across services or apply the client-side post-filter
  // pickContent uses for hidden gems). Good enough for "does loosening a
  // filter help" feedback, not meant to be pixel-exact.
  //
  // Unlike getNewReleasesCount, failures are NOT swallowed into 0 — the
  // caller needs to tell "genuinely zero matches" apart from "the fetch
  // failed," so it can keep showing the last known count instead of
  // flashing a false "no matches" message. Routes through the same bounded
  // LRU cache as every other discover call.
  async getMatchCount({ services = [], formats = ['Movie', 'Series'], genreIds = [], minRating = 0, maxCertification = null } = {}) {
    if (!Array.isArray(services) || services.length === 0) return 0;
    if (!Array.isArray(formats) || formats.length === 0) return 0;

    const providerIds = services.map(s => PROVIDER_IDS[s]).filter(Boolean);
    if (providerIds.length === 0) return 0;

    const cacheKey = `matchcount-${providerIds.join(',')}-${formats.join(',')}-${genreIds.join(',')}-${minRating}-${maxCertification}`;
    return this.getCached(cacheKey, async () => {
      const baseParams = {
        with_watch_providers: providerIds.join('|'),
        watch_region: 'US',
        'vote_average.gte': minRating,
        'vote_count.gte': 50,
        page: 1,
      };
      if (genreIds.length > 0) baseParams.with_genres = genreIds.join('|');

      const queries = [];
      if (formats.includes('Movie')) {
        const params = { ...baseParams };
        if (maxCertification) {
          params.certification_country = 'US';
          params['certification.lte'] = maxCertification;
        }
        queries.push(this.api.get('/discover/movie', { params }));
      }
      if (formats.includes('Series')) {
        queries.push(this.api.get('/discover/tv', { params: baseParams }));
      }

      // Let a failure propagate — getCached won't cache a rejected promise,
      // and the caller (App.js) falls back to the last known good count
      // instead of treating "fetch failed" as "zero matches".
      const responses = await Promise.all(queries);
      return responses.reduce((sum, r) => sum + (r.data?.total_results || 0), 0);
    });
  }

  // "More like this" (Watch History spec §4.5) — seeds recommendations from
  // a title the user watched, filtered down to titles available on one of
  // their currently-selected services. TMDB's recommendations endpoint
  // doesn't carry provider data, so each candidate's own watch/providers is
  // checked individually — fired in PARALLEL (not sequential) so a single
  // tap doesn't wait on up to 20 round trips; the list is naturally short
  // (page 1 only), so this is a burst, not a sustained load. Stops at the
  // first `maxResults` available matches, in the recommendations' own order.
  //
  // Content-rating (certification) filtering is deliberately skipped here —
  // the watch/providers endpoint carries no certification data, and a
  // further per-title fetch would slow down what's a secondary feature for
  // comparatively little benefit. Scoped simplification, same tolerance
  // already accepted for getMatchCount's estimate above.
  async getSimilarTitles(id, type, services = [], maxResults = 5) {
    if (!Array.isArray(services) || services.length === 0) return [];
    const providerIds = new Set(services.map(s => PROVIDER_IDS[s]).filter(Boolean));
    if (providerIds.size === 0) return [];

    const endpoint = type === 'tv' ? 'tv' : 'movie';
    let candidates;
    try {
      const res = await this.api.get(`/${endpoint}/${id}/recommendations`, { params: { page: 1 } });
      candidates = (res.data?.results || []).slice(0, 20);
    } catch (e) {
      console.warn('[TMDB] getSimilarTitles recommendations failed:', e.message);
      return [];
    }
    if (candidates.length === 0) return [];

    const providerChecks = await Promise.allSettled(
      candidates.map(item => this.api.get(`/${endpoint}/${item.id}/watch/providers`))
    );

    const idToServiceName = Object.fromEntries(
      Object.entries(PROVIDER_IDS).map(([name, pid]) => [pid, name])
    );

    const found = [];
    for (let i = 0; i < candidates.length && found.length < maxResults; i++) {
      const check = providerChecks[i];
      if (check.status !== 'fulfilled') continue;
      const flatrate = check.value.data?.results?.US?.flatrate || [];
      const match = flatrate.find(p => providerIds.has(p.provider_id));
      if (!match) continue;
      found.push(this.normalizeContent(candidates[i], endpoint, idToServiceName[match.provider_id] || services[0]));
    }
    return found;
  }

  // Fetch the best YouTube trailer for a title.
  //
  // Returns a video object { key, name } where `key` is the YouTube video ID,
  // or null if no trailer is available. Selection priority:
  //   1. Official YouTube Trailer in English
  //   2. Any YouTube Trailer
  //   3. Official YouTube Teaser
  //   4. Any YouTube Teaser
  // Anything else (Clip, Featurette, Behind the Scenes) is rejected so we
  // don't surface a 30-second bloopers reel as a "trailer".
  //
  // `type` is 'movie' or 'tv' — TMDB exposes the same shape under both.
  async getTrailer(id, type = 'movie') {
    const endpoint = type === 'tv' ? 'tv' : 'movie';
    const cacheKey = `trailer-${endpoint}-${id}`;
    return this.getCached(cacheKey, async () => {
      try {
        const res = await this.api.get(`/${endpoint}/${id}/videos`);
        const youtubes = (res.data.results || []).filter(v => v.site === 'YouTube');
        if (youtubes.length === 0) return null;

        const scoreOf = (v) => {
          // Higher score = better match. Reject non-trailer/teaser entirely.
          let s = 0;
          if (v.type === 'Trailer') s += 100;
          else if (v.type === 'Teaser') s += 50;
          else return -1;
          if (v.official) s += 30;
          if (v.iso_639_1 === 'en') s += 20;
          // Tiebreak by published_at — newer wins (often the "Final Trailer").
          if (v.published_at) s += Math.min(10, Math.floor(new Date(v.published_at).getTime() / 1e12));
          return s;
        };

        const ranked = youtubes
          .map(v => ({ video: v, score: scoreOf(v) }))
          .filter(r => r.score >= 0)
          .sort((a, b) => b.score - a.score);

        if (ranked.length === 0) return null;
        const best = ranked[0].video;
        return { key: best.key, name: best.name };
      } catch (e) {
        console.warn('[TMDB] getTrailer failed:', e.message);
        return null;
      }
    });
  }

  // Get poster URL
  getPosterUrl(path, size = 'w342') {
    if (!path) return null;
    return `https://image.tmdb.org/t/p/${size}${path}`;
  }
}

const tmdbService = new TMDBService();
export default tmdbService;
