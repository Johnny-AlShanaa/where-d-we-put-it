import React, { useEffect, useRef, useState } from 'react';
import './App.css';
import { useMove } from './useMove.js';
import { STATES, ago, isHere, nextState } from './moves.js';

const COLUMNS = { planned: 'To pack', packed: 'On the way', arrived: 'Arrived', unpacked: 'Unpacked' };
const FORWARD = { planned: 'It is packed', packed: 'It is here', arrived: 'It is unpacked' };
const WORDS = { planned: 'not packed yet', packed: 'packed', arrived: 'here', unpacked: 'unpacked' };
const VIEWS = [['steps', 'By step'], ['rooms', 'By room'], ['door', 'At the door']];
const ROOMS = ['Kitchen', 'Living room', 'Bedroom', "Kids' room", 'Bathroom', 'Office', 'Basement'];
const NUMBER = (() => {
  const n = document.querySelector('meta[name="linq-number"]')?.content ?? '';
  return /^\+\d{6,}$/.test(n) ? n : null;
})();

const boxes = (n) => `${n} ${n === 1 ? 'box' : 'boxes'}`;
const list = (names) => names.map((box) => `${box.name} (${box.room})`).join(', ');
const suggestions = (rooms) => [...rooms, ...ROOMS.filter((room) => !rooms.some((r) => r.toLowerCase() === room.toLowerCase()))].slice(0, 9);

/** The big number on the cardboard, or the name in small for a "Christmas box". */
function Mark({ box }) {
  return <strong className={box.number ? 'mark' : 'mark is-name'}>{box.number || box.name}</strong>;
}

function Conflict({ box, onKeep }) {
  const { mine, theirs, field } = box.conflict;
  const say = (value) => (field === 'state' ? WORDS[value] : value);
  return (
    <div className="conflict" role="group" aria-label={`Two answers for ${box.name}`}>
      <p><strong>{box.name}</strong></p>
      <p>You, here: {say(mine[field])}.</p>
      <p>{theirs.by === 'You' ? 'You, on another screen' : theirs.by ?? 'Somebody'}, {ago(theirs.at)}: {say(theirs[field])}.</p>
      <div className="actions">
        <button type="button" onClick={() => onKeep(box.id, 'mine')}>Use mine</button>
        <button type="button" className="quiet" onClick={() => onKeep(box.id, 'theirs')}>Keep {theirs.by === 'You' ? 'the other one' : theirs.by ? `${theirs.by}'s` : 'theirs'}</button>
      </div>
    </div>
  );
}

function BoxCard({ box, move, onOpen }) {
  const forward = FORWARD[box.state];
  const tone = box.conflict ? 'is-conflict' : box.waiting ? 'is-waiting' : box.moved ? 'is-moved' : '';
  if (box.conflict) return <article className={`box ${tone}`}><span className="tape" /><Conflict box={box} onKeep={move.keep} /></article>;
  return (
    <article className={`box ${tone}`}>
      <span className="tape" />
      <button type="button" className="open" data-box={box.id} onClick={() => onOpen(box.id)} aria-label={`${box.name}, ${box.room}, ${WORDS[box.state]}. Open`}>
        <Mark box={box} />
        {box.fragile && <span className="stamp">FRAGILE</span>}
        <span className="label">{box.room}</span>
        <span className="things">
          {box.things.slice(0, 3).map((thing) => <span key={thing.id}>{thing.name}</span>)}
          {box.things.length > 3 && <span>+{box.things.length - 3} more</span>}
          {!box.things.length && <span>{box.state === 'unpacked' ? 'everything is in its room' : 'nothing noted yet'}</span>}
        </span>
      </button>
      <div className="actions">
        {forward && <button type="button" onClick={() => move.step(box.id, 1)}>{forward}</button>}
        {nextState(box.state, -1) && <button type="button" className="quiet" onClick={() => move.step(box.id, -1)}>Back</button>}
      </div>
      {box.waiting && <p className="small">waiting to be sent</p>}
    </article>
  );
}

function Steps({ move, onOpen }) {
  const [tab, setTab] = useState('packed'); // on a phone one column at a time
  const of = (state) => move.boxes.filter((box) => box.state === state);
  return (
    <>
      <div className="tabs" role="group" aria-label="Step">
        {STATES.map((state) => <button key={state} type="button" aria-pressed={tab === state} onClick={() => setTab(state)}>{COLUMNS[state]} <b>{of(state).length}</b></button>)}
      </div>
      <section className="steps">
        {STATES.map((state) => (
          <div key={state} className={tab === state ? 'column is-tab' : 'column'}>
            <h2>{COLUMNS[state]} <small>{of(state).length}</small></h2>
            {of(state).map((box) => <BoxCard key={box.id} box={box} move={move} onOpen={onOpen} />)}
            {!of(state).length && <p className="none">No box here.</p>}
          </div>
        ))}
      </section>
    </>
  );
}

function Rooms({ move, onOpen }) {
  return (
    <section className="rooms-view">
      {move.rooms.map((room) => {
        const inRoom = move.boxes.filter((box) => box.room.toLowerCase() === room.toLowerCase());
        return (
          <div className="room" key={room}>
            <h2>{room} <small>{inRoom.filter(isHere).length} of {inRoom.length} here</small></h2>
            <div className="room-boxes">{inRoom.map((box) => <BoxCard key={box.id} box={box} move={move} onOpen={onOpen} />)}</div>
          </div>
        );
      })}
    </section>
  );
}

/** For the person at the new front door, with people carrying boxes past. */
function Door({ move }) {
  const [text, setText] = useState('');
  const [banner, setBanner] = useState(null); // {key, text, warn}
  const [ticked, setTicked] = useState([]); // just tapped: they stay a moment as a tick
  const timers = useRef([]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  const after = (ms, fn) => timers.current.push(setTimeout(fn, ms));

  const tell = (words, warn = false) => {
    const key = Date.now() + Math.random();
    setBanner({ key, text: words, warn });
    after(warn ? 5000 : 3500, () => setBanner((now) => (now?.key === key ? null : now)));
  };
  const arrived = (box) => {
    tell(`${box.name} goes to: ${box.room}`);
    setTicked((now) => [...now, box]);
    after(1500, () => setTicked((now) => now.filter((one) => one.id !== box.id)));
  };
  const enter = (event) => {
    event.preventDefault();
    const typed = text.replace(/\D/g, '');
    if (!typed) return;
    setText('');
    const answer = move.checkIn(typed);
    if (answer.ok) arrived(answer.ok);
    else if (answer.already) tell(`${answer.already.name} is already here: ${answer.already.by ?? 'checked in'}, ${ago(answer.already.at)}.`, true);
    else if (answer.notPacked) tell(`${answer.notPacked.name} is not packed yet. It goes to: ${answer.notPacked.room}.`, true);
    else tell(`There is no Box ${Number(typed)} in this move.`, true);
  };
  const tiles = [...move.missing, ...ticked.filter((box) => !move.missing.some((one) => one.id === box.id))]
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  return (
    <section className="door">
      <div className="door-head">
        <h2>{move.missing.length ? `${boxes(move.missing.length)} to come` : move.hereCount ? 'Every packed box is here' : 'No box is on the way'}</h2>
        <form onSubmit={enter}>
          <label htmlFor="number">Type a number</label>
          <input id="number" value={text} onChange={(e) => setText(e.target.value)} inputMode="numeric" autoComplete="off" enterKeyHint="done" placeholder="7" maxLength={8} />
          <button type="submit">It is here</button>
        </form>
      </div>
      <div className="banner-space" aria-live="assertive">{banner && <p key={banner.key} className={banner.warn ? 'banner is-warn' : 'banner'}>{banner.text}</p>}</div>
      {tiles.length > 0 && (
        <div className="tiles">
          {tiles.map((box) => {
            const done = ticked.some((one) => one.id === box.id);
            return (
              <button key={box.id} type="button" className={done ? 'tile is-done' : 'tile'} disabled={done} onClick={() => { move.step(box.id, 1); arrived(box); }}>
                <span className="tape" />
                {done ? <svg className="tick" viewBox="0 0 48 48" aria-label="here"><path d="M8 26l11 11 21-25" /></svg> : <Mark box={box} />}
                <span className="to">{box.room}</span>
                {box.fragile && !done && <span className="stamp">FRAGILE</span>}
              </button>
            );
          })}
        </div>
      )}
      {!move.missing.length && move.toPack.length > 0 && <p className="quiet-text">Not packed yet: {list(move.toPack)}.</p>}
      {move.checkins.length > 0 && (
        <div className="checkins">
          <h3>Last check-ins</h3>
          <ul>
            {move.checkins.map((box) => (
              <li key={box.id}>
                <span><strong>{box.name}</strong> {box.room}<small>{box.by ? `${box.by}, ` : ''}{ago(box.at)}</small></span>
                <button type="button" className="quiet" onClick={() => move.step(box.id, -1)}>Not here after all</button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

/** A window over the page: focus goes in and comes back, Tab stays inside, Escape closes. */
function Dialog({ label, className, onClose, children }) {
  const body = useRef(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const before = document.activeElement;
    const key = before?.dataset?.box;
    if (!body.current.contains(document.activeElement)) body.current.focus();
    const onKey = (event) => {
      if (event.key === 'Escape') close.current();
      if (event.key !== 'Tab') return;
      const stops = [...body.current.querySelectorAll('button:not(:disabled), input, textarea')];
      const last = stops.at(-1);
      if (event.shiftKey && (document.activeElement === stops[0] || document.activeElement === body.current)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); stops[0].focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      (key ? document.querySelector(`[data-box="${key}"]`) : before)?.focus?.();
    };
  }, []);
  return (
    <div className={`veil ${className}`} onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="window" ref={body} tabIndex={-1} role="dialog" aria-modal="true" aria-label={label}>
        <button type="button" className="close" onClick={onClose} aria-label="Close">&times;</button>
        {children}
      </div>
    </div>
  );
}

function RoomChoice({ id, rooms, value, onPick, autoFocus }) {
  const [text, setText] = useState(value);
  const latest = useRef(value); // the field can lose the focus in the same moment in which a room is picked
  const input = useRef(null);
  const write = (name) => { latest.current = name; setText(name); };
  useEffect(() => { if (autoFocus) input.current.focus(); }, []);
  useEffect(() => write(value), [value]);
  return (
    <div className="room-choice">
      <input id={id} ref={input} value={text} onChange={(e) => write(e.target.value)} onBlur={() => onPick(latest.current)} placeholder="Kitchen" autoComplete="off" maxLength={60}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); onPick(latest.current, true); } }} />
      <div className="choices">
        {suggestions(rooms).map((room) => <button key={room} type="button" aria-pressed={room === value} onMouseDown={(e) => e.preventDefault()} onClick={() => { write(room); onPick(room, true); }}>{room}</button>)}
      </div>
    </div>
  );
}

function BoxPanel({ box, move, onClose }) {
  const [text, setText] = useState('');
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState('');
  const add = (event) => {
    event.preventDefault();
    const names = text.split(/[,\n]/).map((name) => name.trim()).filter(Boolean);
    if (names.length) move.addThings(box.id, names);
    setText('');
  };
  const remove = async () => {
    const answer = await move.remove(box.id);
    if (answer.ok || answer.gone) onClose();
    else { setAsking(false); setProblem(answer.conflict ? 'Somebody changed this box a moment ago. Look again before you delete it.' : 'No connection. The box is still on the list.'); }
  };
  return (
    <Dialog label={box.name} className="side" onClose={onClose}>
      <h2>{box.name}</h2>
      <p className="quiet-text">{COLUMNS[box.state]}. {box.by ? `${box.by}, ` : ''}{ago(box.at)}.{box.waiting ? ' Waiting to be sent.' : ''}</p>
      {box.conflict ? <Conflict box={box} onKeep={move.keep} /> : (
        <>
          <div className="actions">
            {FORWARD[box.state] && <button type="button" onClick={() => move.step(box.id, 1)}>{FORWARD[box.state]}</button>}
            {nextState(box.state, -1) && <button type="button" className="quiet" onClick={() => move.step(box.id, -1)}>Back</button>}
          </div>
          <h3><label htmlFor="box-room">Goes to</label></h3>
          <RoomChoice id="box-room" rooms={move.rooms} value={box.room} onPick={(room) => move.setRoom(box.id, room)} />
          <label className="check"><input type="checkbox" checked={Boolean(box.fragile)} onChange={(e) => move.setFragile(box.id, e.target.checked)} /> Fragile</label>
          <h3><label htmlFor="box-thing">In the box</label></h3>
          <ul className="inside">
            {box.things.map((thing) => (
              <li key={thing.id}><span>{thing.name}</span><button type="button" className="quiet" disabled={thing.waiting} onClick={() => move.removeThing(box.id, thing)} aria-label={`Take ${thing.name} out`}>Take out</button></li>
            ))}
          </ul>
          <form className="add-thing" onSubmit={add}>
            <input id="box-thing" value={text} onChange={(e) => setText(e.target.value)} placeholder="Add a thing" autoComplete="off" maxLength={200} />
            <button type="submit" disabled={!text.trim()}>Add</button>
          </form>
          {!isHere(box) && (asking ? (
            <div className="ask">
              <p>Take {box.name} off the list? Its things stay saved.</p>
              <div className="actions"><button type="button" className="danger" onClick={remove}>Take it off</button><button type="button" className="quiet" onClick={() => setAsking(false)}>Keep it</button></div>
            </div>
          ) : <button type="button" className="quiet off" onClick={() => { setProblem(''); setAsking(true); }}>Take this box off the list</button>)}
          {problem && <p className="problem" role="alert">{problem}</p>}
        </>
      )}
    </Dialog>
  );
}

function PlanForm({ move, onClose }) {
  const [step, setStep] = useState(1);
  const [room, setRoom] = useState('');
  const [text, setText] = useState('');
  const [made, setMade] = useState(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const things = text.split(/[,\n]/).map((name) => name.trim()).filter(Boolean);
  const thingsField = useRef(null);
  useEffect(() => thingsField.current?.focus(), [step]);
  const pick = (name, go) => { setRoom(name); if (go && name.trim()) setStep(2); };
  const save = async (fragile) => {
    setBusy(true);
    setProblem('');
    const answer = await move.add({ room: room.trim(), fragile, things });
    setBusy(false);
    if (answer.ok) { setMade(answer.box); setStep(4); }
    else setProblem(answer.full ? 'A move can have 100 boxes, this one is full.' : 'No connection. Nothing is lost here, try again in a moment.');
  };
  return (
    <Dialog label="Plan a box" className="middle" onClose={onClose}>
      {step < 4 && <p className="count">Step {step} of 3</p>}
      {step === 1 && (
        <>
          <h2><label htmlFor="plan-room">Which room does it go to?</label></h2>
          <RoomChoice id="plan-room" rooms={move.rooms} value={room} onPick={pick} autoFocus />
          <div className="actions end"><button type="button" disabled={!room.trim()} onClick={() => setStep(2)}>Next</button></div>
        </>
      )}
      {step === 2 && (
        <>
          <h2><label htmlFor="plan-things">What goes in?</label></h2>
          <textarea id="plan-things" ref={thingsField} value={text} onChange={(e) => setText(e.target.value)} rows={4} placeholder="One thing per line, or with commas" maxLength={1500} />
          <p className="quiet-text">Later you only ask "where is the whisk?" and Tag knows the box.</p>
          <div className="actions end"><button type="button" className="quiet" onClick={() => setStep(1)}>Back</button><button type="button" onClick={() => setStep(3)}>{things.length ? 'Next' : 'Skip this'}</button></div>
        </>
      )}
      {step === 3 && (
        <>
          <h2>Is something fragile in it?</h2>
          <div className="yes-no">
            <button type="button" disabled={busy} onClick={() => save(true)}>Yes, be careful</button>
            <button type="button" disabled={busy} onClick={() => save(false)}>No</button>
          </div>
          <p className="problem" role="alert">{busy ? 'Saving...' : problem}</p>
          <div className="actions end"><button type="button" className="quiet" disabled={busy} onClick={() => setStep(2)}>Back</button></div>
        </>
      )}
      {step === 4 && (
        <>
          <h2>{made.name} is planned.</h2>
          <div className="made"><span className="tape" /><strong>{/\d+/.exec(made.name)?.[0] ?? made.name}</strong><span className="label">{made.room}</span></div>
          <p>Write a big {/\d+/.exec(made.name)?.[0] ?? `"${made.name}"`} on it. <a href={`/labels${move.mode === 'demo' ? '?demo=1' : ''}`}>Or print a label</a></p>
          <div className="actions end"><button type="button" className="quiet" onClick={onClose}>Done</button><button type="button" onClick={() => { setText(''); setMade(null); setStep(2); }}>Next box for the {made.room}</button></div>
        </>
      )}
    </Dialog>
  );
}

/** A box that this home has saved before, for example "Christmas box" in the garage. */
function Found({ box, move }) {
  const [open, setOpen] = useState(false);
  const [problem, setProblem] = useState('');
  const take = async (room, go) => {
    if (!go || !room.trim()) return;
    const answer = await move.add({ name: box.name, room: room.trim() });
    if (!answer.ok) setProblem(answer.failed ? 'No connection, try again.' : 'This box is in the move already.');
  };
  return (
    <li>
      <p>{box.name} is in the {box.place}{box.things ? ` with ${box.things} ${box.things === 1 ? 'thing' : 'things'}` : ''}.</p>
      {open ? <><label htmlFor={`found-${box.name}`}>Which room does it go to?</label><RoomChoice id={`found-${box.name}`} rooms={move.rooms} value="" onPick={take} autoFocus /></>
        : <button type="button" className="quiet" onClick={() => setOpen(true)}>Take it along</button>}
      {problem && <p className="problem" role="alert">{problem}</p>}
    </li>
  );
}

function EndMove({ move }) {
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState('');
  const end = async () => {
    const answer = await move.finish();
    setAsking(false);
    setProblem(answer.ok ? '' : 'No connection, the list is still there.');
  };
  if (!asking) return <p className="end-move"><button type="button" className="link" onClick={() => setAsking(true)}>End this move</button> {problem}</p>;
  return (
    <div className="ask">
      <p>The list of boxes goes away. The things stay saved where they are now.</p>
      <div className="actions"><button type="button" onClick={end}>End the move</button><button type="button" className="quiet" onClick={() => setAsking(false)}>Not yet</button></div>
    </div>
  );
}

/** The message bar of the sample home: the same bot, without a phone. */
function TextTag({ move }) {
  const [text, setText] = useState('');
  const [talk, setTalk] = useState(null); // {said, waiting, reply}
  const next = move.missing[0] ?? move.toPack[0];
  const chips = [...(next ? [`${next.name} ${next.state === 'packed' ? 'arrived' : 'is packed'}`] : []), 'Which boxes are missing?', 'Where are the plates?'];
  const send = async (value) => {
    const said = value.trim();
    if (!said || talk?.waiting) return;
    setText('');
    setTalk({ said, waiting: true });
    const reply = await move.say(said);
    if (!reply) setText(said); // not sent: nobody types it twice
    setTalk({ said, reply: reply ?? 'No answer, please try again.' });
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
        <input id="say" value={text} onChange={(e) => setText(e.target.value)} placeholder="Box 3 arrived" autoComplete="off" enterKeyHint="send" maxLength={500} dir="auto" />
        <button type="submit" disabled={!text.trim() || talk?.waiting}>Send</button>
      </form>
      <div className="chips">{chips.map((chip) => <button key={chip} type="button" disabled={talk?.waiting} onClick={() => send(chip)}>{chip}</button>)}</div>
    </section>
  );
}

function summary(move) {
  if (!move.hereCount) return move.missing.length ? `Nothing has arrived yet, ${boxes(move.missing.length)} on the way.` : 'Nothing is packed yet.';
  const rest = move.toPack.length ? ` ${boxes(move.toPack.length)} not packed yet.` : '';
  return move.missing.length ? `Still missing: ${list(move.missing)}.${rest}` : `Every packed box is here.${rest}`;
}

export default function App({ source }) {
  const move = useMove(source);
  const [view, setView] = useState('steps');
  const [openId, setOpenId] = useState(null);
  const [planning, setPlanning] = useState(false);
  const demo = move.mode === 'demo';
  const opened = move.boxes.find((box) => box.id === openId);
  const total = move.boxes.length;

  return (
    <main>
      <header>
        <div>
          <p className="back"><a href="/">Where'd We Put It?</a></p>
          <h1>Moving day</h1>
        </div>
        {total > 0 && (
          <div className="switch" role="group" aria-label="View">
            {VIEWS.map(([id, name]) => <button key={id} type="button" aria-pressed={view === id} onClick={() => setView(id)}>{name}</button>)}
          </div>
        )}
      </header>

      {move.offline && <p className="offline" role="status">No connection. {move.waitingCount ? `${move.waitingCount} ${move.waitingCount === 1 ? 'change is' : 'changes are'} waiting and will be sent.` : 'You can go on, it will be sent later.'}</p>}

      {move.status === 'loading' && <p className="state">Loading the boxes...</p>}
      {move.status === 'error' && <div className="state"><p>The boxes could not be loaded.</p><button type="button" onClick={move.retry}>Try again</button></div>}

      {move.status === 'ready' && total === 0 && (
        <div className="state">
          <h2>One list for every box</h2>
          <p>Plan which box goes to which room. On the day, whoever carries one texts "box 3 arrived", and everybody sees what is missing.</p>
          <button type="button" onClick={() => setPlanning(true)}>Plan the first box</button>
        </div>
      )}

      {move.status === 'ready' && total > 0 && (
        <>
          <div className="overview">
            <p className="here"><strong>{move.hereCount} of {total} boxes are here</strong></p>
            <div className="progress" aria-hidden="true">{move.boxes.map((box) => <i key={box.id} className={box.state} />)}</div>
            <p className="missing">{summary(move)}</p>
            <p className="news" role="status">{move.line || (demo ? 'A sample move. Tap a box forward, or text Tag below as if you carried one.' : '')}</p>
          </div>
          {view === 'steps' && <Steps move={move} onOpen={setOpenId} />}
          {view === 'rooms' && <Rooms move={move} onOpen={setOpenId} />}
          {view === 'door' && <Door move={move} />}
          {view !== 'door' && <p className="add"><button type="button" onClick={() => setPlanning(true)}>Plan another box</button></p>}
        </>
      )}

      {move.status === 'ready' && view !== 'door' && move.found.length > 0 && (
        <section className="found"><h2>Boxes you already have</h2><ul>{move.found.map((box) => <Found key={box.name} box={box} move={move} />)}</ul></section>
      )}
      {move.status === 'ready' && total > 0 && view !== 'door' && <EndMove move={move} />}

      {move.status === 'ready' && (demo ? total > 0 && <TextTag move={move} />
        : NUMBER && <p className="phone">Hands full? <a href={`sms:${NUMBER}`}>Text Tag</a> "box 3 arrived".</p>)}

      {move.undo && <div className="toast" role="status"><span>{move.undo.text}</span><button type="button" onClick={move.takeBack}>Undo</button></div>}
      {opened && <BoxPanel box={opened} move={move} onClose={() => setOpenId(null)} />}
      {planning && <PlanForm move={move} onClose={() => setPlanning(false)} />}
    </main>
  );
}
