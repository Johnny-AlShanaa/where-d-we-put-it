import test from 'node:test';
import assert from 'node:assert/strict';
import { createMoveStore, ago, nextState, numberOf } from '../web/move/moves.js';

// A server with the same rules as ours: versions, one step at a time.
function makeServer(boxes) {
  const rows = new Map(boxes.map((box, i) => [i + 1, {
    id: i + 1, name: `Box ${i + 1}`, room: 'Kitchen', state: 'packed', fragile: false, things: [], version: 1, by: 'Anna', at: 1000, ...box,
  }]));
  const order = ['planned', 'packed', 'arrived', 'unpacked'];
  const server = {
    rows, down: false, calls: [], hold: null, loseAnswer: false,
    copy: (id) => structuredClone(rows.get(id)),
    set(id, patch, by = 'Anna') { Object.assign(rows.get(id), patch, { by, version: rows.get(id).version + 1 }); },
  };
  const gate = async () => { if (server.hold) await server.hold; if (server.down) throw new Error('offline'); };
  server.source = {
    mode: 'demo',
    async load() { await gate(); return { boxes: [...rows.values()].map((b) => structuredClone(b)), found: server.found ?? [] }; },
    async change(id, patch, version) {
      server.calls.push({ id, patch, version });
      await gate();
      const box = rows.get(id);
      if (!box) return { gone: true };
      if (box.version !== version) return { conflict: server.copy(id) };
      if (patch.state && Math.abs(order.indexOf(patch.state) - order.indexOf(box.state)) !== 1) return { conflict: server.copy(id) };
      if (patch.state) box.state = patch.state;
      if (patch.room) box.room = patch.room;
      if ('fragile' in patch) box.fragile = patch.fragile;
      if (patch.add) box.things.push(...patch.add.map((name) => ({ id: `t${name}`, name })));
      if (patch.remove) box.things = box.things.filter((t) => t.id !== patch.remove);
      box.version += 1; box.by = 'Me'; box.at = 2000;
      if (server.loseAnswer) { server.loseAnswer = false; throw new Error('answer lost'); }
      return { ok: true, box: server.copy(id) };
    },
    async add({ name, room }) { await gate(); const id = rows.size + 1; rows.set(id, { id, name: name ?? `Box ${id}`, room, state: 'planned', fragile: false, things: [], version: 1, by: 'Me', at: 2000 }); return { ok: true, box: server.copy(id) }; },
    async remove(id, version) { await gate(); if (rows.get(id).version !== version) return { conflict: server.copy(id) }; rows.delete(id); return { ok: true }; },
    async finish() { await gate(); rows.clear(); return { ok: true }; },
    async say(text) { await gate(); server.set(1, { state: 'arrived' }, 'You'); return `ok: ${text}`; },
  };
  return server;
}

function makeClock() {
  let time = 1e6; let timers = []; let n = 0;
  const settle = async () => { for (let i = 0; i < 30; i += 1) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };
  return {
    now: () => time,
    later: (fn, ms) => { n += 1; timers.push({ n, fn, at: time + ms }); return n; },
    cancel: (id) => { timers = timers.filter((t) => t.n !== id); },
    settle,
    async pass(ms) {
      const end = time + ms;
      for (;;) {
        const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers = timers.filter((t) => t !== next);
        time = Math.max(time, next.at);
        next.fn();
        await settle();
      }
      time = end;
      await settle();
    },
  };
}

const memory = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k), m }; };

async function open(boxes, options = {}) {
  const server = options.server ?? makeServer(boxes);
  const clock = options.clock ?? makeClock();
  const storage = options.storage ?? memory();
  const store = createMoveStore(server.source, { storage, now: clock.now, later: clock.later, cancel: clock.cancel });
  if (!options.later) { store.start(); await clock.settle(); }
  const box = (id) => store.get().boxes.find((one) => one.id === id);
  return { server, clock, storage, store, box, ...store.actions };
}

test('words for the time and the steps', () => {
  assert.equal(ago(0), 'just now');
  assert.equal(ago(1000, 61000), '1 minute ago');
  assert.equal(ago(1000, 1000 + 12 * 60000), '12 minutes ago');
  assert.equal(ago(1000, 1000 + 3 * 3600e3), '3 hours ago');
  assert.equal(nextState('planned', -1), null);
  assert.equal(nextState('unpacked'), null);
  assert.equal(numberOf('Christmas box'), '');
});

test('a step shows at once and is saved with the version', async () => {
  const p = await open([{}, {}]);
  p.step(1);
  assert.equal(p.box(1).state, 'arrived');
  assert.equal(p.box(1).saving, true);
  assert.equal(p.store.get().undo.text, 'Box 1 is here.');
  await p.clock.settle();
  assert.equal(p.server.rows.get(1).state, 'arrived');
  assert.equal(p.box(1).saving, false);
  assert.equal(p.store.get().hereCount, 1);
});

test('two quick steps on one box go out one after the other', async () => {
  const p = await open([{}]);
  p.step(1); p.step(1);
  assert.equal(p.server.calls.length, 1);
  assert.equal(p.box(1).state, 'unpacked');
  await p.clock.settle();
  assert.deepEqual(p.server.calls.map((c) => c.version), [1, 2]);
  assert.equal(p.server.rows.get(1).state, 'unpacked');
});

test('a change that does not clash is sent again by itself', async () => {
  const p = await open([{}]);
  p.server.set(1, { room: 'Office' });
  p.step(1);
  await p.clock.settle();
  assert.equal(p.server.rows.get(1).state, 'arrived');
  assert.equal(p.box(1).room, 'Office');
  assert.equal(p.box(1).conflict, null);
});

test('somebody else did the same: nothing to say', async () => {
  const p = await open([{}]);
  p.server.set(1, { state: 'arrived' });
  p.step(1);
  await p.clock.settle();
  assert.equal(p.box(1).conflict, null);
  assert.equal(p.box(1).state, 'arrived');
  assert.equal(p.server.calls.length, 1);
});

test('a clash is shown, and both answers work', async () => {
  for (const whose of ['mine', 'theirs']) {
    const p = await open([{}]);
    p.server.set(1, { state: 'planned' });
    p.step(1); // packed to arrived, but the box is planned again
    await p.clock.settle();
    assert.deepEqual(p.box(1).conflict.mine, { state: 'arrived' });
    assert.equal(p.box(1).conflict.theirs.state, 'planned');
    assert.equal(p.server.rows.get(1).state, 'planned');
    p.keep(1, whose);
    await p.clock.settle();
    assert.equal(p.server.rows.get(1).state, whose === 'mine' ? 'arrived' : 'planned');
    assert.equal(p.box(1).conflict, null);
    assert.equal(p.store.get().waitingCount, 0);
  }
});

test('rooms clash too, fragile and things never', async () => {
  const p = await open([{}]);
  p.server.set(1, { room: 'Office', fragile: true });
  p.setRoom(1, 'Bedroom'); p.addThings(1, ['lamp']);
  await p.clock.settle();
  assert.equal(p.box(1).conflict.field, 'room');
  p.keep(1, 'mine');
  await p.clock.settle();
  assert.equal(p.server.rows.get(1).room, 'Bedroom');
  assert.deepEqual(p.server.rows.get(1).things.map((t) => t.name), ['lamp']);
});

test('no connection: changes wait, keep their order and go out later', async () => {
  const p = await open([{}, {}]);
  p.server.down = true;
  p.step(1); await p.clock.settle();
  p.step(2); p.step(1); await p.clock.settle();
  assert.equal(p.store.get().offline, true);
  assert.equal(p.store.get().waitingCount, 3);
  assert.equal(p.box(1).state, 'unpacked');
  assert.equal(p.box(1).waiting, true);
  await p.clock.pass(20000);
  assert.equal(p.store.get().waitingCount, 3);
  p.server.down = false;
  await p.clock.pass(16000);
  assert.equal(p.store.get().waitingCount, 0);
  assert.equal(p.store.get().offline, false);
  assert.equal(p.store.get().line, 'Sent. All boxes are up to date.');
  assert.equal(p.server.rows.get(1).state, 'unpacked');
  assert.equal(p.server.rows.get(2).state, 'arrived');
});

test('the waits get longer: 2, 4, 8, then 15 seconds', async () => {
  const p = await open([{}]);
  const at = []; const load = p.server.source.load;
  p.server.source.load = () => { at.push(p.clock.now()); return load(); };
  p.server.down = true;
  const from = p.clock.now();
  p.step(1); await p.clock.settle();
  await p.clock.pass(60000);
  assert.deepEqual(at.slice(0, 5).map((t) => (t - from) / 1000), [2, 6, 14, 29, 44]);
});

test('waiting changes survive a reload', async () => {
  const one = await open([{}]);
  one.server.down = true;
  one.step(1); await one.clock.settle();
  one.store.stop();
  one.server.down = false;
  const two = await open(null, { server: one.server, clock: one.clock, storage: one.storage });
  await two.clock.settle();
  assert.equal(one.server.rows.get(1).state, 'arrived');
  assert.equal(one.storage.m.size, 0);
});

test('a change that waited over a reload never overwrites somebody silently', async () => {
  const one = await open([{}]);
  one.server.down = true;
  one.step(1); await one.clock.settle();
  one.store.stop();
  one.server.down = false;
  one.server.set(1, { state: 'planned' });
  const two = await open(null, { server: one.server, clock: one.clock, storage: one.storage });
  await two.clock.settle();
  assert.equal(one.server.rows.get(1).state, 'planned');
  assert.equal(two.box(1).conflict.theirs.state, 'planned');
  assert.equal(two.store.get().offline, false);
});

test('the answer got lost, the change did not: it is not done twice', async () => {
  const p = await open([{}]);
  p.server.loseAnswer = true;
  p.addThings(1, ['lamp']);
  await p.clock.settle();
  await p.clock.pass(5000);
  assert.equal(p.server.rows.get(1).things.length, 1);
  assert.equal(p.store.get().waitingCount, 0);
  assert.equal(p.store.get().line, 'Sent. All boxes are up to date.');
});

test('a box that somebody else moved is announced', async () => {
  const p = await open([{}, {}]);
  p.server.set(2, { state: 'arrived' });
  await p.clock.pass(3100);
  assert.equal(p.box(2).state, 'arrived');
  assert.equal(p.box(2).moved, true);
  assert.equal(p.store.get().line, 'Anna: Box 2 is here.');
  await p.clock.pass(5000);
  assert.equal(p.box(2).moved, false);
});

test('an older answer never replaces a newer state', async () => {
  const p = await open([{}]);
  let free; const old = [structuredClone(p.server.rows.get(1))];
  const load = p.server.source.load;
  p.server.source.load = () => new Promise((resolve) => { free = () => resolve({ boxes: old, found: [] }); });
  await p.clock.pass(3000);
  p.step(1); await p.clock.settle();
  free(); await p.clock.settle();
  assert.equal(p.box(1).state, 'arrived');
  p.server.source.load = load;
  await p.clock.pass(3100);
  assert.equal(p.box(1).state, 'arrived');
});

test('undo is a step back, for things too', async () => {
  const p = await open([{ things: [{ id: 'tlamp', name: 'lamp' }] }]);
  p.step(1); await p.clock.settle();
  p.takeBack(); await p.clock.settle();
  assert.equal(p.server.rows.get(1).state, 'packed');
  assert.equal(p.store.get().undo, null);
  p.removeThing(1, { id: 'tlamp', name: 'lamp' });
  assert.equal(p.store.get().undo.text, 'lamp is out of Box 1.');
  await p.clock.settle();
  p.takeBack(); await p.clock.settle();
  assert.equal(p.server.rows.get(1).things[0].name, 'lamp');
  p.step(1); await p.clock.pass(8100);
  assert.equal(p.store.get().undo, null);
});

test('at the door: numbers', async () => {
  const p = await open([{}, { state: 'planned' }, { state: 'arrived', by: 'Anna' }]);
  assert.ok(p.checkIn('12').unknown);
  assert.equal(p.checkIn('3').already.by, 'Anna');
  assert.ok(p.checkIn('2').notPacked);
  assert.ok(p.checkIn(' 01 ').ok);
  await p.clock.settle();
  assert.deepEqual(p.store.get().checkins.map((b) => b.id), [1, 3]);
  assert.equal(p.store.get().missing.length, 0);
});

test('add, remove, finish, and a box that is gone', async () => {
  const p = await open([{}, {}]);
  assert.ok((await p.add({ room: 'Hall' })).ok);
  assert.equal(p.box(3).state, 'planned');
  p.server.set(3, { room: 'Attic' });
  assert.ok((await p.remove(3)).conflict);
  assert.match(p.store.get().line, /Look at it again/);
  assert.ok((await p.remove(3)).ok);
  assert.equal(p.box(3), undefined);
  p.server.rows.delete(2);
  p.step(2); await p.clock.settle();
  assert.equal(p.box(2), undefined);
  assert.match(p.store.get().line, /not in this move/);
  p.server.down = true;
  assert.ok((await p.add({ room: 'Hall' })).failed);
  p.server.down = false;
  assert.ok((await p.finish()).ok);
  assert.equal(p.store.get().boxes.length, 0);
});

test('a first load that fails can be tried again', async () => {
  const server = makeServer([{}]); server.down = true;
  const p = await open(null, { server });
  assert.equal(p.store.get().status, 'error');
  server.down = false;
  await p.retry();
  assert.equal(p.store.get().status, 'ready');
  assert.equal(p.store.get().boxes.length, 1);
});

test('a step that the server never allows does not loop', async () => {
  const p = await open([{}]);
  const change = p.server.source.change;
  p.server.source.change = async (id, patch, version) => { await change(id, {}, -1); return { conflict: p.server.copy(id) }; };
  p.step(1); await p.clock.settle();
  assert.equal(p.server.calls.length, 1);
  assert.equal(p.box(1).state, 'packed');
  assert.match(p.store.get().line, /not possible/);
});

test('the message bar: the answer and the new state', async () => {
  const p = await open([{}]);
  assert.equal(await p.say('box 1 arrived'), 'ok: box 1 arrived');
  assert.equal(p.box(1).state, 'arrived');
  p.server.down = true;
  assert.equal(await p.say('hi'), null);
});
