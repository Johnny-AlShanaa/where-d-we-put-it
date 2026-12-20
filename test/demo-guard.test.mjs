import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clientIp, createDemoGuard, demoApiEnabled, DEMO_PER_IP_LIMIT, DEMO_PER_SESSION_LIMIT, DEMO_WINDOW_MS, DEMO_DAILY_LIMIT } from '../src/demo-guard.js';

const clockAt = (iso) => {
  const clock = { t: Date.parse(iso) };
  return { clock, now: () => clock.t };
};

test('the limits are 60 per address per 10 minutes and 3000 per UTC day', () => {
  assert.equal(DEMO_PER_IP_LIMIT, 60);
  assert.equal(DEMO_WINDOW_MS, 10 * 60 * 1000);
  assert.equal(DEMO_DAILY_LIMIT, 3000);
});

test('demoApiEnabled is true only for DEMO_API=1', () => {
  assert.equal(demoApiEnabled({}), false);
  assert.equal(demoApiEnabled({ DEMO_API: '0' }), false);
  assert.equal(demoApiEnabled({ DEMO_API: 'true' }), false);
  assert.equal(demoApiEnabled({ DEMO_API: '' }), false);
  assert.equal(demoApiEnabled({ DEMO_API: '1' }), true);
});

test('clientIp: the LAST x-forwarded-for entry (the one the one trusted proxy added), else the socket address', () => {
  const req = (headers, remoteAddress) => ({ headers, socket: { remoteAddress } });
  assert.equal(clientIp(req({ 'x-forwarded-for': '10.9.9.9, 203.0.113.7' }, '10.0.0.2')), '203.0.113.7', 'the first entry is what the client claims');
  assert.equal(clientIp(req({ 'x-forwarded-for': '  203.0.113.8  ' }, '10.0.0.2')), '203.0.113.8');
  assert.equal(clientIp(req({ 'x-forwarded-for': ['6.6.6.6, 7.7.7.7', '203.0.113.9'] }, '10.0.0.2')), '203.0.113.9', 'a repeated header: the last value, its last entry');
  assert.equal(clientIp(req({ 'x-forwarded-for': '203.0.113.7,' }, '10.0.0.2')), '203.0.113.7', 'an empty trailing entry is skipped');
  assert.equal(clientIp(req({}, '10.0.0.2')), '10.0.0.2');
  assert.equal(clientIp(req({ 'x-forwarded-for': '' }, '10.0.0.2')), '10.0.0.2');
  assert.equal(clientIp(req({ 'x-forwarded-for': ' , ' }, '10.0.0.2')), '10.0.0.2');
  assert.equal(clientIp({ headers: {}, socket: {} }), 'unknown');
});

test('clientIp: a client that writes its own x-forwarded-for cannot get a new address for every request', () => {
  const req = (claim) => ({ headers: { 'x-forwarded-for': `${claim}, 198.51.100.77` }, socket: { remoteAddress: '10.0.0.2' } });
  const guard = createDemoGuard({ perIp: 3 });
  for (let i = 0; i < 3; i++) assert.equal(guard.check(clientIp(req(`1.1.1.${i}`))).ok, true);
  assert.equal(guard.check(clientIp(req('1.1.1.99'))).ok, false, 'still the same address for the proxy, whatever the client claims');
});

test('one address gets 60 requests per 10 minutes, then a per-address refusal with a wait time', () => {
  const { clock, now } = clockAt('2026-12-14T10:00:00Z');
  const guard = createDemoGuard({ now });
  for (let i = 0; i < 60; i++) {
    assert.equal(guard.check('1.1.1.1').ok, true, `request ${i + 1}`);
    clock.t += 1000;
  }
  const refused = guard.check('1.1.1.1');
  assert.equal(refused.ok, false);
  assert.equal(refused.scope, 'ip');
  assert.ok(refused.retryAfterSec > 0 && refused.retryAfterSec <= 600);
  assert.equal(guard.check('2.2.2.2').ok, true, 'another address is not affected');
});

test('the window slides: after 10 minutes the first requests no longer count', () => {
  const { clock, now } = clockAt('2026-12-14T10:00:00Z');
  const guard = createDemoGuard({ now });
  for (let i = 0; i < 60; i++) guard.check('1.1.1.1');
  assert.equal(guard.check('1.1.1.1').ok, false);
  clock.t += 10 * 60 * 1000 - 1;
  assert.equal(guard.check('1.1.1.1').ok, false, 'still inside the window');
  clock.t += 2;
  assert.equal(guard.check('1.1.1.1').ok, true);
});

test('the global cap is 3000 per UTC day and resets at midnight UTC', () => {
  const { clock, now } = clockAt('2026-12-14T23:00:00Z');
  const guard = createDemoGuard({ now });
  for (let ip = 0; ip < 50; ip++) {
    for (let i = 0; i < 60; i++) assert.equal(guard.check(`10.0.0.${ip}`).ok, true);
  }
  const refused = guard.check('10.0.1.1');
  assert.equal(refused.ok, false);
  assert.equal(refused.scope, 'day');
  assert.ok(refused.retryAfterSec > 0 && refused.retryAfterSec <= 3600, 'about one hour to midnight UTC');

  clock.t = Date.parse('2026-12-15T00:00:01Z');
  assert.equal(guard.check('10.0.1.1').ok, true);
});

test('refused requests do not use up the shared daily budget', () => {
  const { now } = clockAt('2026-12-14T10:00:00Z');
  const guard = createDemoGuard({ now, perIp: 2, daily: 3 });
  assert.equal(guard.check('a').ok, true);
  assert.equal(guard.check('a').ok, true);
  for (let i = 0; i < 50; i++) assert.equal(guard.check('a').scope, 'ip');
  assert.equal(guard.check('b').ok, true, 'the third and last daily request is still available');
  assert.equal(guard.check('c').scope, 'day');
});

// ---- per session ----

test('the session limit is 100 messages per session per day', () => {
  assert.equal(DEMO_PER_SESSION_LIMIT, 100);
});

test('one session gets 100 messages a day, even from many addresses, then a session refusal until midnight UTC', () => {
  const { clock, now } = clockAt('2026-12-14T22:00:00Z');
  const guard = createDemoGuard({ now });
  for (let i = 0; i < 100; i++) assert.equal(guard.check(`10.0.0.${i}`, 'sess-aaaa1111').ok, true, `message ${i + 1}`);
  const refused = guard.check('10.0.0.200', 'sess-aaaa1111');
  assert.equal(refused.ok, false);
  assert.equal(refused.scope, 'session');
  assert.ok(refused.retryAfterSec > 0 && refused.retryAfterSec <= 2 * 3600 + 1, 'about two hours to midnight UTC');

  assert.equal(guard.check('10.0.0.99', 'sess-bbbb2222').ok, true, 'another session is not affected');
  assert.equal(guard.check('10.0.0.99').ok, true, 'no session key: only the address and day limits apply');

  clock.t = Date.parse('2026-12-15T00:00:01Z');
  assert.equal(guard.check('10.0.0.99', 'sess-aaaa1111').ok, true, 'a new day, a new allowance');
});

test('session messages are also limited per address: 60 in 10 minutes is checked first', () => {
  const { now } = clockAt('2026-12-14T10:00:00Z');
  const guard = createDemoGuard({ now });
  for (let i = 0; i < 60; i++) assert.equal(guard.check('1.1.1.1', 'sess-cccc3333').ok, true);
  assert.equal(guard.check('1.1.1.1', 'sess-cccc3333').scope, 'ip');
});

test('a refused session message does not use the address window or the daily budget', () => {
  const { now } = clockAt('2026-12-14T10:00:00Z');
  const guard = createDemoGuard({ now, perSession: 2, perIp: 5, daily: 3 });
  assert.equal(guard.check('a', 's-1').ok, true);
  assert.equal(guard.check('a', 's-1').ok, true);
  for (let i = 0; i < 20; i++) assert.equal(guard.check('a', 's-1').scope, 'session');
  assert.equal(guard.check('a', 's-2').ok, true, 'the address still has room: refused requests were not counted');
  assert.equal(guard.check('b', 's-3').scope, 'day', 'the daily budget of 3 was used by exactly 3 allowed requests');
});

test('the session key is trimmed to a sane length and an empty key means no session limit', () => {
  const { now } = clockAt('2026-12-14T10:00:00Z');
  const guard = createDemoGuard({ now, perSession: 1, perIp: 50, daily: 100 });
  const long = 'k'.repeat(500);
  assert.equal(guard.check('a', long).ok, true);
  assert.equal(guard.check('a', long).scope, 'session');
  for (let i = 0; i < 5; i++) assert.equal(guard.check('a', '').ok, true);
});
