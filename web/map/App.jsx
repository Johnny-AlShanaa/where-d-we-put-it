// The live map of a home: every saved thing is a paper tag in its room. Text the bot and the tag flies; drag a tag and the
// home knows the new place. The first version of this page was built in Shelled, then fitted to the real home here.
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import House from './House.jsx';
import { createDrag } from './drag.mjs';
import { fly, spotOf } from './flight.mjs';
import { placeFor, ROOMS, roomName, roomOf } from './rooms.mjs';
import './App.css';

const TAGS_PER_ROOM = 3; // at most; a low room shows what fits and the rest behind "more"
const POLL_MS = 3000; // a real home changes by text from any phone in it
const UNDO_MS = 8000;
const MAX_FLIGHTS = 6;
const CHIPS = ['The drill is in the car now', 'I lent the spare keys to Sam', 'Where are the passports?'];
const NUMBER = (document.querySelector('meta[name="linq-number"]')?.content ?? '').replace(/[^\d+]/g, '');

/** Where a tag hangs: a thing somebody has is outside the front door, whatever its place at home is. */
const spotFor = (item) => (item.held_by ? 'door' : roomOf(item.place));
const inRoom = (id) => (id === 'elsewhere' ? 'somewhere else' : `in the ${roomName(id).toLowerCase()}`);
const told = (item) => (item.held_by ? `${item.name}: with ${item.held_by} now` : `${item.name}: ${inRoom(roomOf(item.place))} now`);

/** The line under a name: who has it and where it belongs. A thing lent before it was saved has no place yet. */
const whereabouts = ({ place, held_by: who }) => (who ? `with ${who}${place ? `, belongs: ${place}` : ''}` : place || 'no place yet');

function Tag({ item, found, held, onOpen, onPress }) {
  const className = ['tag', found && 'is-found', held && 'is-held'].filter(Boolean).join(' ');
  return (
    <button type="button" className={className} data-tag={item.id} onClick={onOpen} onPointerDown={(e) => onPress(e, item)}
      aria-label={`${item.name}, ${item.held_by ? `with ${item.held_by}` : item.place || 'no place yet'}`}>
      <span className="paper">
        <span className="hole" />
        <span className="word">{item.name}</span>
        {item.held_by && <small>with {item.held_by}</small>}
      </span>
    </button>
  );
}

/** The tags of one room. A room has a fixed height in the wide picture: what would hang below its floor goes behind "more". */
function Tags({ items, size, children, onMore }) {
  const mark = useRef(null);
  const key = `${size} ${items.map((i) => i.id + i.name + (i.held_by ?? '')).join(' ')}`;
  const [fit, setFit] = useState({ key, n: TAGS_PER_ROOM });
  const n = fit.key === key ? fit.n : TAGS_PER_ROOM;
  useLayoutEffect(() => {
    const floor = mark.current.closest('[data-room]').getBoundingClientRect().bottom - 7;
    const low = [...mark.current.parentElement.children].some((el) => el.getBoundingClientRect().bottom > floor);
    if (low && n > 1) setFit({ key, n: n - 1 });
  }, [key, n]);
  return (
    <>
      <i ref={mark} hidden />
      {items.slice(0, n).map(children)}
      {items.length > n && <button type="button" className="more" onClick={onMore}>+{items.length - n} more</button>}
    </>
  );
}

function Panel({ room, items, first, onMove, onClose }) {
  const close = useRef(null);
  const [open, setOpen] = useState(first);
  useEffect(() => {
    const before = document.activeElement;
    close.current?.focus();
    return () => before?.focus?.();
  }, []);
  const title = room === 'door' ? 'Not at home right now' : roomName(room);
  return (
    <div className="veil" onClick={onClose}>
      <aside className="panel" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <h2>{title}</h2>
          <button ref={close} type="button" className="close" onClick={onClose} aria-label="Close">&times;</button>
        </div>
        {items.length === 0 && <p className="quiet">Nothing here yet. Drop a tag on this room, or text Tag what you put here.</p>}
        <ul>
          {items.map((item) => (
            <li key={item.id}>
              <div className="line">
                <div><strong>{item.name}</strong><small>{whereabouts(item)}</small></div>
                <button type="button" className="quiet-btn" aria-expanded={open === item.id} onClick={() => setOpen(open === item.id ? null : item.id)}>Move</button>
              </div>
              {open === item.id && (
                <div className="rooms" role="group" aria-label={`Move ${item.name} to`}>
                  {ROOMS.filter((r) => r.id !== room).map((r) => <button key={r.id} type="button" onClick={() => onMove(item, r.id)}>{r.name}</button>)}
                </div>
              )}
            </li>
          ))}
        </ul>
      </aside>
    </div>
  );
}

/** The message bar of the sample home: the same bot, without a phone. */
function TextTag({ talk, onSend }) {
  const [text, setText] = useState('');
  const send = async (value) => {
    const said = value.trim();
    if (!said || talk?.waiting) return;
    setText('');
    if (!(await onSend(said))) setText(said); // not sent: nobody types it twice
  };
  return (
    <section className="bar" aria-label="Text Tag">
      {talk && (
        <div className="talk" aria-live="polite">
          <p className="bubble mine">{talk.said}</p>
          {talk.waiting ? <p className="bubble dots" aria-label="Tag is typing"><i /><i /><i /></p> : <p className="bubble" dir="auto">{talk.reply}</p>}
        </div>
      )}
      <form onSubmit={(e) => { e.preventDefault(); send(text); }}>
        <label htmlFor="say">Text Tag</label>
        <input id="say" value={text} onChange={(e) => setText(e.target.value)} placeholder={CHIPS[0]} autoComplete="off" enterKeyHint="send" maxLength={500} dir="auto" />
        <button type="submit" disabled={!text.trim() || talk?.waiting}>Send</button>
      </form>
      <div className="chips">{CHIPS.map((c) => <button key={c} type="button" disabled={talk?.waiting} onClick={() => send(c)}>{c}</button>)}</div>
    </section>
  );
}

export default function App({ source }) {
  const [home, setHome] = useState({ items: [], recent: [] }); // recent: moved a moment ago, they hang in front
  const [status, setStatus] = useState('loading'); // loading | ready | error
  const [query, setQuery] = useState('');
  const [panel, setPanel] = useState(null); // {room, item}
  const [drag, setDrag] = useState(null); // {item, x, y, room}
  const [talk, setTalk] = useState(null); // {said, waiting, reply}
  const [conflict, setConflict] = useState(null); // {item, room, now}
  const [undo, setUndo] = useState(null); // {name, room}
  const [note, setNote] = useState('');
  const [size, setSize] = useState('');

  const items = useRef([]);
  const flights = useRef([]);
  const turn = useRef(0);
  const holding = useRef(null);

  /** Show a new state of the home; what changed its room flies there. `dropped`: the thing the person just put there by hand. */
  const show = useCallback((next, { follow = false, dropped = null } = {}) => {
    const before = new Map(items.current.map((i) => [i.id, i]));
    const moved = next.filter((i) => before.has(i.id) && spotFor(before.get(i.id)) !== spotFor(i));
    flights.current = moved.filter((i) => i.id !== dropped && i.id !== holding.current).slice(0, MAX_FLIGHTS)
      .map((i) => ({ id: i.id, name: i.name, room: spotFor(i), from: spotOf(i.id, spotFor(before.get(i.id))), follow }));
    const fresh = [...moved, ...(before.size ? next.filter((i) => !before.has(i.id)) : [])].map((i) => i.id);
    items.current = next;
    setHome((h) => ({ items: next, recent: [...fresh, ...h.recent.filter((id) => !fresh.includes(id))].slice(0, 12) }));
    if (moved.length) setNote(moved.length === 1 ? told(moved[0]) : `${moved.length} things moved`);
  }, []);

  useLayoutEffect(() => {
    const list = flights.current;
    flights.current = [];
    list.forEach((f, k) => setTimeout(() => fly({ ...f, follow: f.follow && k === 0 }), 0));
  }, [home]);

  const load = useCallback(async (opts) => {
    const mine = ++turn.current;
    try {
      const { items: next } = await source.load();
      if (mine !== turn.current) return; // a newer question is on its way: this answer is old
      show(next, opts);
      setStatus('ready');
    } catch {
      if (mine === turn.current) setStatus((s) => (s === 'ready' && items.current.length ? 'stale' : 'error'));
    }
  }, [source, show]);

  useEffect(() => {
    let timer;
    let gone = false;
    const look = () => document.visibilityState === 'visible';
    const loop = async () => {
      if (look() && !holding.current) await load();
      // The sample home only changes from this browser: no need to keep asking.
      if (!gone && source.mode === 'home') timer = setTimeout(loop, POLL_MS);
    };
    const back = () => look() && load();
    loop();
    document.addEventListener('visibilitychange', back);
    addEventListener('online', back);
    return () => {
      gone = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', back);
      removeEventListener('online', back);
    };
  }, [load, source]);

  useEffect(() => {
    const resized = () => setSize(`${innerWidth}x${innerHeight}`);
    addEventListener('resize', resized);
    return () => removeEventListener('resize', resized);
  }, []);

  useEffect(() => {
    if (!undo) return undefined;
    const t = setTimeout(() => setUndo(null), UNDO_MS);
    return () => clearTimeout(t);
  }, [undo]);

  useEffect(() => {
    const key = (e) => { if (e.key === 'Escape') { setPanel(null); setConflict(null); } };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, []);

  /** Put a thing into a room. `from` is the place the person saw; if it is another one by now, they decide. */
  const move = useCallback(async (item, room, { from = item.place, dropped = false } = {}) => {
    const place = placeFor(room, items.current.map((i) => i.place));
    turn.current++; // a load that is on its way shows the old place
    if (dropped) show(items.current.map((i) => (i.id === item.id ? { ...i, place, held_by: null } : i)), { dropped: item.id });
    setUndo(null);
    try {
      const done = await source.move(item.id, place, from ?? undefined);
      if (done.conflict) setConflict({ item, room, now: done.conflict });
      else if (done.gone) setNote(`${item.name} was deleted in the meantime`);
      else setUndo({ name: item.name, room });
    } catch {
      setNote(`No connection: ${item.name} stays where it was`);
    }
    await load({ dropped: dropped ? null : undefined, follow: !dropped });
  }, [load, show, source]);

  const moveRef = useRef(move);
  moveRef.current = move;
  const press = useMemo(() => createDrag({
    onStart: (item, at) => { holding.current = item.id; setPanel(null); setTalk((t) => (t?.waiting ? t : null)); setDrag({ item, ...at }); },
    onMove: (at) => setDrag((d) => (d ? { ...d, ...at } : d)),
    onEnd: (room) => {
      holding.current = null;
      setDrag((d) => {
        if (d && room && room !== spotFor(d.item)) {
          if (room === 'door') setNote('Lent something? Text Tag: "I lent the drill to Sam"');
          else if (room === 'elsewhere') setNote('Text Tag where it is, for example "the drill is at the office"');
          else queueMicrotask(() => moveRef.current(d.item, room, { dropped: true }));
        }
        return null;
      });
    },
  }), []);

  const takeBack = async () => {
    setUndo(null);
    try {
      const { ok } = await source.undo();
      if (!ok) setNote('There is nothing to undo any more');
    } catch {
      setNote('No connection: nothing was undone');
    }
    await load({ follow: true });
  };

  const say = async (said) => {
    setTalk({ said, waiting: true });
    setUndo(null);
    try {
      const { reply } = await source.say(said);
      setTalk({ said, reply });
      await load({ follow: true });
      return true;
    } catch {
      setTalk(null);
      setNote('That did not go through. Please send it again.');
      return false;
    }
  };

  const words = query.trim().toLowerCase();
  const isFound = useCallback((i) => words !== '' && `${i.name} ${i.place} ${i.held_by ?? ''}`.toLowerCase().includes(words), [words]);
  const spots = useMemo(() => {
    const out = {};
    const rank = (i) => (isFound(i) ? 0 : home.recent.includes(i.id) ? 1 : 2);
    for (const i of [...home.items].sort((a, b) => rank(a) - rank(b))) (out[spotFor(i)] ??= []).push(i);
    return out;
  }, [home, isFound]);
  const found = words ? home.items.filter(isFound) : [];
  const demo = source.mode === 'demo';

  const stateOf = (id) => ({
    lit: Boolean(spots[id]?.length),
    dim: words !== '' && !spots[id]?.some(isFound),
    active: panel?.room === id,
    target: drag !== null && drag.room === id && id !== 'door' && id !== 'elsewhere' && id !== spotFor(drag.item),
  });
  const inPanel = panel ? home.items.filter((i) => (panel.room === 'door' ? i.held_by : roomOf(i.place) === panel.room)).sort((a, b) => (b.id === panel.item) - (a.id === panel.item)) : [];

  return (
    <main className={drag ? 'is-dragging' : undefined}>
      <header>
        <div>
          <p className="back"><a href="/">Where'd We Put It?</a></p>
          <h1>Where everything is, live</h1>
        </div>
        <div className="search">
          <label htmlFor="find">Find</label>
          <input id="find" type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="drill, passports, Sam" autoComplete="off"
            onKeyDown={(e) => {
              if (e.key === 'Enter' && found[0]) setPanel({ room: spotFor(found[0]), item: found[0].id });
              if (e.key === 'Escape') setQuery('');
            }} />
          {words && <output>{found.length} found</output>}
        </div>
      </header>

      <p className="status" role="status">
        {status === 'loading' && 'Opening the door...'}
        {(status === 'error' || status === 'stale') && <>No connection. <button type="button" onClick={() => load()}>Try again</button></>}
        {status === 'ready' && (note || (home.items.length === 0 ? 'Nothing saved yet. Text Tag, for example "the drill is in the garage".'
          : demo ? 'A sample home. Drag a tag to another room, or text Tag below and watch.'
            : `${home.items.length} things. Text Tag from any phone in this home and watch them move.`))}
      </p>

      <House stateOf={stateOf}>
        {(id) => (
          <Tags items={spots[id] ?? []} size={size} onMore={() => setPanel({ room: id })}>
            {(item) => <Tag key={item.id} item={item} found={isFound(item)} held={drag?.item.id === item.id} onPress={press} onOpen={() => setPanel({ room: id, item: item.id })} />}
          </Tags>
        )}
      </House>

      {demo ? <TextTag talk={talk} onSend={say} /> : NUMBER && <p className="bar phone">Moved something? <a href={`sms:${NUMBER}`}>Text Tag</a> "the drill is in the car now".</p>}

      {undo && !conflict && <div className="toast" role="status"><span>{undo.name}: {inRoom(undo.room)} now.</span><button type="button" onClick={takeBack}>Undo</button></div>}
      {conflict && (
        <div className="toast card" role="alertdialog" aria-label="Moved by somebody else">
          <p>While you held it, somebody else moved <strong>{conflict.item.name}</strong> to <strong>{conflict.now}</strong>.</p>
          <div>
            <button type="button" className="quiet-btn" onClick={() => setConflict(null)}>Leave it there</button>
            <button type="button" onClick={() => { setConflict(null); move(conflict.item, conflict.room, { from: null }); }}>Move it {inRoom(conflict.room).replace(/^in /, 'to ')} anyway</button>
          </div>
        </div>
      )}
      {drag && <div className="tag is-carried" style={{ left: drag.x, top: drag.y }} aria-hidden="true"><span className="paper"><span className="hole" /><span className="word">{drag.item.name}</span></span></div>}
      {panel && <Panel key={`${panel.room} ${panel.item ?? ''}`} room={panel.room} items={inPanel} first={panel.item ?? null} onClose={() => setPanel(null)} onMove={(item, room) => { setPanel(null); move(item, room); }} />}
    </main>
  );
}
