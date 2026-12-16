// Moving day in the chat (docs/ARCHITECTURE.md, "Moving day"): "box 3 arrived", "boxes 3 and 5 are here", "which boxes are
// missing?", read in code in front of the model (src/agent.js calls it), like the reminder commands. It only runs in a home
// that has a move, and only for a sentence that is exactly one of these (src/core/move-words.js): everything else, and a box
// that does not exist, goes on to the model as before.
//
// The answer is short and true: what happened, how many boxes are here, which are missing (packed, not here yet) and which are
// not packed yet. It names boxes and rooms and never what is in a box, so it is the same in the family's group chat. The rules
// and the rows are in src/core/move.js, the words in src/core/move-words.js, the texts in src/core/move-copy.js.
import { hasMove, listBoxes, setStates } from './core/move.js';
import { moveText, stateWord } from './core/move-copy.js';
import { parseMove, resolveRef } from './core/move-words.js';

const MAX_LISTED = 8; // longer lists end with "and 3 more"
const MAX_FACTS = 6; // boxes told about in one answer to "is box 3 here?"

const listOf = (lang, items) => (items.length > MAX_LISTED ? [...items.slice(0, MAX_LISTED), moveText('more', lang, items.length - MAX_LISTED)] : items).join(', ');
const isHere = (box) => box.state === 'arrived' || box.state === 'unpacked';
const withRoom = (box) => `${box.name} (${box.room})`;
const fact = (lang, box) => moveText(`fact${box.state[0].toUpperCase()}${box.state.slice(1)}`, lang, box.name, box.room);

/** How many boxes are here and which are not: "Arrived so far: 6 of 8 boxes. Missing: Box 5, Box 7. Not packed yet: Box 8." */
function progress(lang, boxes, { rooms = false } = {}) {
  const tell = rooms ? withRoom : (box) => box.name;
  const here = boxes.filter(isHere).length;
  if (here === boxes.length) return boxes.length === 1 ? moveText('oneHere', lang) : moveText('allHere', lang, boxes.length);
  const missing = boxes.filter((b) => b.state === 'packed');
  const planned = boxes.filter((b) => b.state === 'planned');
  return [
    moveText('progress', lang, here, boxes.length),
    ...(missing.length > 0 ? [moveText('missing', lang, listOf(lang, missing.map(tell)))] : []),
    ...(planned.length > 0 ? [moveText('notPacked', lang, listOf(lang, planned.map(tell)))] : []),
  ].join(' ');
}

/** What happened to the boxes of one "box 3 arrived", in one or two sentences. */
function stepText(lang, state, results) {
  const moved = results.filter((r) => r.outcome === 'moved');
  const same = results.filter((r) => r.outcome === 'same');
  const past = results.filter((r) => r.outcome === 'further');
  const named = state === 'arrived' ? withRoom : (box) => box.name;
  return [
    ...(moved.length === 1 ? [moveText(state, lang, moved[0].name, moved[0].room)] : []),
    ...(moved.length > 1 ? [moveText(`${state}Many`, lang, listOf(lang, moved.map(named)))] : []),
    ...(same.length > 0 ? [moveText('same', lang, stateWord(lang, state), listOf(lang, same.map((r) => r.name)))] : []),
    ...(past.length > 0 ? [moveText('past', lang, listOf(lang, past.map((r) => `${r.name} (${stateWord(lang, r.from)})`)))] : []),
  ].join(' ');
}

/**
 * The answer to a sentence about the boxes of a move, or null when it is none (or there is no such box, or no move).
 * `canChange` is false for somebody who is not in the home (the family's group chat lets anybody ask): a sentence that would
 * change a box then answers `{refused: true}` and the caller says that only people of the home can change things.
 * @returns {null | {lang: string, text: string} | {lang: string, refused: true}}
 */
export function moveCommand(db, { home, member, text, now, canChange = true }) {
  if (!hasMove(db, home.id)) return null;
  const read = parseMove(text);
  if (!read) return null;
  const boxes = listBoxes(db, home.id);
  if (read.kind === 'missing') return { lang: read.lang, text: progress(read.lang, boxes, { rooms: true }) };

  const picked = resolveRef(read.ref, boxes);
  if (!picked) return null;
  if (read.kind === 'ask') {
    const shown = picked.slice(0, MAX_FACTS).map((box) => fact(read.lang, box));
    if (picked.length > MAX_FACTS) shown.push(moveText('more', read.lang, picked.length - MAX_FACTS));
    return { lang: read.lang, text: shown.join(' ') };
  }
  if (!canChange) return { lang: read.lang, refused: true };

  const results = setStates(db, { home, member, targets: picked.map((box) => ({ id: box.id, state: read.state })), now });
  return { lang: read.lang, text: `${stepText(read.lang, read.state, results)} ${progress(read.lang, listBoxes(db, home.id))}` };
}
