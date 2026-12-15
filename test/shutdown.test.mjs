import test from 'node:test';
import assert from 'node:assert/strict';
import { createShutdown } from '../src/shutdown.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A server whose open requests end when `finish()` is called. */
function fakeServer({ open = false } = {}) {
  const s = { closed: 0, finish: () => {} };
  s.close = (done) => {
    s.closed += 1;
    if (open) s.finish = done;
    else done();
  };
  return s;
}

function setup(opts = {}) {
  const server = fakeServer(opts);
  const exits = [];
  const lines = [];
  const timers = [];
  const shutdown = createShutdown({
    server,
    maxMs: 500,
    exit: (code) => exits.push(code),
    log: (line) => lines.push(line),
    setTimer: (fn, ms) => timers.push({ fn, ms }),
  });
  return { server, exits, lines, timers, shutdown };
}

test('with nothing to finish the server stops at once, with code 0', async () => {
  const { shutdown, exits, server } = setup();
  await shutdown.stop();
  assert.deepEqual(exits, [0]);
  assert.equal(server.closed, 1);
});

test('a message that was already accepted is finished first', async () => {
  const { shutdown, exits } = setup();
  const turn = Promise.withResolvers();
  shutdown.track(turn.promise);
  const stopped = shutdown.stop();
  await tick();
  assert.deepEqual(exits, []);
  assert.equal(shutdown.running(), 1);
  turn.resolve();
  await stopped;
  assert.deepEqual(exits, [0]);
  assert.equal(shutdown.running(), 0);
});

test('a message that arrives with the last open request is finished too', async () => {
  const { shutdown, exits, server } = setup({ open: true });
  const stopped = shutdown.stop();
  const turn = Promise.withResolvers();
  shutdown.track(turn.promise);
  server.finish();
  await tick();
  assert.deepEqual(exits, []);
  turn.resolve();
  await stopped;
  assert.deepEqual(exits, [0]);
});

test('a failed message does not block the stop, and the caller still sees the failure', async () => {
  const { shutdown, exits } = setup();
  const tracked = shutdown.track(Promise.reject(new Error('boom')));
  await assert.rejects(tracked, /boom/);
  await shutdown.stop();
  assert.deepEqual(exits, [0]);
});

test('work that never ends is given up after the limit', async () => {
  const { shutdown, exits, timers, lines } = setup();
  shutdown.track(new Promise(() => {}));
  const stopped = shutdown.stop();
  await tick();
  assert.equal(timers[0].ms, 500);
  timers[0].fn();
  await stopped;
  assert.deepEqual(exits, [0]);
  assert.match(lines.at(-1), /gave up after 500ms, messages in progress: 1/);
});

test('a second signal changes nothing', async () => {
  const { shutdown, exits, server } = setup();
  await Promise.all([shutdown.stop(), shutdown.stop()]);
  assert.deepEqual(exits, [0]);
  assert.equal(server.closed, 1);
});
