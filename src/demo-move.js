// The sample move of the sample home (src/demo.js): eight boxes in every state, made by two people minutes apart, so the page
// has something to show the first time it is opened. It goes through the same rules as a real move (src/core/move.js), so
// every box has the version, the things and the places a real one would have. It is not an action: "undo" never reverts it.
import { addBox, changeBox, namesInUse } from './core/move.js';
import { foldName } from './core/secret.js';

const MINUTE_MS = 60 * 1000;

// who: o = the visitor (the home's owner), a = Anna (the sample member). Minutes before now.
const BOXES = [
  { name: 'Box 1', room: 'Kitchen', fragile: true, things: ['plates', 'wine glasses'], made: [95, 'o'], steps: [['packed', 80, 'o'], ['arrived', 30, 'a']] },
  { name: 'Box 2', room: 'Kitchen', fragile: false, things: ['pans', 'mixing bowls'], made: [93, 'a'], steps: [['packed', 79, 'a'], ['arrived', 29, 'a']] },
  { name: 'Box 3', room: 'Bedroom', fragile: false, things: ['bedding', 'alarm clock'], made: [90, 'o'], steps: [['packed', 60, 'a']] },
  { name: 'Box 4', room: 'Office', fragile: false, things: ['printer paper', 'desk lamp'], made: [88, 'o'], steps: [['packed', 70, 'o'], ['arrived', 25, 'o']] },
  { name: 'Box 5', room: 'Living room', fragile: false, things: ['books', 'photo albums'], made: [87, 'a'], steps: [['packed', 65, 'a']] },
  { name: 'Box 6', room: 'Bathroom', fragile: false, things: ['towels', 'hair dryer'], made: [86, 'o'], steps: [['packed', 68, 'o'], ['arrived', 22, 'a'], ['unpacked', 12, 'o']] },
  { name: 'Box 7', room: "Kids' room", fragile: true, things: ['lego', 'globe'], made: [85, 'a'], steps: [['packed', 61, 'a']] },
  { name: 'Box 8', room: 'Garage', fragile: false, things: ['bike pump', 'paint'], made: [84, 'o'], steps: [] },
];

/**
 * Make the sample move of a home. A name that the home already uses for something else (the sample home keeps things in
 * "attic, box 2") would take those things into the new box, so such a box gets the next free number instead.
 * @param {object} db
 * @param {{homeId: string, ownerId: string, annaId?: string | null, now: number}} who
 */
export function seedSampleMove(db, { homeId, ownerId, annaId = null, now }) {
  const used = namesInUse(db, homeId);
  let spare = BOXES.length;
  for (const box of BOXES) {
    let name = box.name;
    while (used.has(foldName(name))) name = `Box ${++spare}`;
    used.add(foldName(name));
    const member = { o: ownerId, a: annaId ?? ownerId };
    const [minutes, by] = box.made;
    const made = addBox(db, { home: homeId, member: member[by], room: box.room, name, fragile: box.fragile, things: box.things, now: now - minutes * MINUTE_MS });
    if (!made.ok) continue;
    let current = made.box;
    for (const [state, ago, who] of box.steps) {
      const step = changeBox(db, { home: homeId, member: member[who], boxId: current.id, version: current.version, patch: { state }, now: now - ago * MINUTE_MS });
      if (!step.ok) break;
      current = step.box;
    }
  }
}
