const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const { call, reset, state, store } = require('./helpers');

beforeEach(reset);

const FCM = 'https://fcm.googleapis.com/fcm/send/';
const push = (action, body) => call('push/[action].js', { method: 'POST', query: { action }, body });
const subscribe = (endpoint, extra) =>
  push('subscribe', { subscription: { endpoint, keys: { p256dh: 'a', auth: 'b' } }, ...extra });
const notify = (body) => call('ballot/notify.js', {
  method: 'POST', body: { eventType: 'ballot_sent', titleName: 'Heat', senderName: 'Sam', ...body },
});

test('subscribe: accepts the browser push services', async () => {
  for (const e of [
    `${FCM}abc`, 'https://updates.push.services.mozilla.com/wpush/v2/x',
    'https://web.push.apple.com/x', 'https://wns2-by3p.notify.windows.com/w/?token=x',
  ]) assert.equal((await subscribe(e)).statusCode, 200, e);
});

test('subscribe: refuses any other destination', async () => {
  for (const e of [
    'https://169.254.169.254/latest', 'https://example.com/x', 'http://fcm.googleapis.com/x',
    'https://fcm.googleapis.com.evil.test/x', 'https://fcm.googleapis.com@evil.test/x',
    'https://fcm.googleapis.com:8443/x', 'https://evilnotify.windows.com/x', 'nope', null,
    FCM + 'x'.repeat(1100),
  ]) assert.equal((await subscribe(e)).statusCode, 400, String(e));
  assert.equal(store.size, 0);
});

test('subscribe: keeps the 10 newest devices', async () => {
  for (let i = 0; i < 25; i++) await subscribe(FCM + i);
  const { subs } = store.get('push:u:u1');
  assert.deepEqual(subs.map((s) => s.endpoint), Array.from({ length: 10 }, (_, i) => `${FCM}${i + 15}`));
});

test('subscribe, unsubscribe, watch-loop and notify are rate limited', async () => {
  state.limited = true;
  assert.equal((await subscribe(`${FCM}a`)).statusCode, 429);
  assert.equal((await push('unsubscribe', { endpoint: `${FCM}a` })).statusCode, 429);
  assert.equal((await push('watch-loop', { titleName: 'Heat' })).statusCode, 429);
  assert.equal((await notify({ partnerUid: 'u2' })).statusCode, 429);
  assert.equal(store.size, 0);
});

test('unsubscribe removes the device', async () => {
  await subscribe(`${FCM}a`);
  assert.equal((await push('unsubscribe', { endpoint: `${FCM}a` })).statusCode, 200);
  assert.equal(store.has('push:u:u1'), false);
});

test('notify: reaches a linked partner, with a send timeout', async () => {
  state.uid = 'u2';
  await subscribe(`${FCM}a`, { partnerUid: 'u1' });
  state.uid = 'u1';
  assert.equal((await notify({ partnerUid: 'u2' })).body.sent, 1);
  assert.equal(state.pushed[0].opts.timeout, 5000);
});

test('notify: does not reach someone who has not linked back', async () => {
  state.uid = 'u2';
  await subscribe(`${FCM}a`, { partnerUid: 'someone-else' });
  state.uid = 'u1';
  assert.equal((await notify({ partnerUid: 'u2' })).body.skipped, 'not_delivered');
  assert.equal((await notify({ partnerUid: 'u2', eventType: 'constructor' })).statusCode, 400);
  assert.deepEqual(state.pushed, []);
});

test('bad endpoints stored before the check are never sent to', async () => {
  const bad = { endpoint: 'https://169.254.169.254/x', keys: {} };
  store.set('push:u:u2', { partnerUid: 'u1', subs: [bad, { endpoint: `${FCM}ok`, keys: {} }] });
  assert.equal((await notify({ partnerUid: 'u2' })).body.sent, 1);
  assert.equal(state.pushed[0].sub.endpoint, `${FCM}ok`);
});
