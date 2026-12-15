// A model call that fails for a reason that can pass (overloaded, rate limited, a server error, a dropped connection,
// a hang) is made once more inside the same time budget. Errors that cannot pass (400, 401, 403, a refusal) never
// are. Fake client and fake sleep: no network, no waiting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Anthropic from '@anthropic-ai/sdk';
import { createBrain } from '../src/brain.js';

const MODEL = 'test-model';
const NONE = { lang: 'en', reply: 'Hello! I keep track of where things are in your home.', actions: [{ type: 'none' }], show_photos: [] };
const ok = () => ({
  id: 'msg_test',
  type: 'message',
  role: 'assistant',
  model: MODEL,
  stop_reason: 'end_turn',
  content: [{ type: 'text', text: JSON.stringify(NONE) }],
  usage: { input_tokens: 120, output_tokens: 60, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
});
const INPUT = { text: 'hello', catalog: [], places: [] };

const apiError = (status, headers = {}) =>
  Anthropic.APIError.generate(status, { type: 'error', error: { type: 'api_error', message: 'SECRET message text' } }, 'boom', new Headers(headers));

/** responder(callNumber, params, opts) -> message, or throws. Records every request. */
function fakeClient(responder) {
  const calls = [];
  return {
    calls,
    messages: {
      create: async (params, opts) => {
        calls.push({ params: structuredClone(params), opts });
        return responder(calls.length, params, opts);
      },
    },
  };
}

function setup(client, extra = {}) {
  const waits = [];
  const lines = [];
  const brain = createBrain({
    apiKey: 'k',
    model: MODEL,
    client,
    log: (l) => lines.push(l),
    sleep: async (ms) => waits.push(ms),
    ...extra,
  });
  return { brain, waits, lines };
}

// ---- what is tried again ----

test('429, 500, 502, 503 and 529 are tried once more after a short wait, and the second answer is used', async () => {
  for (const status of [429, 500, 502, 503, 529]) {
    const client = fakeClient((n) => {
      if (n === 1) throw apiError(status);
      return ok();
    });
    const { brain, waits, lines } = setup(client);
    const d = await brain.think(INPUT);
    assert.deepEqual(d.actions, [{ type: 'none' }], `status ${status}`);
    assert.equal(client.calls.length, 2, `status ${status}: two calls`);
    assert.equal(waits.length, 1, `status ${status}: one wait`);
    assert.ok(waits[0] <= 1000, `status ${status}: a short wait (${waits[0]} ms)`);
    assert.match(lines[0], new RegExp(`^\\[brain\\] ok \\d+ms attempts=2 .* retries=1 cause=${status}$`));
  }
});

test('a dropped connection is tried again; a connection that hangs is tried again with the rest of the budget', async () => {
  const dropped = fakeClient((n) => {
    if (n === 1) throw new Anthropic.APIConnectionError({ cause: new Error('ECONNRESET') });
    return ok();
  });
  const a = setup(dropped);
  await a.brain.think(INPUT);
  assert.equal(dropped.calls.length, 2);
  assert.match(a.lines[0], /retries=1 cause=network/);

  // The first call hangs: it gets part of the budget only, so the second call still has time.
  const hang = fakeClient((n) => (n === 1 ? new Promise(() => {}) : ok()));
  const b = setup(hang, { timeoutMs: 1600 });
  const t0 = Date.now();
  // 1600 ms is too little to split (a second try needs 1.5 s): the hang takes it all, as before
  await assert.rejects(b.brain.think(INPUT), { code: 'TIMEOUT' });
  assert.equal(hang.calls.length, 1);
  assert.ok(Date.now() - t0 < 2500);

  const budget = 6000;
  const c = setup(fakeClient((n) => (n === 1 ? new Promise(() => {}) : ok())), { timeoutMs: budget });
  const t1 = Date.now();
  const d = await c.brain.think(INPUT);
  const took = Date.now() - t1;
  assert.deepEqual(d.actions, [{ type: 'none' }]);
  assert.equal(c.waits.length, 0, 'a hang is not followed by a wait: the hang was the wait');
  assert.ok(took >= 3000 && took < 4500, `the first call gave up at about 55% of the budget (${took} ms)`);
  assert.match(c.lines[0], /attempts=2 .* retries=1 cause=timeout$/);
});

test('the first call: a little over half of the time for words, all of it with a photo (a full box is a long answer)', async () => {
  const words = fakeClient(() => ok());
  await setup(words).brain.think(INPUT);
  assert.ok(words.calls[0].opts.timeout >= 4500 && words.calls[0].opts.timeout < 6500, `words: ${words.calls[0].opts.timeout} ms`);
  const photo = fakeClient(() => ok());
  await setup(photo).brain.think({ ...INPUT, text: 'garage', images: [{ n: 1, data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), mime: 'image/jpeg' }] });
  assert.ok(photo.calls[0].opts.timeout > 9500, `photo: ${photo.calls[0].opts.timeout} ms`);
});

test('a retry is made at most once: two failures in a row throw the second error', async () => {
  const client = fakeClient((n) => {
    throw apiError(n === 1 ? 500 : 529);
  });
  const { brain, lines } = setup(client);
  await assert.rejects(brain.think(INPUT), (err) => err.code === 'API_ERROR' && err.status === 529);
  assert.equal(client.calls.length, 2);
  assert.match(lines[0], /^\[brain\] error API_ERROR \d+ms attempts=2 .* retries=1 cause=529$/);
});

// ---- what is never tried again ----

test('400, 401, 403, 404 and 422 are never tried again', async () => {
  for (const status of [400, 401, 403, 404, 413, 422]) {
    const client = fakeClient(() => {
      throw apiError(status);
    });
    const { brain, waits, lines } = setup(client);
    await assert.rejects(brain.think(INPUT), (err) => err.code === 'API_ERROR' && err.status === status, `status ${status}`);
    assert.equal(client.calls.length, 1, `status ${status}: one call`);
    assert.equal(waits.length, 0);
    assert.match(lines[0], new RegExp(`retries=0 cause=${status}$`));
  }
});

test('a refusal, an input problem and a missing key are never tried again', async () => {
  const refusal = fakeClient(() => ({ ...ok(), stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'x', explanation: null }, content: [] }));
  await assert.rejects(setup(refusal).brain.think(INPUT), { code: 'REFUSAL' });
  assert.equal(refusal.calls.length, 1);

  const never = fakeClient(() => ok());
  await assert.rejects(setup(never).brain.think({ text: 'hi', catalog: [], places: [], images: [{ n: 1, data: Buffer.alloc(3), mime: 'application/pdf' }] }), { code: 'INVALID_INPUT' });
  assert.equal(never.calls.length, 0);
});

// ---- Retry-After, and the time budget ----

test('a short Retry-After is waited for; a long one is not, and the message goes out with the sorry text', async () => {
  const short = fakeClient((n) => {
    if (n === 1) throw apiError(429, { 'retry-after': '2' });
    return ok();
  });
  const a = setup(short);
  await a.brain.think(INPUT);
  assert.deepEqual(a.waits, [2000]);

  const millis = fakeClient((n) => {
    if (n === 1) throw apiError(429, { 'retry-after-ms': '700' });
    return ok();
  });
  const b = setup(millis);
  await b.brain.think(INPUT);
  assert.deepEqual(b.waits, [700]);

  const long = fakeClient(() => {
    throw apiError(429, { 'retry-after': '30' });
  });
  const c = setup(long);
  await assert.rejects(c.brain.think(INPUT), (err) => err.status === 429);
  assert.equal(long.calls.length, 1, 'no second call: 30 s would be far over the budget');
  assert.deepEqual(c.waits, []);
});

test('no retry when the wait and a second call no longer fit the budget (also for input.budgetMs)', async () => {
  const client = fakeClient(() => {
    throw apiError(500);
  });
  const { brain } = setup(client, { timeoutMs: 1800 }); // a second try needs 1.5 s after the wait
  await assert.rejects(brain.think(INPUT), { code: 'API_ERROR' });
  assert.equal(client.calls.length, 1);

  // A call that fails late: 1.2 s of a 2.5 s budget are gone, a second call would need 1.5 s more.
  const late = fakeClient(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    throw apiError(500);
  });
  const b = setup(late);
  await assert.rejects(b.brain.think({ ...INPUT, budgetMs: 2500 }), { code: 'API_ERROR' });
  assert.equal(late.calls.length, 1, 'a message that already used most of its time is not given a second try');
});

test('input.budgetMs shortens the time for one message, never lengthens it, and never goes under 2.5 s', async () => {
  // (a first call is limited to 55% of the time when a second one would still fit, so the numbers are not the budgets)
  const limits = [];
  const client = fakeClient((n, p, opts) => {
    limits.push(opts.timeout);
    return ok();
  });
  const { brain } = setup(client, { timeoutMs: 10_000 });
  await brain.think({ ...INPUT, budgetMs: 4000 });
  await brain.think({ ...INPUT, budgetMs: 60_000 });
  await brain.think({ ...INPUT, budgetMs: 100 });
  await brain.think({ ...INPUT, budgetMs: 'soon' });
  await brain.think({ ...INPUT, budgetMs: 0 });
  assert.ok(limits[0] <= 4000 && limits[0] > 3500, `4 s is too little to split: ${limits[0]}`);
  assert.ok(limits[1] <= 5600 && limits[1] > 5000, `60 s is cut to the 10 s of the brain, first call 55%: ${limits[1]}`);
  assert.ok(limits[2] >= 2400 && limits[2] <= 2500, `100 ms is raised to 2.5 s: ${limits[2]}`);
  assert.ok(limits[3] <= 5600 && limits[3] > 5000, `junk is ignored: ${limits[3]}`);
  assert.ok(limits[4] >= 2400 && limits[4] <= 2500, `0 means the time is gone, the floor of 2.5 s applies: ${limits[4]}`);
});

test('a second try after invalid output still works, and both second chances can be used in one message', async () => {
  const client = fakeClient((n) => {
    if (n === 1) throw apiError(503);
    if (n === 2) return { ...ok(), content: [{ type: 'text', text: 'not json' }] };
    return ok();
  });
  const { brain, lines } = setup(client);
  const d = await brain.think(INPUT);
  assert.deepEqual(d.actions, [{ type: 'none' }]);
  assert.equal(client.calls.length, 3);
  assert.match(lines[0], /attempts=3 /);
});

// ---- logs ----

test('the log line has counts and a status only: never message text', async () => {
  const client = fakeClient((n) => {
    if (n === 1) throw apiError(500);
    throw apiError(500);
  });
  const { brain, lines } = setup(client);
  await assert.rejects(brain.think({ ...INPUT, text: 'my secret passport is in the safe' }));
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /secret|passport|safe|boom/i);
});
