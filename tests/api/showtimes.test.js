const test = require('node:test');
const assert = require('node:assert');
const { call, reset, state } = require('./helpers');

test.beforeEach(() => { reset(); delete process.env.SHOWTIMES_DAILY_LIMIT; });
const look = (n, q = { zip: '94110' }) => call('showtimes', { query: { movie: `Film ${n}`, ...q } });
const paid = () => state.fetched.filter((u) => u.includes('serpapi')).length;

test('app-wide daily cap stops paid searches, cached ones still work', async () => {
  process.env.SHOWTIMES_DAILY_LIMIT = '2';
  for (const n of [1, 2]) { state.uid = `u${n}`; assert.strictEqual((await look(n)).statusCode, 200); }
  state.uid = 'u3';
  const r = await look(3);
  assert.strictEqual(r.statusCode, 503);
  assert.strictEqual(r.headers['Cache-Control'], 'no-store');
  assert.strictEqual(paid(), 2);
  assert.strictEqual((await look(1)).statusCode, 200);
  assert.strictEqual(paid(), 2);
});

test('one visitor cannot use up the whole day', async () => {
  for (let n = 0; n < 70; n++) await look(n);
  assert.strictEqual(paid(), 60);
  state.uid = null;
  assert.strictEqual((await look('x')).statusCode, 200);
});

test('still capped when Redis is down, and 0 switches searches off', async () => {
  state.redisDown = true;
  for (let n = 0; n < 70; n++) await look(`d${n}`);
  assert.strictEqual(paid(), 60);
  state.redisDown = false;
  process.env.SHOWTIMES_DAILY_LIMIT = '0';
  state.uid = 'zero';
  assert.strictEqual((await look('z')).statusCode, 503);
});

test('exact coordinates never leave the server', async () => {
  process.env.GOOGLE_GEOCODING_KEY = 'SECRET';
  await look(1, { lat: '37.774929', lng: '-122.419416' });
  assert.ok(state.fetched.some((u) => u.includes('37.77%2C-122.42')));
  assert.ok(!state.fetched.join().includes('37.7749'));
  assert.strictEqual((await look(1, {})).statusCode, 400);
});
