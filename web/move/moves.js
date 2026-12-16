// What happens to the boxes of a move on the page, apart from how it looks.
// A step shows at once and is sent afterwards. Every box has its own line of
// waiting changes, one at a time. Two people with the same box: what does not
// clash is sent again by itself, what does clash is shown to the person.
// No connection: the changes wait, also over a reload, and go out in order.

export const STATES = ['planned', 'packed', 'arrived', 'unpacked'];
export const STEP_TEXT = {
  planned: 'is back on the list', packed: 'is packed', arrived: 'is here', unpacked: 'is unpacked',
};

const RETRY = [2000, 4000, 8000, 15000];
const POLL = 3000;
const UNDO = 8000;
const MOVED = 4000;
const KEEP_WAITING = 12 * 3600e3;

export const numberOf = (name) => /\d+/.exec(name ?? '')?.[0] ?? '';
export const isHere = (box) => box.state === 'arrived' || box.state === 'unpacked';
export const nextState = (state, direction = 1) => STATES[STATES.indexOf(state) + direction] ?? null;

export function ago(at, now = Date.now()) {
  const minutes = Math.floor((now - at) / 60000);
  if (!at || minutes < 1) return 'just now';
  if (minutes < 60) return minutes === 1 ? '1 minute ago' : `${minutes} minutes ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours === 1 ? '1 hour ago' : `${hours} hours ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

const fold = (text) => String(text ?? '').trim().toLowerCase();
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
const fieldOf = (patch) => ['state', 'room', 'fragile', 'add', 'remove'].find((name) => name in patch);

function applied(box, op) {
  const { patch } = op;
  const next = { ...box, at: op.at, by: 'You' };
  if ('state' in patch) next.state = patch.state;
  if ('room' in patch) next.room = patch.room;
  if ('fragile' in patch) next.fragile = patch.fragile;
  if (patch.add) next.things = [...box.things, ...patch.add.map((name, i) => ({ id: `new-${op.id}-${i}`, name, waiting: true }))];
  if ('remove' in patch) next.things = box.things.filter((thing) => thing.id !== patch.remove);
  return next;
}

// Is the box already the way this change wants it?
function settled(op, box) {
  const { patch } = op;
  if ('state' in patch) return box.state === patch.state;
  if ('room' in patch) return fold(box.room) === fold(patch.room);
  if ('fragile' in patch) return Boolean(box.fragile) === Boolean(patch.fragile);
  if ('remove' in patch) return !box.things.some((thing) => thing.id === patch.remove);
  // Added things: only after a first try, whose answer may have been lost.
  return Boolean(op.tried) && patch.add.every((name) => box.things.some((thing) => fold(thing.name) === fold(name)));
}

// Somebody else changed the very thing that this change started from.
function clashes(op, box) {
  if ('state' in op.patch) return box.state !== op.base;
  if ('room' in op.patch) return fold(box.room) !== fold(op.base);
  return false;
}

export function createMoveStore(source, {
  storage = null, now = Date.now, later = setTimeout, cancel = clearTimeout, visible = () => true,
} = {}) {
  let status = 'loading';
  let server = new Map();
  let found = [];
  let ops = [];
  let offline = false;
  let wasOffline = false;
  let tries = 0;
  let line = '';
  let undo = null;
  let undoTimer = null;
  let cycleTimer = null;
  let loading = null;
  let running = false;
  let restored = false;
  let clock = 0;
  let opId = 0;
  const conflicts = new Map();
  const sending = new Set();
  const moved = new Map();
  const touched = new Map();
  const listeners = new Set();
  let snapshot = null;

  const key = () => `move-waiting-${source.mode ?? 'home'}`;

  function save() {
    try {
      if (ops.length) storage?.setItem(key(), JSON.stringify(ops));
      else storage?.removeItem(key());
    } catch { /* a full or closed storage must not stop the move */ }
  }

  function restore() {
    restored = true;
    try {
      const kept = JSON.parse(storage?.getItem(key()) ?? '[]');
      ops = [...kept.filter((op) => now() - op.at < KEEP_WAITING), ...ops]
        .map((op) => ({ ...op, id: (opId += 1) }));
    } catch { /* nothing readable was kept */ }
  }

  function shown(id) {
    const box = server.get(id);
    return box && ops.filter((op) => op.box === id).reduce(applied, box);
  }

  function view() {
    const boxes = [...server.keys()].map((id) => {
      const waiting = ops.some((op) => op.box === id);
      const clash = conflicts.get(id);
      return {
        ...shown(id),
        number: numberOf(server.get(id).name),
        saving: waiting && !offline && !clash,
        waiting: waiting && offline && !clash,
        moved: (moved.get(id) ?? 0) > now(),
        conflict: clash ? { field: fieldOf(clash.patch), mine: clash.patch, theirs: server.get(id) } : null,
      };
    }).sort(byName);
    const rooms = [];
    for (const { room } of boxes) if (room && !rooms.some((name) => fold(name) === fold(room))) rooms.push(room);
    const here = boxes.filter(isHere);
    return {
      status,
      mode: source.mode ?? 'home',
      boxes,
      found,
      rooms,
      hereCount: here.length,
      missing: boxes.filter((box) => box.state === 'packed'),
      toPack: boxes.filter((box) => box.state === 'planned'),
      checkins: boxes.filter((box) => box.state === 'arrived').sort((a, b) => b.at - a.at).slice(0, 5),
      offline,
      waitingCount: ops.length,
      line,
      undo: undo && { id: undo.id, text: undo.text },
    };
  }

  function emit() {
    snapshot = null;
    for (const listener of listeners) listener();
  }

  function put(box) {
    server.set(box.id, box);
    touched.set(box.id, (clock += 1));
  }

  function forget(id) {
    server.delete(id);
    conflicts.delete(id);
    touched.set(id, (clock += 1));
    ops = ops.filter((op) => op.box !== id);
    if (undo?.id === id) undo = null;
    save();
  }

  function drop(op) {
    ops = ops.filter((other) => other !== op);
    save();
  }

  function schedule(wait) {
    cancel(cycleTimer);
    cycleTimer = running ? later(cycle, wait) : null;
  }

  function lost() {
    if (offline && cycleTimer) return; // the next try is already planned
    offline = true;
    wasOffline = true;
    schedule(RETRY[Math.min(tries, RETRY.length - 1)]);
    tries += 1;
  }

  function reached() {
    offline = false;
    tries = 0;
    if (wasOffline && !ops.length) {
      wasOffline = false;
      line = 'Sent. All boxes are up to date.';
    }
  }

  async function send(id) {
    if (sending.has(id) || conflicts.has(id)) return;
    const op = ops.find((other) => other.box === id);
    if (!op) return;
    const box = server.get(id);
    if (!box) {
      ops = ops.filter((other) => other.box !== id);
      save();
      emit();
      return;
    }
    if (settled(op, box)) {
      drop(op);
      emit();
      await send(id);
      return;
    }
    if (clashes(op, box)) {
      conflicts.set(id, op);
      if (undo?.id === id) undo = null;
      emit();
      return;
    }
    sending.add(id);
    op.tried = true;
    save();
    emit();
    let result;
    try {
      result = await source.change(id, op.patch, box.version);
    } catch (error) {
      sending.delete(id);
      if (error?.status >= 400 && error.status < 500 && ![401, 403, 408, 425, 429].includes(error.status)) {
        drop(op);
        line = `${box.name}: that change was not taken.`;
        emit();
        await send(id);
        return;
      }
      lost();
      emit();
      return;
    }
    sending.delete(id);
    if (result.ok) {
      put(result.box);
      drop(op);
    } else if (result.conflict) {
      if (result.conflict.version === box.version) {
        // Nobody was faster, the step itself is not possible.
        ops = ops.filter((other) => other.box !== id);
        save();
        line = `${box.name}: that step is not possible now.`;
      }
      put(result.conflict);
    } else {
      forget(id);
      line = `${box.name} is not in this move any more.`;
    }
    reached();
    emit();
    await send(id);
  }

  const flush = () => Promise.all([...new Set(ops.map((op) => op.box))].map((id) => send(id)));

  function merge({ boxes = [], found: others = [] }, started) {
    const first = status !== 'ready';
    const fresh = (id) => (touched.get(id) ?? 0) > started;
    const seen = new Set();
    for (const box of boxes) {
      seen.add(box.id);
      const ours = server.get(box.id);
      if (!ours && fresh(box.id)) continue; // removed here while the answer was on its way
      if (ours && (ours.version > box.version || fresh(box.id) || sending.has(box.id))) continue;
      server.set(box.id, box);
      if (first || (ours && ours.version === box.version)) continue;
      // Sent from here, only the answer was lost: no news for this person.
      if (ops.some((op) => op.box === box.id && op.tried && settled(op, box))) continue;
      if (!ours) line = `${box.by ?? 'Somebody'} planned ${box.name}.`;
      else if (ours.state !== box.state) line = `${box.by ?? 'Somebody'}: ${box.name} ${STEP_TEXT[box.state]}.`;
      else continue;
      moved.set(box.id, now() + MOVED);
      if (running) later(emit, MOVED + 20);
    }
    for (const id of [...server.keys()]) if (!seen.has(id) && !fresh(id)) forget(id);
    for (const [id, op] of conflicts) {
      const box = server.get(id);
      if (!box || settled(op, box) || !clashes(op, box)) conflicts.delete(id);
    }
    found = others;
  }

  function load() {
    if (loading) return loading;
    const started = clock;
    loading = (async () => {
      try {
        const answer = await source.load();
        merge(answer, started);
        status = 'ready';
        if (!restored) restore();
        if (ops.every((op) => conflicts.has(op.box))) reached();
      } catch {
        if (status === 'ready') lost();
        else status = 'error';
      }
      loading = null;
      emit();
      if (status === 'ready') await flush();
    })();
    return loading;
  }

  async function cycle() {
    cancel(cycleTimer);
    cycleTimer = null;
    if (visible()) await load();
    if (!cycleTimer) schedule(POLL);
  }

  function change(id, patch, text) {
    const box = shown(id);
    if (!box || conflicts.has(id)) return;
    const field = fieldOf(patch);
    ops.push({ id: (opId += 1), box: id, patch, base: field === 'state' || field === 'room' ? box[field] : null, at: now() });
    save();
    if (text) offerUndo(id, box, patch, text);
    emit();
    if (!offline) send(id);
  }

  function offerUndo(id, box, patch, text) {
    const thing = 'remove' in patch && box.things.find((item) => item.id === patch.remove);
    const back = 'state' in patch ? { state: box.state } : { add: [thing.name] };
    cancel(undoTimer);
    undo = { id, text, back };
    undoTimer = later(() => { undo = null; emit(); }, UNDO);
  }

  function step(id, direction = 1) {
    const box = shown(id);
    const state = box && nextState(box.state, direction);
    if (state) change(id, { state }, `${box.name} ${STEP_TEXT[state]}.`);
  }

  function checkIn(number) {
    const box = [...server.values()].map((one) => shown(one.id)).find((one) => numberOf(one.name) === String(Number(number)));
    if (!box) return { unknown: true };
    if (isHere(box)) return { already: box };
    if (box.state === 'planned') return { notPacked: box };
    step(box.id);
    return { ok: box };
  }

  function keep(id, whose) {
    const op = conflicts.get(id);
    if (!op) return;
    conflicts.delete(id);
    const field = fieldOf(op.patch);
    const theirs = server.get(id);
    const rest = ops.filter((other) => other.box === id && other !== op);
    ops = ops.filter((other) => other.box !== id);
    if (whose === 'mine') {
      if (field === 'state') {
        // One step at a time, also when the other person was two steps away.
        const direction = Math.sign(STATES.indexOf(op.patch.state) - STATES.indexOf(theirs.state));
        for (let state = theirs.state; state !== op.patch.state; state = nextState(state, direction)) {
          ops.push({ id: (opId += 1), box: id, patch: { state: nextState(state, direction) }, base: state, at: now() });
        }
      } else ops.push({ ...op, base: theirs[field], tried: false });
      ops.push(...rest);
    } else ops.push(...rest.filter((other) => fieldOf(other.patch) !== field));
    save();
    emit();
    if (!offline) send(id);
  }

  function takeBack() {
    if (!undo) return;
    const { id, back } = undo;
    undo = null;
    cancel(undoTimer);
    emit();
    change(id, back);
  }

  async function add(input) {
    try {
      const result = await source.add(input);
      if (result.ok) {
        put(result.box);
        found = found.filter((box) => fold(box.name) !== fold(result.box.name));
        if (offline && !ops.length) reached();
        emit();
      }
      return result;
    } catch {
      return { failed: true };
    }
  }

  async function remove(id) {
    const box = server.get(id);
    if (!box) return { ok: true };
    try {
      const result = await source.remove(id, box.version);
      if (result.conflict) {
        put(result.conflict);
        line = `${box.name} was changed a moment ago. Look at it again before you delete it.`;
      } else {
        forget(id);
        line = `${box.name} is off the list. Its things stay saved.`;
      }
      emit();
      return result;
    } catch {
      return { failed: true };
    }
  }

  async function finish() {
    try {
      await source.finish();
      for (const id of [...server.keys()]) forget(id);
      emit();
      await load();
      return { ok: true };
    } catch {
      return { failed: true };
    }
  }

  async function say(text) {
    try {
      const answer = await source.say(text);
      await loading;
      await load();
      return answer;
    } catch {
      return null;
    }
  }

  return {
    get: () => (snapshot ??= view()),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start() {
      running = true;
      return cycle();
    },
    stop() {
      running = false;
      cancel(cycleTimer);
      cancel(undoTimer);
    },
    wake: () => { tries = 0; return cycle(); },
    actions: {
      retry: () => { status = 'loading'; emit(); return load(); },
      step,
      setRoom: (id, room) => room.trim() && fold(room) !== fold(shown(id)?.room) && change(id, { room: room.trim() }),
      setFragile: (id, fragile) => change(id, { fragile }),
      addThings: (id, names) => names.length && change(id, { add: names }),
      removeThing: (id, thing) => change(id, { remove: thing.id }, `${thing.name} is out of ${shown(id).name}.`),
      checkIn, keep, takeBack, add, remove, finish, say,
    },
  };
}
