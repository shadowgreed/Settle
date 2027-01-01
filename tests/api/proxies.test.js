const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const { call, reset, state } = require('./helpers');

beforeEach(reset);

const tmdb = (_p, q) => call('tmdb.js', { query: { _p, ...q } });
const wm = (_p, q) => call('watchmode.js', { query: { _p, ...q } });

test('tmdb: every endpoint the client uses is allowed', async () => {
  for (const p of [
    'discover/movie', 'discover/tv', 'genre/movie/list', 'genre/tv/list', 'movie/now_playing',
    'movie/12', 'tv/12', 'movie/12/recommendations', 'tv/12/recommendations', 'movie/12/videos',
    'tv/12/videos', 'movie/12/watch/providers', 'tv/12/watch/providers', 'movie/12/release_dates',
    'collection/12',
  ]) {
    assert.equal((await tmdb(p)).statusCode, 200, p);
    assert.equal(new URL(state.fetched.pop()).pathname, `/3/${p}`);
  }
});

test('tmdb: paths that escape the allowed endpoints are refused', async () => {
  for (const p of [
    'movie/../configuration', 'movie/%2e%2e/configuration', 'movie/.%2e/search/multi',
    'movie/1?x=1', 'movie/1#', 'movie/1/', 'discover/movie\n', 'account', '', ['movie/1'],
  ]) {
    assert.equal((await tmdb(p)).statusCode, 403, String(p));
  }
  assert.deepEqual(state.fetched, []);
});

test('tmdb: keeps real filters, drops api_key and unknown params', async () => {
  await tmdb('discover/movie', { 'vote_average.gte': '7', api_key: 'MINE', append_to_response: 'x' });
  const q = new URL(state.fetched[0]).searchParams;
  assert.equal(q.get('vote_average.gte'), '7');
  assert.deepEqual(q.getAll('api_key'), ['SECRET']);
  assert.equal(q.has('append_to_response'), false);
});

test('tmdb: is rate limited', async () => {
  state.limited = true;
  const res = await tmdb('movie/1');
  assert.equal(res.statusCode, 429);
  assert.equal(res.headers['Retry-After'], '7');
  assert.deepEqual(state.fetched, []);
});

test('watchmode: only search and title sources', async () => {
  assert.equal((await wm('search', { search_field: 'tmdb_movie_id', search_value: '1' })).statusCode, 200);
  assert.equal((await wm('title/123/sources', { regions: 'US' })).statusCode, 200);
  state.fetched.length = 0;
  for (const p of ['title/../status', 'title/1/sources?a=b', 'searchx', 'title/1', ['search']]) {
    assert.equal((await wm(p)).statusCode, 403, String(p));
  }
  assert.deepEqual(state.fetched, []);
});
