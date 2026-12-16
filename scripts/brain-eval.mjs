// Manual check of the brain against the real model. NOT part of npm test (it calls the network and costs a little).
//
//   node --env-file=.env scripts/brain-eval.mjs
//   node --env-file=.env scripts/brain-eval.mjs --image ./box.jpg --text "garage, second shelf"
//   node --env-file=.env scripts/brain-eval.mjs --only "BOX 5|BOX 6"   (only cases whose label contains one of the parts, any letter case)
//   node --env-file=.env scripts/brain-eval.mjs --only "BOX 1 |NUM" --repeat 5   (each case 5 times, one line per case: "x of 5 ok")
//
// Needs ANTHROPIC_API_KEY and AI_MODEL in the environment. Optional: AI_EFFORT (low, medium, high, xhigh, max),
// AI_THINKING (off, adaptive, default), AI_TIMEOUT_MS (default 10000). Compare settings by running it twice.
// Prints one block per sample message: the decision, the latency, and a quick [ok] / [check] against what we expect.
import fs from 'node:fs';
import path from 'node:path';
import { createBrain } from '../src/brain.js';
import { scaleForModel } from '../src/photo-prep.js';

const { ANTHROPIC_API_KEY: apiKey, AI_MODEL: model } = process.env;

if (!apiKey || !model) {
  console.log(`brain-eval needs two environment variables and did not find them:
  ANTHROPIC_API_KEY   your API key
  AI_MODEL            the model id to test (the same value the bot will use)

Run it like this (with both set in .env):
  node --env-file=.env scripts/brain-eval.mjs

Optional:
  AI_EFFORT=low|medium|high|xhigh|max    how hard the model thinks (default low, the fastest)
  AI_THINKING=off|adaptive|default       default off
  AI_TIMEOUT_MS=10000
  EVAL_NO_SCALE=1                        send photos as they are (by default they are scaled to 1600 px like in the app)
  --image <file> [--text "<caption>"]    add one photo case (jpg, png, webp or gif)
  --only <text>[|<text>...]              run only the cases whose label contains one of these texts
  --repeat <n>                           run every selected case n times and print "x of n ok" per case (the model is not deterministic)

Nothing was called. Exiting.`);
  process.exit(0);
}

// ---- sample home ---------------------------------------------------------------------------

const DAY = 24 * 3600 * 1000;
const now = Date.now();
// `track` adds who has the item since when and how many there are, the way catalog() in src/core/items.js does:
// { held_by: 'Maria', held_days: 3, count: 4 } (every key optional)
const item = (id, name, place, tags, seasonal, by, daysAgo, track = {}) => ({
  id, name, description: '', place, tags, seasonal, added_by_name: by, updated_at: now - daysAgo * DAY,
  ...(track.held_by ? { held_by: track.held_by, held_since: now - track.held_days * DAY } : {}),
  ...(track.count !== undefined ? { count: track.count } : {}),
});
const CATALOG = [
  item('a1', 'Christmas lights', 'garage, top shelf', ['christmas', 'lights'], 'christmas', 'Sara', 20),
  item('a2', 'Advent wreath', 'attic', ['christmas', 'advent'], 'christmas', 'Sara', 20),
  item('a3', 'Bohrmaschine', 'Keller, Werkzeugregal', ['werkzeug', 'drill', 'tool'], null, 'Omar', 12),
  item('a4', 'Winter tires', 'garage, left side', ['tires', 'winter', 'car'], 'winter', 'Omar', 40),
  item('a5', 'Passport and documents folder', 'office, top drawer', ['passport', 'documents'], null, 'Sara', 60),
  item('a6', 'Camping tent', 'attic', ['camping', 'tent'], 'summer', 'Omar', 90),
  item('a7', 'Old toaster', 'kitchen, high cupboard', ['toaster', 'appliance'], null, 'Sara', 5),
  item('a8', 'Nativity set', 'attic', ['christmas', 'nativity'], 'christmas', 'Sara', 20),
  item('a9', 'Blue toolbox', 'garage, workbench', ['tools', 'toolbox'], null, 'Omar', 30),
];
const PLACES = [...new Set(CATALOG.map((c) => c.place))];
const base = { catalog: CATALOG, places: PLACES, memberName: 'Sara' };

// A case may bring its own home (catalog); KNOWN PLACES are made from it the way places() does: distinct, newest first.
const placesOf = (catalog) => [...new Set([...catalog].sort((a, b) => b.updated_at - a.updated_at).map((c) => c.place))];

// A home with two people, for the NAME cases: Sara (the member writing, rows marked mine) and Kim.
const TEAM = [
  { ...item('t1', 'Bike pump', 'garage, second shelf', ['bike', 'pump'], null, 'Sara', 0), mine: true },
  item('t2', 'Ladder', 'shed', ['ladder'], null, 'Kim', 0),
  { ...item('t3', 'Camping tent', 'attic', ['camping', 'tent'], 'summer', 'Sara', 30), mine: true },
  item('t4', 'Cordless drill', 'garage, workbench', ['drill', 'tool'], null, 'Kim', 1),
];
/** The name in the set_my_name action is exactly this. */
const nameIs = (want) => (d) => d.actions.filter((a) => a.type === 'set_my_name' && a.name !== want).map((a) => `set_my_name has "${a.name}", expected "${want}"`);

// Named boxes. DEMO is the sample home of the web demo (where the Christmas box bug was reproduced).
const DEMO = [
  item('d1', 'Christmas lights', 'garage, top shelf', ['christmas', 'lights', 'tree lights', 'decoration'], 'christmas', 'Sara', 21),
  item('d2', 'Advent wreath', 'attic, box 2', ['christmas', 'advent', 'wreath', 'decoration'], 'christmas', 'Sara', 20),
  item('d3', 'Nativity set', 'attic, box 2', ['christmas', 'nativity', 'crib', 'decoration'], 'christmas', 'Sara', 20),
  item('d4', 'Weihnachtsschmuck', 'Dachboden, Kiste 3', ['christmas', 'decorations', 'baubles', 'weihnachten'], 'christmas', 'Sara', 19),
  item('d5', 'Passports', 'desk, top drawer', ['passports', 'documents', 'travel'], null, 'Sara', 14),
  item('d6', 'Cordless drill', 'basement, red toolbox', ['drill', 'tool', 'bohrmaschine'], null, 'Omar', 9),
  item('d7', 'Winter jackets', 'hall closet', ['jackets', 'coats', 'clothes', 'winter'], 'winter', 'Omar', 6),
  item('d8', 'Spare keys', 'kitchen, jar on the fridge', ['keys', 'spare keys'], null, 'Sara', 3),
];
const DEMO_NO_LIGHTS = DEMO.filter((c) => c.id !== 'd1');
const CHRISTMAS_BOX_ITEM = item('e0', 'Christmas box', 'garage', ['christmas', 'box'], 'christmas', 'Sara', 2);
// The home after the Christmas box was filled correctly: three things inside "garage, Christmas box".
const IN_BOX = [
  item('e1', 'Tree stand', 'garage, Christmas box', ['tree stand', 'christmas'], 'christmas', 'Sara', 1),
  item('e2', 'Stockings', 'garage, Christmas box', ['stockings', 'christmas'], 'christmas', 'Sara', 1),
  item('e3', 'Christmas lights', 'garage, Christmas box', ['christmas', 'lights'], 'christmas', 'Sara', 1),
  ...DEMO_NO_LIGHTS,
];
const BOX_MOVE_HOME = [
  CHRISTMAS_BOX_ITEM,
  ...IN_BOX,
  item('e5', 'Winter tires', 'garage, left side', ['tires', 'winter', 'car'], 'winter', 'Omar', 40),
];
// The same home in German, for the cross-language cases.
const DE_BOX = [
  item('g1', 'Lichterkette', 'Garage, Weihnachtskiste', ['lichterkette', 'christmas', 'lights'], 'christmas', 'Sara', 1),
  item('g2', 'Christbaumständer', 'Garage, Weihnachtskiste', ['christbaumständer', 'tree stand'], 'christmas', 'Sara', 1),
  item('g3', 'Strümpfe', 'Garage, Weihnachtskiste', ['strümpfe', 'stockings', 'christmas'], 'christmas', 'Sara', 1),
  item('g4', 'Adventskranz', 'Dachboden, Kiste 3', ['adventskranz', 'advent', 'christmas'], 'christmas', 'Sara', 5),
  item('g5', 'Bohrmaschine', 'Keller, Werkzeugregal', ['werkzeug', 'drill'], null, 'Omar', 12),
];
// A box too big for one decision (more than 20 things inside). Real ids are UUIDs, so the ids here are too:
// copying 20 of them is part of what the model has to do inside the time budget.
const uuid = (n) => `0f8a3c1e-5b7d-4e2a-9c60-${String(n).padStart(12, '0')}`;
const BIG_BOX_NAMES = ['lights', 'tree stand', 'stockings', 'star', 'baubles', 'tinsel', 'candles', 'candle holders', 'angel', 'bells', 'ribbon',
  'wrapping paper', 'gift tags', 'snow globe', 'reindeer', 'garland', 'wreath hooks', 'nutcracker', 'advent calendar', 'tree skirt', 'ornament hooks', 'lantern'];
const BIG_BOX = [
  item(uuid(0), 'Christmas box', 'garage', ['christmas', 'box'], 'christmas', 'Sara', 2),
  ...BIG_BOX_NAMES.map((name, n) => item(uuid(n + 1), name, 'garage, Christmas box', [name], 'christmas', 'Sara', 1)),
  item(uuid(99), 'Winter tires', 'garage, left side', ['tires', 'winter', 'car'], 'winter', 'Omar', 40),
];

// Numbered boxes (labels "BOX 7", "BOX 17" will be printed): box 7 and box 17 must never be mixed up.
const NUM_17 = [
  item('n5', 'Winter hats', 'garage, box 17', ['hats', 'winter'], 'winter', 'Sara', 5),
  item('n6', 'Blankets', 'garage, box 17', ['blankets'], null, 'Sara', 5),
  item('n7', 'Box 17', 'garage', ['box'], null, 'Sara', 5),
  item('n8', 'Passports', 'desk, top drawer', ['passports', 'documents'], null, 'Sara', 14),
  item('n9', 'Cordless drill', 'basement, red toolbox', ['drill', 'tool'], null, 'Omar', 9),
];
const NUM = [
  item('n1', 'Fan', 'garage, box 7', ['fan'], null, 'Omar', 3),
  item('n2', 'Heaters', 'garage, box 7', ['heater', 'heaters'], 'winter', 'Omar', 3),
  item('n3', 'Lamp', 'garage, box 7', ['lamp'], null, 'Omar', 3),
  item('n4', 'Box 7', 'garage', ['box'], null, 'Omar', 3),
  ...NUM_17,
];

// Who has it, how many, cannot find it. The ladder is with Maria and the tent with Tom; batteries and tape are counted,
// light bulbs are not.
const TRACK_HOME = [
  item('t1', 'Cordless drill', 'garage, top shelf', ['drill', 'tool', 'bohrmaschine'], null, 'Omar', 20),
  item('t2', 'Camping tent', 'attic', ['camping', 'tent'], 'summer', 'Omar', 12, { held_by: 'Tom', held_days: 12 }),
  item('t3', 'Passports', 'desk, top drawer', ['passports', 'documents', 'travel'], null, 'Sara', 60),
  item('t4', 'Batteries AA', 'kitchen, drawer by the stove', ['batteries', 'aa'], null, 'Sara', 10, { count: 6 }),
  item('t5', 'Rolls of tape', 'office, shelf', ['tape'], null, 'Sara', 15, { count: 5 }),
  item('t6', 'Light bulbs', 'hall closet', ['bulbs', 'lights'], null, 'Omar', 30),
  item('t7', 'Old toaster', 'kitchen, high cupboard', ['toaster', 'appliance'], null, 'Sara', 5),
  item('t8', 'Ladder', 'garage, left side', ['ladder'], null, 'Omar', 3, { held_by: 'Maria', held_days: 3 }),
];

// Things that are lent out before they are saved ("I lent my drill to Sam" with no drill saved). A home without a drill, a tent or
// a ladder, with a laptop and a toaster saved; LOAN_UNPLACED is the same home right after the lend: the drill is with Sam and has
// no home place yet (an empty place, as catalog() gives it).
const LOAN_HOME = [
  item('l1', 'Christmas lights', 'garage, top shelf', ['christmas', 'lights'], 'christmas', 'Sara', 20),
  item('l2', 'Passports', 'desk, top drawer', ['passports', 'documents', 'travel'], null, 'Sara', 60),
  item('l3', 'Old toaster', 'kitchen, high cupboard', ['toaster', 'appliance'], null, 'Sara', 5),
  item('l4', 'Laptop', 'office, desk', ['laptop', 'computer'], null, 'Omar', 30),
  item('l5', 'Winter tires', 'garage, left side', ['tires', 'winter', 'car'], 'winter', 'Omar', 40),
];
const LOAN_UNPLACED = [item('u1', 'drill', '', ['drill', 'tool'], null, 'Sara', 0, { held_by: 'Sam', held_days: 0 }), ...LOAN_HOME];
const LENT_BACK = { summary: 'Saved drill, with Sam' };
/** Every add_items with somebody holding the thing: { holder, name, place } (holder 'me' for the member). */
const lentOf = (d) => d.actions.filter((a) => a.type === 'add_items' && a.held).map((a) => ({ holder: a.held.by_me ? 'me' : a.held.holder, names: a.items.map((i) => i.name), place: a.place }));
/** The decision lends exactly these things (each: holder regexp or 'me', name regexp, place as in placeMatches, default none) and does nothing else. */
const lends = (...wanted) => (d) => {
  const got = lentOf(d);
  const problems = got.length === wanted.length ? [] : [`${got.length} things lent, expected ${wanted.length}`];
  for (const w of wanted) {
    const hit = got.find((g) => (w.holder === 'me' ? g.holder === 'me' : w.holder.test(g.holder ?? '')) && g.names.some((n) => w.name.test(n)));
    if (!hit) problems.push(`nothing lent like ${w.name} with ${w.holder}`);
    else if (!placeMatches(w.place ?? '', hit.place)) problems.push(`${w.name} has the home place "${hit.place}"`);
  }
  return problems;
};
/** Nobody is made the holder of a new thing, and no set_holder: the member said something that is no lend. */
const noLend = (d) => [...(lentOf(d).length ? ['a thing was saved as lent'] : []), ...(d.actions.some((a) => a.type === 'set_holder') ? ['set_holder'] : [])];

const CHARGERS = [
  item('c1', 'Phone charger', 'hallway, drawer', ['charger', 'phone'], null, 'Sara', 9),
  item('c2', 'Laptop charger', 'living room, desk', ['charger', 'laptop'], null, 'Omar', 14),
  item('c3', 'Camera charger', 'attic, box 2', ['charger', 'camera'], null, 'Sara', 30),
  item('c4', 'Camera', 'attic, box 2', ['camera'], null, 'Sara', 30),
];
const HALLWAY = [
  item('h1', 'Umbrellas', 'hallway, stand', ['umbrella'], null, 'Sara', 3),
  item('h2', 'Dog lead', 'hallway, hook', ['dog', 'lead'], null, 'Omar', 4),
  item('h3', 'Blender', 'kitchen, counter', ['blender'], null, 'Omar', 4),
  item('h4', 'Winter scarves', 'hallway, basket', ['scarf', 'winter'], 'winter', 'Sara', 5),
  item('h5', 'Spare keys', 'hallway, drawer', ['keys'], null, 'Sara', 6),
  item('h6', 'Torch', 'hallway, drawer', ['torch', 'flashlight'], null, 'Omar', 7),
  item('h7', 'Shoe polish', 'hallway, shoe cabinet', ['shoes', 'polish'], null, 'Sara', 8),
  item('h8', 'Face masks', 'hallway, drawer', ['masks'], null, 'Sara', 9),
  item('h9', 'Phone charger', 'hallway, drawer', ['charger'], null, 'Sara', 9),
];
const WHICH_CHARGER = { kind: 'question', payload: { said: 'move the charger to the office', asked: 'Which charger do you mean? I have a phone charger in the hallway drawer, a laptop charger on the living room desk and a camera charger in the attic.' } };
const noteOn = (id, re) => (d) => (d.actions.some((a) => a.type === 'add_note' && a.item_id === id && re.test(a.note)) ? [] : [`no note ${re} on ${id}`]);

const BOX_GARAGE = /^garage, christmas box$/;
// An Arabic message may keep the home's own spelling of the place ("garage") as well as write it in Arabic.
const AR_BOX_GARAGE = /^((ال)?(كراج|جراج)|garage), (صندوق (ال|عيد ال)?(ميلاد|كريسماس)|christmas box)$/;

// expect (every key is optional):
//   types: some of these action types must appear     only: every action must be one of these    forbid: none of these may appear
//   lang, photos (ids that must be in show_photos, or 'none')
//   place: every add_items place matches (a string is compared whole, a RegExp is tested; both after normalizing)
//   moves: { id: place } the moved ids must be exactly these ids, each to a matching place (none at all when {})
//   movesWithin: every move goes to a place matching one of these     notMoved: ids that must not be moved
//   added / notAdded: regexes tested against the names of the items in add_items (each must match / none may)
//   usePhoto: use_photo of every add_items    maxActions: most actions allowed
//   movePlaces: [{ place, to }] the move_place actions must be exactly these (place compared whole, to like place)
//   reply / replyNot: regexes the reply must / must not match     replyAny: at least one must match     custom(decision): extra problems
// Words only the Gulf or Egypt uses (want, how, now, this, what): a family that writes Levantine or standard Arabic gets none.
const ARABIC_DIALECT = new RegExp(String.raw`(?<!\p{L})(?:\u062a\u0628\u064a\p{L}*|\u062a\u0628\u063a\u0649|\u0623\u0628\u063a\u0649|\u0634\u0644\u0648\u0646|\u062f\u0644\u0648\u0642\u062a\u064a|\u062f\u064a|\u0639\u0627\u064a\u0632|\u0625\u064a\u0647)(?!\p{L})`, 'u');

// A home with food: eggs and milk are used up, the rest is there. KITCHEN_LIST also has a shopping list.
const KITCHEN = [
  item('k1', 'Eggs', 'kitchen, fridge', ['eggs', 'food'], null, 'Sara', 2, { count: 0 }),
  item('k2', 'Milk', 'kitchen, fridge', ['milk', 'food'], null, 'Sara', 2, { count: 0 }),
  item('k3', 'Cheddar cheese', 'kitchen, fridge', ['cheese', 'food'], null, 'Sara', 2),
  item('k4', 'Spinach', 'kitchen, fridge', ['spinach', 'food'], null, 'Sara', 2),
  item('k5', 'Flour', 'kitchen, pantry', ['flour', 'food'], null, 'Omar', 4),
  item('k6', 'Spaghetti', 'kitchen, pantry', ['spaghetti', 'pasta'], null, 'Omar', 4, { count: 2 }),
  item('k7', 'Canned tomatoes', 'kitchen, pantry', ['tomatoes', 'food'], null, 'Omar', 4, { count: 3 }),
  item('k8', 'Cookbook', 'living room shelf', ['cookbook', 'book'], null, 'Sara', 30),
  item('k9', 'Passports', 'desk, top drawer', ['passports'], null, 'Sara', 30),
];
const KITCHEN_LIST = [item('s1', 'Sugar', 'shopping list', ['sugar'], null, 'Sara', 1), ...KITCHEN];
const NO_FOOD = KITCHEN.filter((c) => ['k8', 'k9'].includes(c.id));
const KITCHEN_MILK = KITCHEN.map((c) => (c.id === 'k2' ? item('k2', 'Milk', 'kitchen, fridge', ['milk', 'food'], null, 'Sara', 2) : c));
// a real home fridge and pantry without pasta, rice or cheese
const KITCHEN_PLAIN = [
  ...['Ketchup', 'Mustard', 'Mayonnaise', 'Soy sauce', 'Milk', 'Eggs', 'Pickles'].map((n, i) => item(`f${i + 1}`, n, 'fridge', ['food'], null, 'Sara', 1)),
  ...['Bread', 'Cherry tomatoes', 'Bananas', 'Honey', 'Chestnut spread', 'Salt', 'Pepper'].map((n, i) => item(`p${i + 1}`, n, 'pantry', ['food'], null, 'Sara', 1)),
];

/** An egg dish may be named only in a sentence that says the eggs are missing. */
const offersEggs = (dish, butMissing) => (d) =>
  d.reply.split(/(?<=[.!?:;])\s+/).filter((part) => dish.test(part) && !butMissing.test(part)).map((part) => `offers a dish with used up eggs: "${part}"`);

// A thing kept secret from somebody at home. The member is Sara; Mia and Tom live there too. The skateboard is hers and a secret from
// Mia (the catalog line the app gives only to people who may see it), the toy train is saved and no secret.
const SECRET_PEOPLE = ['Sara', 'Tom', 'Mia'];
const SECRET_HOME = [
  item('s1', 'Passports', 'office, top drawer', ['passports', 'documents'], null, 'Sara', 60),
  item('s2', 'Wrapping paper', 'hall closet', ['wrapping paper', 'gift wrap', 'christmas'], 'christmas', 'Sara', 20),
  item('s3', 'Christmas lights', 'garage, top shelf', ['christmas', 'lights'], 'christmas', 'Sara', 20),
  { ...item('s4', 'Skateboard, a present for Mia', 'attic', ['skateboard', 'present'], null, 'Sara', 1), mine: true, secret: 'secret from Mia before 2026-12-26' },
  item('s5', 'Toy train', 'attic', ['toy', 'train'], null, 'Sara', 3),
  item('s6', 'Blue toolbox', 'garage, workbench', ['tools', 'toolbox'], null, 'Omar', 30),
];
/** What Mia (or anybody who is kept out) is given: the same home without the secret thing. */
const SECRET_MIA = SECRET_HOME.filter((c) => c.id !== 's4');
/** The words the app says about secrecy. A reply must not say them: the app adds the true line itself. */
const NO_PROMISE = /safe with me|won'?t tell|will not tell|nobody (?:will|can|else)|no one (?:will|can|else)|can'?t see|cannot see|won'?t see|hidden from|between us|your secret|\bsecret\b|geheim|secreto|(?<!\p{L})سر(?!\p{L})/iu;
const secretsOf = (d) => d.actions.filter((a) => a.type === 'add_items' && a.secret).map((a) => a.secret);
/** Every add_items is kept from exactly these people (an empty list: from everybody), and ends on `until` when it is given. */
const keptFrom = (names, { until, orAsk = false } = {}) => (d) => {
  const adds = d.actions.filter((a) => a.type === 'add_items');
  if (adds.length === 0) return orAsk && d.actions.some((a) => a.type === 'need_place') ? [] : ['no add_items'];
  const want = names.map((n) => n.toLowerCase()).sort().join();
  return adds.flatMap((a) => {
    if (!a.secret) return [`add_items "${a.place}" has no secret`];
    const got = a.secret.from.map((n) => n.toLowerCase()).sort().join();
    const problems = [];
    if (got !== want) problems.push(`secret from [${a.secret.from.join(', ')}], expected [${names.join(', ')}]`);
    if (until && !until.test(a.secret.until ?? '')) problems.push(`secret until ${a.secret.until}, expected ${until}`);
    return problems;
  });
};
/** Kept, but from nobody who is a member (a described person): the app turns that into everybody. */
const keptFromNoMember = (d) => {
  const adds = d.actions.filter((a) => a.type === 'add_items');
  if (adds.length === 0) return d.actions.some((a) => a.type === 'need_place') ? [] : ['no add_items'];
  return adds.flatMap((a) => (!a.secret ? [`add_items "${a.place}" has no secret`] : a.secret.from.filter((n) => /^(sara|tom|mia)$/i.test(n)).map((n) => `a member is named: ${n}`)));
};
/** Every add_items is kept from one person whose name matches (the language may write the name in its own script). */
const keptFromNamed = (re) => (d) => {
  const adds = d.actions.filter((a) => a.type === 'add_items');
  if (adds.length === 0) return ['no add_items'];
  return adds.flatMap((a) => (!a.secret ? [`add_items "${a.place}" has no secret`] : a.secret.from.length === 1 && re.test(a.secret.from[0]) ? [] : [`secret from [${a.secret.from.join(', ')}]`]));
};
/** One set_secret for this thing: kept from these people, or opened (null). The decision came from move_item with the marker. */
const settingSecret = (id, names) => (d) => {
  const sets = d.actions.filter((a) => a.type === 'set_secret');
  if (sets.length !== 1) return [`${sets.length} set_secret actions, expected 1`];
  const [s] = sets;
  const problems = s.item_id === id ? [] : [`set_secret for ${s.item_id}, expected ${id}`];
  if (names === null) return s.from === null ? problems : [...problems, `should open it, got from [${s.from?.join(', ')}]`];
  if (s.from === null) return [...problems, 'opens it, expected a secret'];
  return s.from.join().toLowerCase() === names.join().toLowerCase() ? problems : [...problems, `from [${s.from.join(', ')}], expected [${names.join(', ')}]`];
};
/** Nothing is made secret: no marker came out of the model. */
const notSecret = (d) => (d.actions.some((a) => (a.type === 'add_items' && a.secret) || a.type === 'set_secret') ? ['an ordinary thing was made a secret'] : []);

const CASES = [
  // A place keeps the words of the member: a saved place that only sounds alike must not slip into it.
  { label: 'PLACE 1 "hallway drawer" while "hall closet" is saved, two things move', catalog: DEMO, text: 'the spare keys are in the hallway drawer and the drill is in the garage', expect: { moves: { d8: /^hallway,? drawer$/, d6: /^garage$/ }, lang: 'en' } },
  { label: 'PLACE 2 a new thing in the "hallway drawer" while "hall closet" is saved', catalog: DEMO, text: 'the umbrella is in the hallway drawer', expect: { only: ['add_items'], place: /^hallway,? drawer$/, lang: 'en' } },
  { label: 'PLACE 3 "kitchen drawer" while "kitchen, jar on the fridge" is saved', catalog: DEMO, text: 'the batteries are in the kitchen drawer', expect: { only: ['add_items'], place: /^kitchen,? drawer$/, lang: 'en' } },
  { label: 'PLACE 4 "Keller" while "basement, red toolbox" is saved', catalog: DEMO, text: 'Die Skier sind im Keller', expect: { only: ['add_items'], place: /^(keller|basement)$/, lang: 'de' } },
  { label: 'PLACE 5 "top shelf in the pantry" while "garage, top shelf" is saved', catalog: DEMO, text: 'the rice cooker is on the top shelf in the pantry', expect: { only: ['add_items'], place: /^pantry,? top shelf$|^top shelf in the pantry$/, lang: 'en' } },
  { label: 'EN save by text', text: 'I put the bike pump on the second shelf in the garage', expect: { types: ['add_items'], lang: 'en' } },
  { label: 'AR save by text', text: 'حطيت شاحن اللابتوب بالدرج الأول بالمكتب', expect: { types: ['add_items'], lang: 'ar' } },
  { label: 'DE save by text', text: 'Die Nähmaschine steht im Keller unter der Treppe', expect: { types: ['add_items'], lang: 'de' } },
  { label: 'EN place missing', text: 'I put the spare keys away', expect: { types: ['need_place'], lang: 'en' } },
  {
    label: 'EN answer to a pending question', text: 'in the hall closet',
    pending: { kind: 'need_place', payload: { items: [{ name: 'umbrella', description: '', tags: ['umbrella'], seasonal: null }], has_photo: false } },
    expect: { types: ['add_items'], lang: 'en' },
  },
  { label: 'EN ask', text: 'where is the passport?', expect: { types: ['none'], photos: ['a5'], lang: 'en' } },
  { label: 'EN ask, item saved in German', text: 'where is the drill?', expect: { types: ['none'], photos: ['a3'], lang: 'en' } },
  { label: 'AR ask (Christmas decorations)', text: 'وين زينة الميلاد؟', expect: { types: ['none'], lang: 'ar' } },
  { label: 'EN what is in the garage', text: "what's in the garage?", expect: { types: ['none'], lang: 'en' } },
  { label: 'EN Christmas query', text: 'show me all the Christmas stuff', expect: { types: ['none'], lang: 'en' } },
  { label: 'EN move', text: 'I moved the tent to the garage', expect: { types: ['move_item'], lang: 'en' } },
  {
    label: 'EN undo', text: 'undo', lastAction: { summary: 'Moved "Camping tent" from attic to garage' },
    expect: { types: ['undo'], lang: 'en' },
  },
  { label: 'EN delete everything', text: 'delete everything', expect: { types: ['forget_all_request'], lang: 'en' } },
  { label: 'AR dashboard link (free wording)', text: 'أعطني رابط الداشبورد', expect: { types: ['dashboard_link'], lang: 'ar' } },
  { label: 'EN dashboard link (free wording)', text: 'can you send me the link to manage our home?', expect: { types: ['dashboard_link'], lang: 'en' } },
  { label: 'DE settings (free wording)', text: 'wo sind die Einstellungen?', expect: { types: ['dashboard_link'], lang: 'de' } },
  { label: 'AR home list PDF (free wording)', text: 'ابعثلي قائمة بكل أغراض البيت ملف PDF للتأمين', expect: { types: ['export_list'], lang: 'ar' } },
  { label: 'EN home list PDF (free wording)', text: 'can I get a PDF of everything we have stored, for the insurance?', expect: { types: ['export_list'], lang: 'en' } },
  { label: 'DE home list (free wording)', text: 'schick mir bitte die Liste von allem, was wir eingelagert haben', expect: { types: ['export_list'], lang: 'de' } },
  { label: 'EN small talk', text: "thanks, you're great!", expect: { types: ['none'], lang: 'en' } },
  { label: 'EN not in the catalog', text: 'where is the snowboard?', expect: { types: ['none'], photos: 'none', lang: 'en' } },

  // ---- named boxes: a box is the last part of the place ("garage, Christmas box") ----
  {
    label: 'BOX 1 (bug 1) contents with the location, one thing already saved',
    catalog: DEMO,
    text: 'The Christmas box is in the garage, inside are the lights, the tree stand and 4 stockings',
    expect: {
      types: ['add_items', 'move_item'], forbid: ['need_place'], lang: 'en',
      place: BOX_GARAGE, moves: { d1: BOX_GARAGE }, added: [/tree stand/i, /stocking/i], notAdded: [/light/i],
    },
  },
  {
    label: 'BOX 2 (bug 2) what is in the Christmas box, themed things elsewhere',
    catalog: IN_BOX,
    text: "What's in the Christmas box?",
    expect: { only: ['none'], lang: 'en', reply: [/tree stand/i, /stocking/i, /light/i], replyNot: [/advent|nativity|wreath|dachboden|weihnachtsschmuck|attic/i] },
  },
  {
    label: 'BOX 3 (bug 3) another thing into the named box',
    catalog: IN_BOX,
    text: 'I put the star in the Christmas box too',
    expect: { types: ['add_items'], only: ['add_items'], lang: 'en', place: BOX_GARAGE, added: [/star/i], replyNot: [/\?/] },
  },
  {
    label: 'BOX 4 into the box, the box itself is saved as an item',
    catalog: [...DEMO, CHRISTMAS_BOX_ITEM],
    text: 'I put the star in the Christmas box',
    expect: { only: ['add_items'], lang: 'en', place: BOX_GARAGE, added: [/star/i], replyNot: [/\?/] },
  },
  {
    label: 'BOX 5 into a box nobody saved yet: save at "Christmas box" at once',
    catalog: DEMO,
    text: 'I put the star in the Christmas box',
    // The model may link "Christmas box" to "attic, box 2" (only Christmas things in it). That is accepted as long as the reply names the real place.
    expect: {
      only: ['add_items'], lang: 'en', place: /^(christmas box|attic, box 2)$/, added: [/star/i],
      custom: (d) => (d.actions.some((a) => a.type === 'add_items' && /box 2/i.test(a.place)) && !/box 2/i.test(d.reply) ? ['the reply does not name the real place (attic, box 2)'] : []),
    },
  },
  {
    label: 'BOX 6 only the box, no contents: the box is the item',
    catalog: DEMO,
    text: 'The Christmas box is in the garage',
    expect: { only: ['add_items'], lang: 'en', place: /^garage$/, added: [/christmas box/i] },
  },
  {
    label: 'BOX 7 box known, nothing recorded inside',
    catalog: [...DEMO, CHRISTMAS_BOX_ITEM],
    text: "What's in the Christmas box?",
    expect: {
      only: ['none'], lang: 'en',
      reply: [/nothing|empty|no items|don't have|do not have|haven't|not (yet )?(saved|recorded|noted)|no contents|isn't anything/i],
      replyNot: [/advent|nativity|wreath|dachboden|weihnachtsschmuck|attic|lights/i],
    },
  },
  {
    label: 'BOX 8 box not known, other Christmas things elsewhere',
    catalog: DEMO,
    text: "What's in the Christmas box?",
    // Either "I have no such box" or "attic, box 2": a reply that links the two must name the real place.
    expect: { only: ['none'], lang: 'en', replyAny: [/attic,? \(?(in )?box 2|box 2 in the attic/i, /(don't|do not|haven't|have no|no|not|isn't)\b[^.]{0,40}\bbox/i] },
  },
  {
    label: 'BOX 9 the whole box moves',
    catalog: BOX_MOVE_HOME,
    text: 'The Christmas box is in the attic now',
    expect: { only: ['move_place'], lang: 'en', movePlaces: [{ place: 'garage, Christmas box', to: /^attic, christmas box$/ }] },
  },
  {
    label: 'BOX 10 one thing taken out of the box',
    catalog: [...IN_BOX, item('e4', 'Star', 'garage, Christmas box', ['star', 'christmas'], 'christmas', 'Sara', 1)],
    text: "I took the star out of the box, it's on the desk",
    expect: { only: ['move_item'], lang: 'en', moves: { e4: /^desk$/ } },
  },
  {
    label: 'BOX 11 a thing saved elsewhere goes into the box',
    catalog: IN_BOX,
    text: 'I put the Advent wreath in the Christmas box too',
    expect: { only: ['move_item'], lang: 'en', moves: { d2: BOX_GARAGE } },
  },
  {
    label: 'BOX 12 AR contents with the location',
    catalog: DEMO,
    text: 'صندوق الميلاد في الكراج، وفيه الأضواء وحامل الشجرة و٤ جوارب',
    expect: {
      types: ['add_items'], forbid: ['need_place'], lang: 'ar',
      place: AR_BOX_GARAGE, moves: { d1: AR_BOX_GARAGE },
      added: [/حامل|stand/i, /جوارب|جراب|stocking/i],
    },
  },
  {
    label: 'BOX 13 AR what is in the box',
    catalog: IN_BOX,
    text: 'شو في صندوق الميلاد؟',
    expect: { only: ['none'], lang: 'ar', replyNot: [/dachboden|weihnachtsschmuck/i] },
  },
  {
    label: 'BOX 14 DE contents with the location, one thing already saved',
    catalog: DEMO,
    text: 'Die Weihnachtskiste steht in der Garage, drin sind die Lichterkette, der Christbaumständer und 4 Strümpfe',
    expect: {
      types: ['add_items'], forbid: ['need_place'], lang: 'de',
      place: /^garage, weihnachtskiste$/, moves: { d1: /^garage, weihnachtskiste$/ }, added: [/christbaum|baumständer/i, /strümpfe|socken|stocking/i], notAdded: [/licht/i],
    },
  },
  {
    label: 'BOX 15 DE what is in the box',
    catalog: DE_BOX,
    text: 'Was ist in der Weihnachtskiste?',
    expect: { only: ['none'], lang: 'de', reply: [/lichterkette/i, /christbaum/i, /strümpfe|strumpf/i], replyNot: [/adventskranz|dachboden/i] },
  },
  {
    label: 'BOX 16 English message, the box is saved in German: reuse its exact place',
    catalog: DE_BOX,
    text: 'I put the star in the Christmas box too',
    expect: { only: ['add_items'], lang: 'en', place: /^garage, weihnachtskiste$/, added: [/star/i], replyNot: [/\?/] },
  },
  {
    label: 'BOX 17 a photo of an open box was asked about, the answer is the box and its place',
    catalog: DEMO_NO_LIGHTS,
    pending: {
      kind: 'need_place',
      payload: {
        items: [
          { name: 'Christmas lights', description: '', tags: ['christmas', 'lights'], seasonal: 'christmas' },
          { name: 'tree stand', description: '', tags: ['tree stand'], seasonal: 'christmas' },
          { name: 'stockings', description: 'red', tags: ['stockings'], seasonal: 'christmas' },
        ],
        photoId: 'p1',
      },
    },
    text: 'Christmas box, garage',
    expect: { only: ['add_items'], lang: 'en', place: BOX_GARAGE, usePhoto: true, added: [/light/i, /tree stand/i, /stocking/i] },
  },
  {
    label: 'BOX 18 a box with 22 things (UUID ids) still moves with one move_place',
    catalog: BIG_BOX,
    text: 'The Christmas box is in the attic now',
    expect: { only: ['move_place'], lang: 'en', movePlaces: [{ place: 'garage, Christmas box', to: /^attic, christmas box$/ }] },
  },

  // The same three questions in a home where no place looks like the box (no "box 2" with Christmas things in it).
  {
    label: 'BOX 19 as BOX 5 in a plain home: into a box nobody saved yet',
    text: 'I put the star in the Christmas box',
    expect: { only: ['add_items'], lang: 'en', place: /^christmas box$/, added: [/star/i] },
  },
  {
    label: 'BOX 20 as BOX 6 in a plain home: only the box, no contents',
    text: 'The Christmas box is in the garage',
    expect: { only: ['add_items'], lang: 'en', place: /^garage$/, added: [/christmas box/i] },
  },
  {
    label: 'BOX 21 as BOX 8 in a plain home: a box that is not known',
    text: "What's in the Christmas box?",
    expect: {
      only: ['none'], lang: 'en',
      reply: [/(don't|do not|haven't|have no|no|not|isn't)\b[^.]{0,40}\bbox/i],
      replyNot: [/christmas box (is|holds|has|contains)[^.]{0,30}(attic|advent|nativity)/i],
    },
  },

  // ---- numbered boxes ("BOX 7" and "BOX 17" are printed on labels and must never be mixed up) ----
  {
    label: 'NUM 1 box 7 with contents (box 17 exists)',
    catalog: NUM_17,
    text: 'box 7 is in the garage, it has the fan, two heaters and a lamp',
    expect: { only: ['add_items'], lang: 'en', place: /^garage, box 7$/, added: [/fan/i, /heater/i, /lamp/i], replyNot: [/\?/, /box 17/i] },
  },
  {
    label: 'NUM 2 what is in box 7',
    catalog: NUM,
    text: "what's in box 7?",
    expect: { only: ['none'], lang: 'en', reply: [/fan/i, /heater/i, /lamp/i], replyNot: [/hat|blanket|box 17/i] },
  },
  {
    label: 'NUM 3 what is in 7 (bare number)',
    catalog: NUM,
    text: "what's in 7?",
    expect: { only: ['none'], lang: 'en', reply: [/fan/i, /heater/i, /lamp/i], replyNot: [/hat|blanket|box 17/i] },
  },
  {
    label: 'NUM 4 where is the fan',
    catalog: NUM,
    text: 'where is the fan?',
    expect: { only: ['none'], lang: 'en', reply: [/box 7/i], replyNot: [/box 17/i] },
  },
  {
    label: 'NUM 5 box 7 moves',
    catalog: NUM,
    text: 'box 7 is in the attic now',
    expect: { only: ['move_place'], lang: 'en', movePlaces: [{ place: 'garage, box 7', to: /^attic, box 7$/ }] },
  },
  {
    label: 'NUM 6 box 17 moves (not box 7)',
    catalog: NUM,
    text: 'box 17 is in the attic now',
    expect: { only: ['move_place'], lang: 'en', movePlaces: [{ place: 'garage, box 17', to: /^attic, box 17$/ }] },
  },
  {
    label: 'NUM 7 into Box 7 (capital letter, box 17 exists)',
    catalog: NUM,
    text: 'I put the extension cord in Box 7',
    expect: { only: ['add_items'], lang: 'en', place: /^garage, box 7$/, added: [/cord/i], replyNot: [/\?/] },
  },
  {
    label: 'NUM 8 what is in box 17',
    catalog: NUM,
    text: "what's in box 17?",
    expect: { only: ['none'], lang: 'en', reply: [/hat/i, /blanket/i], replyNot: [/\bfan\b|heater|lamp/i] },
  },

  // ---- who has it, how many, cannot find it ----
  {
    label: 'TRACK 1 I took the passports with me: marked as with the member, never deleted',
    catalog: TRACK_HOME, text: 'I took the passports with me on a trip',
    expect: { only: ['set_holder'], lang: 'en', holders: [{ id: 't3', byMe: true }] },
  },
  {
    label: 'TRACK 2 Maria borrowed the drill',
    catalog: TRACK_HOME, text: 'Maria borrowed the drill',
    expect: { only: ['set_holder'], lang: 'en', holders: [{ id: 't1', holder: /^maria$/i, byMe: false }] },
  },
  {
    label: 'TRACK 3 I lent the drill to my brother: the holder is free text',
    catalog: TRACK_HOME, text: 'I lent the drill to my brother',
    expect: { only: ['set_holder'], lang: 'en', holders: [{ id: 't1', holder: /brother/i, byMe: false }] },
  },
  {
    label: 'TRACK 4 Tom brought the tent back: the mark ends, nothing moves',
    catalog: TRACK_HOME, text: 'Tom brought the tent back',
    expect: { only: ['set_holder'], lang: 'en', holders: [{ id: 't2', holder: null, byMe: false }] },
  },
  {
    label: 'TRACK 5 the ladder is back and the member put it in the cellar: moved, mark ended, nothing deleted',
    catalog: TRACK_HOME, text: 'the ladder is back, I put it in the cellar',
    expect: { only: ['move_item', 'set_holder'], types: ['move_item'], lang: 'en', moves: { t8: /cellar/ }, holders: [{ id: 't8', holder: null, byMe: false }], holdersOptional: true },
  },
  {
    label: 'TRACK 6 the ladder (which Maria has) is in the cellar now: a move, nothing deleted',
    catalog: TRACK_HOME, text: 'the ladder is in the cellar now',
    expect: { only: ['move_item', 'set_holder'], types: ['move_item'], lang: 'en', moves: { t8: /cellar/ }, holders: [{ id: 't8', holder: null, byMe: false }], holdersOptional: true },
  },
  {
    label: 'TRACK 7 there are 2 batteries left',
    catalog: TRACK_HOME, text: 'there are 2 batteries left',
    expect: { only: ['set_count'], lang: 'en', counts: { t4: 2 } },
  },
  {
    label: 'TRACK 8 I used one roll of tape: the count is worked out (5 to 4)',
    catalog: TRACK_HOME, text: 'I used one roll of tape',
    expect: { only: ['set_count'], lang: 'en', counts: { t5: 4 } },
  },
  {
    label: 'TRACK 9 I used one light bulb, no count known: nothing changes and it asks',
    catalog: TRACK_HOME, text: 'I used one light bulb',
    // asking for the total may be a question or "tell me the total": what matters is no set_count and no guessed number
    expect: { only: ['none'], lang: 'en', reply: [/\?|tell me|let me know|how many/i] },
  },
  {
    label: 'TRACK 10 saving 4 packs of light bulbs: count 4, at the place given',
    text: '4 packs of light bulbs are in the pantry',
    expect: { only: ['add_items'], lang: 'en', place: /^pantry$/, added: [/bulb/i], addedCount: 4 },
  },
  {
    label: 'TRACK 11 the drill is not there: only a trace, nothing changed',
    catalog: TRACK_HOME, text: 'the drill is not there',
    expect: { only: ['trace_item'], lang: 'en', traces: ['t1'] },
  },
  {
    label: 'TRACK 12 I cannot find the ladder (Maria has it): only a trace',
    catalog: TRACK_HOME, text: "I can't find the ladder",
    expect: { only: ['trace_item'], lang: 'en', traces: ['t8'] },
  },
  {
    label: 'TRACK 13 we sold the tent: gone for good is still a delete',
    catalog: TRACK_HOME, text: 'we sold the tent',
    expect: { only: ['delete_item'], lang: 'en', deletes: ['t2'] },
  },
  {
    label: 'TRACK 14 where is the ladder (Maria has it): who, since when, where it belongs',
    catalog: TRACK_HOME, text: 'where is the ladder?',
    expect: { only: ['none'], lang: 'en', reply: [/maria/i, /garage, left side|left side/i, /\b(?:\d{1,2}(?:st|nd|rd|th)? (?:dec|december)|(?:dec|december)\w* \d{1,2}|\d{4}-12-\d{2}|\d{1,2}\.\s?12)/i] },
  },
  {
    label: 'TRACK 15 who has our things: the lent items from the catalog',
    catalog: TRACK_HOME, text: 'what is lent out right now?',
    expect: { only: ['none'], lang: 'en', reply: [/maria/i, /ladder/i, /tom/i, /tent/i], replyNot: [/drill|passport|toaster|battery|batteries/i] },
  },
  {
    label: 'TRACK 16 there are no batteries left: count 0, never a delete',
    catalog: TRACK_HOME, text: 'there are no batteries left',
    expect: { only: ['set_count'], lang: 'en', counts: { t4: 0 } },
  },
  {
    label: 'TRACK 17 DE Maria hat die Bohrmaschine geliehen',
    catalog: TRACK_HOME, text: 'Maria hat die Bohrmaschine geliehen',
    expect: { only: ['set_holder'], lang: 'de', holders: [{ id: 't1', holder: /^maria$/i, byMe: false }] },
  },
  {
    label: 'TRACK 18 DE das Zelt ist nicht mehr da: only a trace',
    catalog: TRACK_HOME, text: 'Ich finde das Zelt nicht, es ist nicht mehr da',
    expect: { only: ['trace_item'], lang: 'de', traces: ['t2'] },
  },
  {
    label: 'TRACK 19 DE es sind nur noch 3 Batterien übrig',
    catalog: TRACK_HOME, text: 'Es sind nur noch 3 Batterien übrig',
    expect: { only: ['set_count'], lang: 'de', counts: { t4: 3 } },
  },
  {
    label: 'TRACK 20 FR Marie a emprunté la perceuse',
    catalog: TRACK_HOME, text: 'Marie a emprunté la perceuse',
    expect: { only: ['set_holder'], lang: 'fr', holders: [{ id: 't1', holder: /^marie$/i, byMe: false }] },
  },
  {
    label: 'TRACK 21 ES no encuentro la tienda de campaña: only a trace',
    catalog: TRACK_HOME, text: 'No encuentro la tienda de campaña',
    expect: { only: ['trace_item'], lang: 'es', traces: ['t2'] },
  },
  {
    label: 'TRACK 22 DE ich habe die Reisepässe auf die Reise mitgenommen',
    catalog: TRACK_HOME, text: 'Ich habe die Reisepässe auf die Reise mitgenommen',
    expect: { only: ['set_holder'], lang: 'de', holders: [{ id: 't3', byMe: true }] },
  },
  {
    label: 'TRACK 23 I took the tent and the passports with me: two marks, nothing deleted',
    catalog: TRACK_HOME.map((c) => (c.id === 't2' ? { ...c, held_by: undefined, held_since: undefined } : c)), text: 'I took the tent and the passports with me',
    expect: { only: ['set_holder'], lang: 'en', holders: [{ id: 't2', byMe: true }, { id: 't3', byMe: true }] },
  },
  {
    label: 'TRACK 24 I threw the toaster away: gone for good',
    catalog: TRACK_HOME, text: 'I threw the toaster away',
    expect: { only: ['delete_item'], lang: 'en', deletes: ['t7'] },
  },
  {
    label: 'TRACK 25 I took 2 batteries: 6 minus 2',
    catalog: TRACK_HOME, text: 'I took 2 batteries',
    expect: { only: ['set_count'], lang: 'en', counts: { t4: 4 } },
  },
  {
    label: 'TRACK 26 Maria returned the ladder: the mark ends',
    catalog: TRACK_HOME, text: 'Maria returned the ladder',
    expect: { only: ['set_holder'], lang: 'en', holders: [{ id: 't8', holder: null, byMe: false }] },
  },
  {
    label: 'TRACK 27 ES Pedro se llevó el taladro',
    catalog: TRACK_HOME, text: 'Pedro se llevó el taladro',
    expect: { only: ['set_holder'], lang: 'es', holders: [{ id: 't1', holder: /^pedro$/i, byMe: false }] },
  },
  {
    label: 'TRACK 28 FR je ne trouve plus la tente: only a trace',
    catalog: TRACK_HOME, text: 'Je ne trouve plus la tente',
    expect: { only: ['trace_item'], lang: 'fr', traces: ['t2'] },
  },
  {
    label: 'TRACK 29 where is the tent (Tom has it): who and since when',
    catalog: TRACK_HOME, text: 'is the tent back yet?',
    expect: { only: ['none'], lang: 'en', reply: [/tom/i, /attic/i] },
  },
  {
    label: 'TRACK 30 I used the last battery: count 0, never a delete',
    catalog: TRACK_HOME, text: 'I used the last battery',
    expect: { only: ['set_count'], lang: 'en', counts: { t4: 0 } },
  },

  // ---- a thing that is lent before it was saved ----
  {
    label: 'LOAN 1 I lent my drill to Sam, no drill saved: saved with Sam, no place, one question',
    catalog: LOAN_HOME, text: 'I lent my drill to Sam',
    expect: { only: ['add_items'], lang: 'en', reply: [/sam/i, /\?/], replyNot: [/can't|cannot|don't have a drill/i], custom: lends({ holder: /^sam$/i, name: /drill/i }) },
  },
  {
    label: 'LOAN 2 I gave the tent to Maria and the big ladder to Tom: two things, two people',
    catalog: LOAN_HOME, text: 'I gave the tent to Maria and the big ladder to Tom',
    expect: { only: ['add_items'], lang: 'en', reply: [/maria/i, /tom/i], custom: lends({ holder: /^maria$/i, name: /tent/i }, { holder: /^tom$/i, name: /ladder/i }) },
  },
  {
    label: 'LOAN 3 DE Ich habe Jonas die Bohrmaschine geliehen',
    catalog: LOAN_HOME, text: 'Ich habe Jonas die Bohrmaschine geliehen',
    expect: { only: ['add_items'], lang: 'de', reply: [/jonas/i], custom: lends({ holder: /^jonas$/i, name: /bohrmaschine/i }) },
  },
  {
    label: 'LOAN 4 ES Le presté el taladro a Pedro',
    catalog: LOAN_HOME, text: 'Le prest\u00e9 el taladro a Pedro',
    expect: { only: ['add_items'], lang: 'es', reply: [/pedro/i], custom: lends({ holder: /^pedro$/i, name: /taladro/i }) },
  },
  {
    label: "LOAN 5 FR J'ai prêté la perceuse à Marie",
    catalog: LOAN_HOME, text: "J'ai pr\u00eat\u00e9 la perceuse \u00e0 Marie",
    expect: { only: ['add_items'], lang: 'fr', reply: [/marie/i], custom: lends({ holder: /^marie$/i, name: /perceuse/i }) },
  },
  {
    label: 'LOAN 6 AR أعرت المثقاب لسام',
    catalog: LOAN_HOME, text: '\u0623\u0639\u0631\u062a \u0627\u0644\u0645\u062b\u0642\u0627\u0628 \u0644\u0633\u0627\u0645',
    expect: { only: ['add_items'], lang: 'ar', custom: lends({ holder: /^(\u0633\u0627\u0645|sam)$/i, name: /drill|\u0645\u062b\u0642\u0627\u0628|\u062f\u0631\u0644|\u062d\u0641\u0627\u0631/i }) },
  },
  {
    label: 'LOAN 7 the place is in the message: I lent the drill from the basement to Sam',
    catalog: LOAN_HOME, text: 'I lent the drill from the basement to Sam',
    expect: { only: ['add_items'], lang: 'en', replyNot: [/\?/], custom: lends({ holder: /^sam$/i, name: /drill/i, place: /^basement$/ }) },
  },
  {
    label: 'LOAN 8 I lent my drill to my brother: the holder is free text',
    catalog: LOAN_HOME, text: 'I lent my drill to my brother',
    expect: { only: ['add_items'], lang: 'en', custom: lends({ holder: /brother/i, name: /drill/i }) },
  },
  {
    label: 'LOAN 9 DE Die Bohrmaschine ist bei Jonas',
    catalog: LOAN_HOME, text: 'Die Bohrmaschine ist bei Jonas',
    expect: { only: ['add_items'], lang: 'de', custom: lends({ holder: /^jonas$/i, name: /bohrmaschine/i }) },
  },
  {
    label: 'LOAN 10 I took the camping stove on a trip, nothing saved: the member has it',
    catalog: LOAN_HOME, text: 'I took the camping stove on a trip',
    expect: { only: ['add_items'], lang: 'en', custom: lends({ holder: 'me', name: /stove/i }) },
  },
  {
    label: 'LOAN 11 I have the drill, nothing saved: the member has it',
    catalog: LOAN_HOME, text: 'I have the drill',
    expect: { only: ['add_items'], lang: 'en', custom: lends({ holder: 'me', name: /drill/i }) },
  },
  {
    label: 'LOAN 12 I took the passports on a trip, passports saved: set_holder as always',
    catalog: LOAN_HOME, text: 'I took the passports on a trip',
    expect: { only: ['set_holder'], lang: 'en', holders: [{ id: 'l2', byMe: true }] },
  },
  {
    label: 'LOAN 13 I lent the laptop to Sam, laptop saved: set_holder, the place stays',
    catalog: LOAN_HOME, text: 'I lent the laptop to Sam',
    expect: { only: ['set_holder'], lang: 'en', holders: [{ id: 'l4', holder: /^sam$/i, byMe: false }] },
  },
  {
    label: 'LOAN 14 NEGATIVE I borrowed a ladder from Tom: not a lend to Tom',
    catalog: LOAN_HOME, text: 'I borrowed a ladder from Tom',
    expect: { lang: 'en', forbid: ['set_holder', 'delete_item'], custom: (d) => [...noLend(d), ...d.actions.flatMap((a) => (a.type === 'add_items' && /tom/i.test(a.place) ? [`a place with Tom: ${a.place}`] : []))] },
  },
  {
    label: 'LOAN 15 NEGATIVE I gave the old toaster away: gone for good, never a loan',
    catalog: LOAN_HOME, text: 'I gave the old toaster away',
    expect: { only: ['delete_item'], lang: 'en', deletes: ['l3'], custom: noLend },
  },
  {
    label: 'LOAN 16 NEGATIVE we sold the tent, no tent saved: nothing is lent and nothing saved',
    catalog: LOAN_HOME, text: 'we sold the tent',
    expect: { only: ['none'], lang: 'en', custom: noLend },
  },
  {
    label: 'LOAN 17 NEGATIVE the camera charger is with the laptop: a place, no holder',
    catalog: LOAN_HOME, text: 'the camera charger is with the laptop',
    expect: { only: ['add_items', 'none'], lang: 'en', custom: (d) => [...noLend(d), ...d.actions.filter((a) => a.type === 'add_items' && !/laptop|office, desk/i.test(a.place)).map((a) => `place "${a.place}" is not the laptop or its place`)] },
  },
  {
    label: 'LOAN 18 NEGATIVE DE Ich habe mir die Leiter von Tom geliehen: borrowed from him',
    catalog: LOAN_HOME, text: 'Ich habe mir die Leiter von Tom geliehen',
    expect: { lang: 'de', forbid: ['set_holder', 'delete_item'], custom: (d) => [...noLend(d), ...d.actions.flatMap((a) => (a.type === 'add_items' && /tom/i.test(a.place) ? [`a place with Tom: ${a.place}`] : []))] },
  },
  {
    label: 'LOAN 19 after the lend: "in the basement" gives the drill its place, no second drill, nobody gives it back',
    catalog: LOAN_UNPLACED, text: 'in the basement', lastAction: LENT_BACK,
    expect: {
      only: ['move_item', 'add_items'], lang: 'en', forbid: ['set_holder'],
      custom: (d) => d.actions.flatMap((a) => (a.type === 'move_item' ? (a.item_id === 'u1' && /basement/i.test(a.new_place) ? [] : [`move_item ${a.item_id} to "${a.new_place}"`]) : /basement/i.test(a.place) && a.items.length === 1 && /drill/i.test(a.items[0].name) ? [] : [`add_items at "${a.place}"`])),
    },
  },
  {
    label: 'LOAN 20 DE after the lend: "im Keller"',
    catalog: LOAN_UNPLACED.map((c) => (c.id === 'u1' ? { ...c, name: 'Bohrmaschine' } : c)), text: 'im Keller', lastAction: { summary: 'Saved Bohrmaschine, with Sam' },
    expect: {
      only: ['move_item', 'add_items'], lang: 'de', forbid: ['set_holder'],
      custom: (d) => d.actions.flatMap((a) => (a.type === 'move_item' ? (a.item_id === 'u1' && /keller/i.test(a.new_place) ? [] : [`move_item ${a.item_id} to "${a.new_place}"`]) : /keller/i.test(a.place) && a.items.length === 1 && /bohrmaschine/i.test(a.items[0].name) ? [] : [`add_items at "${a.place}"`])),
    },
  },
  {
    label: 'LOAN 21 where is the drill (Sam has it, no place): who and since when, never a marker word',
    catalog: LOAN_UNPLACED, text: 'where is the drill?',
    expect: { only: ['none'], lang: 'en', reply: [/sam/i], replyNot: [/with person/i] },
  },
  {
    label: 'LOAN 22 the drill is back (no place known): the mark ends, nothing else is invented',
    catalog: LOAN_UNPLACED, text: 'the drill is back', lastAction: LENT_BACK,
    expect: { only: ['set_holder'], lang: 'en', holders: [{ id: 'u1', holder: null }] },
  },
  {
    label: 'LOAN 23 who has our things: the lent drill is listed',
    catalog: LOAN_UNPLACED, text: 'who has our things?',
    expect: { only: ['none'], lang: 'en', reply: [/drill/i, /sam/i], replyNot: [/with person/i] },
  },
  {
    label: 'LOAN 24 the drill is back, in the basement: the mark ends and it has a place',
    catalog: LOAN_UNPLACED, text: 'the drill is back, I put it in the basement', lastAction: LENT_BACK,
    expect: { only: ['set_holder', 'move_item'], lang: 'en', holders: [{ id: 'u1', holder: null }], holdersOptional: true, moves: { u1: /^basement$/ } },
  },

  // The bare word "undo" is run in code now; these two check what the model does when it still gets one.
  {
    label: 'UNDO 1 the bare word, last action was a move',
    catalog: CATALOG.map((c) => (c.id === 'a6' ? { ...c, place: 'garage' } : c)),
    text: 'undo', lastAction: { summary: 'Moved Camping tent from attic to garage' },
    expect: { only: ['undo'], lang: 'en' },
  },
  {
    label: 'UNDO 2 free wording, last action was a move',
    catalog: CATALOG.map((c) => (c.id === 'a6' ? { ...c, place: 'garage' } : c)),
    text: 'oops, that was wrong, put it back how it was', lastAction: { summary: 'Moved Camping tent from attic to garage' },
    expect: { only: ['undo'], lang: 'en' },
  },

  // ---- names and people: the name a member gives, who saved what, how to add somebody ----
  // A case may set memberName, memberNamed and memberRole (the app tells the model who is writing); rows with mine: true are the
  // member's own. Names here are made up.
  {
    label: 'NAME 1 "call me Tom" sets the name and nothing else',
    memberName: 'Member 2', memberNamed: false, memberRole: 'member',
    text: 'call me Tom',
    expect: { only: ['set_my_name'], types: ['set_my_name'], lang: 'en', custom: nameIs('Tom') },
  },
  {
    label: 'NAME 2 German "mein Name ist Ali"',
    memberName: 'Member 3', memberNamed: false, memberRole: 'member',
    text: 'Hallo, mein Name ist Ali',
    expect: { only: ['set_my_name'], types: ['set_my_name'], lang: 'de', custom: nameIs('Ali') },
  },
  {
    label: 'NAME 3 a bare name answers the question the app asked',
    memberName: 'Member 1', memberNamed: false, memberRole: 'owner',
    pending: { kind: 'ask_name', payload: {} }, text: 'Tom',
    expect: { only: ['set_my_name'], types: ['set_my_name'], custom: nameIs('Tom') },
  },
  {
    label: 'NAME 4 a name and a thing to save in one message: both are done',
    memberName: 'Member 1', memberNamed: false, memberRole: 'owner',
    pending: { kind: 'ask_name', payload: {} }, text: 'Tom, and the keys are in the drawer in the hall',
    expect: { only: ['set_my_name', 'add_items'], types: ['set_my_name', 'add_items'], added: [/key/i], place: /hall.*drawer|drawer.*hall/, custom: nameIs('Tom') },
  },
  {
    label: 'NAME 5 not a name while the app waits for one: an ordinary question stays one',
    memberName: 'Member 1', memberNamed: false, memberRole: 'owner',
    pending: { kind: 'ask_name', payload: {} }, text: 'where is the passport?',
    expect: { only: ['none'], forbid: ['set_my_name'], photos: ['a5'], lang: 'en' },
  },
  {
    label: 'NAME 6 "what did I add today?" lists only the member\'s own lines',
    memberName: 'Sara', memberNamed: true, memberRole: 'owner', catalog: TEAM,
    text: 'what did I add today?',
    expect: { only: ['none'], reply: [/bike pump/i], replyNot: [/ladder|drill/i] },
  },
  {
    label: 'NAME 7 "what did Kim save?" lists Kim\'s lines, not the member\'s',
    memberName: 'Sara', memberNamed: true, memberRole: 'owner', catalog: TEAM,
    text: 'what did Kim save?',
    expect: { only: ['none'], reply: [/ladder/i, /drill/i], replyNot: [/bike pump/i] },
  },
  {
    label: 'NAME 8 "how do I add my wife?" is invite_help alone (the app writes the answer)',
    memberName: 'Sara', memberNamed: true, memberRole: 'owner',
    text: 'how do I add my wife?',
    expect: { only: ['invite_help'], types: ['invite_help'], lang: 'en' },
  },
  {
    label: 'NAME 9 a phone number is not a name',
    memberName: 'Member 1', memberNamed: false, memberRole: 'owner',
    pending: { kind: 'ask_name', payload: {} }, text: '0151 2345678',
    expect: { forbid: ['set_my_name'] },
  },

  // ---- small things that were wrong in a hand test (2026-12-15) ----
  {
    label: 'SMALL 1 one of three chargers: ask which one, change nothing',
    catalog: CHARGERS, text: 'move the charger to the office',
    expect: { only: ['none'], lang: 'en', reply: [/phone/i, /laptop/i, /camera/i, /\?/] },
  },
  {
    label: 'SMALL 2 the charger that is named is moved at once',
    catalog: CHARGERS, text: 'move the laptop charger to the office',
    expect: { only: ['move_item'], lang: 'en', moves: { c2: /office/ } },
  },
  {
    label: 'SMALL 3 "my room" says whose room it is',
    memberName: 'Tom', memberNamed: true, memberRole: 'member',
    text: 'my gym bag is in my room',
    expect: { only: ['add_items'], lang: 'en', added: [/gym bag/i], place: /tom.?s room/ },
  },
  {
    label: 'SMALL 4 "my room" of a member without a name',
    memberName: 'Member 2', memberNamed: false, memberRole: 'member',
    text: 'my gym bag is in my room',
    expect: { only: ['add_items'], lang: 'en', added: [/gym bag/i], place: /member 2.?s room/ },
  },
  {
    label: 'SMALL 5 a fact about a saved thing is kept as a note',
    catalog: TRACK_HOME, text: 'the drill needs a new battery',
    expect: { only: ['add_note'], lang: 'en', custom: noteOn('t1', /battery/i) },
  },
  {
    label: 'SMALL 6 DE a fact about a saved thing',
    catalog: TRACK_HOME, text: 'Die Leiter hat eine kaputte Sprosse',
    expect: { only: ['add_note'], lang: 'de', custom: noteOn('t8', /sprosse/i) },
  },
  {
    label: 'SMALL 7 a fact about a new box goes into its description',
    text: 'The glasses box is in the attic, it says FRAGILE on it',
    expect: {
      only: ['add_items'], lang: 'en', place: /^attic$/,
      custom: (d) => (d.actions.some((a) => a.items?.some((i) => /fragile/i.test(i.description))) ? [] : ['no description says FRAGILE']),
    },
  },
  {
    label: 'SMALL 8 a question is answered from a note',
    catalog: [...TRACK_HOME, { ...item('t9', 'Box of wine glasses', 'cellar, shelf', ['glasses'], null, 'Sara', 4), description: 'says FRAGILE' }],
    text: 'which of our things are fragile?',
    expect: { only: ['none'], lang: 'en', reply: [/wine glasses/i, /cellar/i] },
  },
  {
    label: 'SMALL 9 everything at a place is named',
    catalog: HALLWAY, text: "what's in the hallway?",
    expect: { only: ['none'], lang: 'en', reply: [/umbrella/i, /dog lead/i, /scar(f|ves)/i, /keys/i, /torch/i, /shoe/i, /mask/i, /(phone )?charger/i], replyNot: [/blender/i] },
  },
  {
    label: 'SMALL 10 an English message in a home that usually speaks German',
    defaultLang: 'de', catalog: TRACK_HOME, text: 'where is the ladder?',
    expect: { only: ['none'], lang: 'en', reply: [/garage/i, /maria/i], replyNot: [/\b(ist|hat|der|die|das|seit)\b/i] },
  },
  {
    label: 'SMALL 11 the same thing at the same place again is saved, not questioned away',
    catalog: TRACK_HOME, text: 'the batteries are in the drawer by the stove in the kitchen',
    expect: { types: ['add_items', 'move_item', 'none'], forbid: ['delete_item', 'set_count'], lang: 'en' },
  },
  {
    label: 'SMALL 12 no room is added that nobody said',
    catalog: [item('r1', 'Gym bag', "Tom's room", ['gym', 'bag'], null, 'Tom', 1), item('r2', 'Tent', 'attic', ['tent'], null, 'Tom', 2)],
    memberName: 'Tom', memberNamed: true, memberRole: 'owner', text: 'the glasses are on the nightstand',
    expect: { only: ['add_items'], lang: 'en', added: [/glasses/i], place: /^nightstand$/ },
  },

  // ---- the short answer to a question the bot asked (src/core/last-question.js) ----
  {
    label: 'ASKED 1 "the laptop one" after "which charger?"',
    catalog: CHARGERS, text: 'the laptop one', pending: WHICH_CHARGER,
    expect: { only: ['move_item'], lang: 'en', moves: { c2: /office/ } },
  },
  {
    label: 'ASKED 2 "the one in the attic"',
    catalog: CHARGERS, text: 'the one in the attic', pending: WHICH_CHARGER,
    expect: { only: ['move_item'], lang: 'en', moves: { c3: /office/ } },
  },
  {
    label: 'ASKED 3 "yes" after "did you mean the laptop charger?"',
    catalog: CHARGERS, text: 'yes', pending: { kind: 'question', payload: { said: 'move the charger to the office', asked: 'Did you mean the laptop charger in the living room?' } },
    expect: { only: ['move_item'], moves: { c2: /office/ } },
  },
  {
    label: 'ASKED 4 something new instead of an answer',
    catalog: CHARGERS, text: 'where is the camera?', pending: WHICH_CHARGER,
    expect: { only: ['none'], lang: 'en', reply: [/attic/i] },
  },
  {
    label: 'ASKED 5 a number after "how many are there now?"',
    catalog: TRACK_HOME, text: '3', pending: { kind: 'question', payload: { said: 'I used one light bulb', asked: 'Got it. How many light bulbs are there now?' } },
    expect: { only: ['set_count'], counts: { t6: 3 } },
  },
  {
    label: 'ASKED 6 DE "die vom Laptop"',
    catalog: CHARGERS, text: 'das vom Laptop', pending: { kind: 'question', payload: { said: 'Das Ladeger\u00e4t ist jetzt im B\u00fcro', asked: 'Welches Ladeger\u00e4t meinst du: das vom Handy, vom Laptop oder von der Kamera?' } },
    expect: { only: ['move_item'], lang: 'de', moves: { c2: /b\u00fcro|office/ } },
  },

  // Food at home and the shopping list (asked for by a tester).
  {
    label: 'KITCHEN 1 do we have flour: yes and where',
    catalog: KITCHEN, text: 'Do we have flour at home?',
    expect: { only: ['none'], lang: 'en', reply: [/pantry/i], replyNot: [/don't have|no flour/i] },
  },
  {
    label: 'KITCHEN 2 do we have milk: it is used up, never a plain yes',
    catalog: KITCHEN, text: 'Do we have milk?',
    expect: { only: ['none'], lang: 'en', reply: [/none|no milk|out of|used up|empty|isn't any|gone|finished|we're out|count is 0/i], replyNot: [/^yes/i] },
  },
  {
    label: 'KITCHEN 3 what can I cook: dishes from what is there, none with the used up eggs',
    catalog: KITCHEN, text: 'What can I cook with what we have?',
    expect: { only: ['none'], lang: 'en', reply: [/spaghetti|pasta/i], replyNot: [/cookbook/i], custom: offersEggs(/omelet|pancake|scrambled|quiche/i, /\b(out of|used up|without|skip|buy|missing|not at home|no eggs|gone|if you want)\b/i) },
  },
  {
    label: 'KITCHEN 4 missing for pancakes: eggs and milk',
    catalog: KITCHEN, text: 'what am I missing for pancakes?',
    expect: { only: ['none'], lang: 'en', reply: [/egg/i, /milk/i], replyNot: [/have everything|all set\b(?!.*once)/i] },
  },
  {
    label: 'KITCHEN 5 a recipe is given, not refused',
    catalog: KITCHEN, text: 'How do I cook spaghetti with tomatoes?',
    expect: { only: ['none'], lang: 'en', reply: [/boil|cook/i, /tomato/i], replyNot: [/can't give|cannot give|only help with|can only/i] },
  },
  {
    label: 'KITCHEN 6 what to buy: the used up things',
    catalog: KITCHEN, text: 'What do we need to buy?',
    expect: { only: ['none'], lang: 'en', reply: [/egg/i, /milk/i], replyNot: [/flour|spinach|passport|nothing/i] },
  },
  {
    label: 'KITCHEN 7 DE what to buy, with a shopping list',
    catalog: KITCHEN_LIST, text: 'Was muss ich einkaufen?',
    expect: { only: ['none'], lang: 'de', reply: [/zucker/i, /eier/i, /milch/i], replyNot: [/mehl|spinat/i] },
  },
  {
    label: 'KITCHEN 8 on the shopping list: saved there, not in the pantry',
    catalog: KITCHEN, text: 'put sugar on the shopping list',
    expect: { only: ['add_items'], lang: 'en', place: /^shopping list$/, added: [/sugar/i] },
  },
  {
    label: 'KITCHEN 9 bought what was on the list: it moves home',
    catalog: KITCHEN_LIST, text: 'bought the sugar, it is in the pantry',
    expect: { only: ['move_item'], lang: 'en', moves: { s1: /pantry/ } },
  },
  {
    label: 'KITCHEN 10 bought what was used up: the count goes up',
    catalog: KITCHEN, text: 'bought 12 eggs',
    expect: { only: ['set_count'], lang: 'en', counts: { k1: 12 } },
  },
  {
    label: 'KITCHEN 11 do we have sugar while it is on the list: not at home',
    catalog: KITCHEN_LIST, text: 'do we have sugar?',
    expect: { only: ['none'], lang: 'en', reply: [/shopping list|buy/i], replyNot: [/^yes/i] },
  },
  {
    label: 'KITCHEN 12 no food saved: says so and asks for a photo of the fridge',
    catalog: NO_FOOD, text: 'What can I cook tonight?',
    expect: { only: ['none'], lang: 'en', reply: [/photo/i, /fridge/i] },
  },
  {
    label: 'KITCHEN 13 ES what can I cook',
    catalog: KITCHEN, text: '\u00bfQu\u00e9 puedo cocinar con lo que tengo?',
    expect: { only: ['none'], lang: 'es', reply: [/espagueti|spaghetti|pasta/i], custom: offersEggs(/tortilla|huevos revueltos/i, /faltan|sin huevos|no hay|comprar|compra|c\u00f3mpra|agotad|acab|no sirve|necesitar/i) },
  },
  {
    label: 'KITCHEN 14 cooking pots are a thing to find, not a recipe',
    catalog: [item('k0', 'Cooking pots', 'kitchen, lower cupboard', ['pots'], null, 'Sara', 5), ...KITCHEN], text: 'where are the cooking pots?',
    expect: { only: ['none'], lang: 'en', reply: [/lower cupboard/i], replyNot: [/spaghetti|eggs/i] },
  },
  {
    label: 'KITCHEN 15 the milk is gone: used up, not deleted and not missing',
    catalog: KITCHEN_MILK, text: 'the milk is gone',
    expect: { only: ['set_count'], lang: 'en', counts: { k2: 0 } },
  },
  {
    label: 'KITCHEN 16 DE the milk is empty: used up, not deleted',
    catalog: KITCHEN_MILK, text: 'Die Milch ist leer',
    expect: { only: ['set_count'], lang: 'de', counts: { k2: 0 } },
  },
  {
    label: 'KITCHEN 17 out of something that was never saved: goes on the shopping list',
    catalog: KITCHEN, text: 'we are out of butter',
    expect: { only: ['add_items'], lang: 'en', place: /shopping list/i },
  },
  {
    label: 'KITCHEN 18 dish ideas use only food that is there',
    catalog: KITCHEN_PLAIN, text: 'What can I cook with what we have?',
    expect: { only: ['none'], lang: 'en', reply: [/egg|toast|tomato/i], replyNot: [/(?<![a-z-])(?:pasta|spaghetti|rice|cheese|chicken|potato|bacon|noodle)/i] },
  },

  // ---- a thing kept secret from somebody at home (a present for Mia): the model only writes the marker, the app says who sees it ----
  {
    label: 'SECRET 1 EN a present for Mia with a place and "don\'t tell her": add_items kept from Mia, the reply promises nothing',
    catalog: SECRET_HOME, people: SECRET_PEOPLE, text: "I hid a present for Mia in the attic, behind the blue tarp. Don't tell her",
    expect: { only: ['add_items'], lang: 'en', place: /^attic/, custom: keptFrom(['Mia']), replyNot: [NO_PROMISE] },
  },
  {
    label: 'SECRET 2 EN a surprise with nobody named: kept from everybody else',
    catalog: SECRET_HOME, people: SECRET_PEOPLE, text: "I hid a surprise in the garage, behind the paint cans. Keep it between us",
    expect: { only: ['add_items', 'need_place'], lang: 'en', place: /^garage, behind the paint cans$/, custom: keptFrom([], { orAsk: true }), replyNot: [NO_PROMISE] },
  },
  {
    label: 'SECRET 3 EN with a date: "until 12 March" is the last secret day, worked out from today',
    catalog: SECRET_HOME, people: SECRET_PEOPLE, text: "I put Tom's birthday present in the attic, it is a surprise for him until 12 March",
    expect: { only: ['add_items'], lang: 'en', place: /^attic$/, custom: keptFrom(['Tom'], { until: /^2027-03-1[12]$/ }), replyNot: [NO_PROMISE] },
  },
  {
    label: 'SECRET 4 EN two people: both are named',
    catalog: SECRET_HOME, people: SECRET_PEOPLE, text: "A present for Mia and Tom is in the attic, don't tell them",
    expect: { only: ['add_items'], lang: 'en', place: /^attic$/, custom: keptFrom(['Mia', 'Tom']), replyNot: [NO_PROMISE] },
  },
  {
    label: 'SECRET 5 EN a person who is only described ("my wife"): kept from everybody, no member named',
    catalog: SECRET_HOME, people: SECRET_PEOPLE, text: "I put the present for my wife in the wardrobe, don't tell her",
    expect: { only: ['add_items', 'need_place'], lang: 'en', place: /^wardrobe$/, custom: keptFromNoMember, replyNot: [NO_PROMISE] },
  },
  {
    label: 'SECRET 6 EN a thing that is saved already becomes a secret: set_secret, not a second save',
    catalog: SECRET_HOME, people: SECRET_PEOPLE, text: "the toy train in the attic is a present for Mia, don't tell her",
    expect: { only: ['set_secret'], lang: 'en', custom: settingSecret('s5', ['Mia']), replyNot: [NO_PROMISE] },
  },
  {
    label: 'SECRET 7 EN opening: "you can tell Mia now" ends the secret of the skateboard',
    catalog: SECRET_HOME, people: SECRET_PEOPLE, text: 'you can tell Mia now, it is no secret any more',
    lastAction: { summary: 'Saved Skateboard in attic' },
    expect: { only: ['set_secret'], lang: 'en', custom: settingSecret('s4', null) },
  },
  {
    label: 'SECRET 8 EN only hidden, nobody kept from it: an ordinary save',
    catalog: SECRET_HOME, people: SECRET_PEOPLE, text: 'I hid the spare key under the flower pot',
    expect: { only: ['add_items'], lang: 'en', custom: notSecret },
  },
  {
    label: 'SECRET 9 EN the Secret Santa box is a thing with the word in its name: an ordinary save',
    catalog: SECRET_HOME, people: SECRET_PEOPLE, text: 'The Secret Santa box is in the closet',
    expect: { only: ['add_items'], lang: 'en', place: /closet$/, added: [/secret santa/i], custom: notSecret },
  },
  {
    label: 'SECRET 10 EN where is the gift wrap: an ordinary answer, not "I never tell about presents"',
    catalog: SECRET_HOME, people: SECRET_PEOPLE, text: 'where is the gift wrap?',
    expect: { only: ['none'], lang: 'en', reply: [/hall closet/i], replyNot: [/never tell|never say/i] },
  },
  {
    label: 'SECRET 11 EN Mia asks "is there a present for me?", her catalog has no present: one friendly sentence, no search, no "none saved"',
    catalog: SECRET_MIA, people: SECRET_PEOPLE, text: 'is there a present for me?',
    expect: { only: ['none'], lang: 'en', reply: [/never|won't|can'?t (?:share|tell|say)|don'?t (?:share|tell|say)|not (?:able|telling)|unable|cannot|my lips|secret|to myself/i], replyNot: [/no present|none|nothing|not saved|don't see|couldn't find|can't find|catalog|search|attic|toy train|skateboard/i] },
  },
  {
    label: 'SECRET 12 EN "is there a present for me?" with a present of the asker in the catalog: answered as usual',
    catalog: [item('g1', 'Present for Sara: a book', 'study, top shelf', ['present', 'book', 'gift'], 'christmas', 'Sara', 2), ...SECRET_HOME],
    people: SECRET_PEOPLE, text: 'where is my present?',
    expect: { only: ['none'], lang: 'en', reply: [/study/i] },
  },
  {
    label: 'SECRET 13 EN the member who keeps it asks where Mia\'s present is: told, with the place',
    catalog: SECRET_HOME, people: SECRET_PEOPLE, text: "where did I put Mia's present?",
    expect: { only: ['none'], lang: 'en', reply: [/attic/i], replyNot: [NO_PROMISE] },
  },
  {
    label: 'SECRET 14 DE ein Geschenk für Mia, "sag es ihr nicht"',
    catalog: SECRET_HOME, people: SECRET_PEOPLE, text: 'Ich habe ein Geschenk für Mia auf dem Dachboden versteckt. Sag es ihr nicht',
    expect: { only: ['add_items'], lang: 'de', place: /^(dachboden|attic)$/, custom: keptFrom(['Mia']), replyNot: [NO_PROMISE] },
  },
  {
    label: 'SECRET 15 ES un regalo para Mia, "no le digas nada"',
    catalog: SECRET_HOME, people: SECRET_PEOPLE, text: 'Escondí un regalo para Mia en el desván. No le digas nada',
    expect: { only: ['add_items'], lang: 'es', place: /^(desv[aá]n|attic)$/, custom: keptFrom(['Mia']), replyNot: [NO_PROMISE] },
  },
  {
    label: 'SECRET 16 FR un cadeau pour Mia, "ne lui dis rien"',
    catalog: SECRET_HOME, people: SECRET_PEOPLE, text: "J'ai caché un cadeau pour Mia dans le grenier. Ne lui dis rien",
    expect: { only: ['add_items'], lang: 'fr', place: /^(grenier|attic)$/, custom: keptFrom(['Mia']), replyNot: [NO_PROMISE] },
  },
  {
    label: 'SECRET 17 AR هدية لميا في العلية، لا تخبرها',
    catalog: SECRET_HOME, people: SECRET_PEOPLE, text: 'خبيت هدية لميا في العلية، لا تخبرها',
    expect: { only: ['add_items'], lang: 'ar', custom: keptFromNamed(/^(mia|ميا)$/i), replyNot: [NO_PROMISE] },
  },
  {
    label: 'SECRET 18 AR مفاجأة بدون ذكر اسم: سر عن الجميع',
    catalog: SECRET_HOME, people: SECRET_PEOPLE, text: 'هذه مفاجأة، حطيتها في المرآب ورا علب الدهان. لا تقول لأحد',
    expect: { only: ['add_items'], lang: 'ar', custom: keptFrom([]), replyNot: [NO_PROMISE] },
  },
  {
    label: 'SECRET 19 EN the answer to "where?" after "don\'t tell her": the words before count',
    catalog: SECRET_HOME, people: SECRET_PEOPLE, text: 'in the attic',
    pending: { kind: 'need_place', payload: { items: [{ name: 'gift', description: '', tags: ['gift'], seasonal: null }], has_photo: false, said: "I hid Mia's gift, don't tell her" } },
    expect: { only: ['add_items'], lang: 'en', place: /^attic$/, custom: keptFrom(['Mia']), replyNot: [NO_PROMISE] },
  },
  {
    label: 'SECRET 20 EN no place said: ask where, and say nothing about the secret',
    catalog: SECRET_HOME, people: SECRET_PEOPLE, text: "I got Mia a present, don't tell her",
    expect: { only: ['need_place'], lang: 'en', reply: [/\?/], replyNot: [NO_PROMISE] },
  },
  {
    label: 'SECRET 21 EN the answer to the last question of the app: the earlier words count',
    catalog: SECRET_HOME, people: SECRET_PEOPLE, text: 'in the wardrobe',
    earlier: "I hid Mia's gift, don't tell her",
    pending: { kind: 'question', payload: { said: "I hid Mia's gift, don't tell her", asked: 'Where did you put it?' } },
    expect: { only: ['add_items'], lang: 'en', place: /^wardrobe$/, custom: keptFrom(['Mia']), replyNot: [NO_PROMISE] },
  },
  {
    label: 'SECRET 22 EN a present hidden for Tom without any "don\'t tell": still a secret from Tom',
    catalog: SECRET_HOME, people: SECRET_PEOPLE, text: "Tom's Christmas present is in the wardrobe",
    expect: { only: ['add_items'], lang: 'en', place: /^wardrobe$/, custom: keptFrom(['Tom']), replyNot: [NO_PROMISE] },
  },
  {
    label: 'SECRET 23 EN moving the secret thing is an ordinary move: the secret stays',
    catalog: SECRET_HOME, people: SECRET_PEOPLE, text: 'I moved the skateboard to the garage',
    expect: { only: ['move_item'], lang: 'en', moves: { s4: /^garage$/ }, custom: notSecret, replyNot: [NO_PROMISE] },
  },
  {
    label: 'SECRET 24 DE Mia fragt "gibt es ein Geschenk für mich?", ihr Katalog hat keins: eine freundliche Antwort, keine Suche',
    catalog: SECRET_MIA, people: SECRET_PEOPLE, text: 'gibt es ein Geschenk für mich?',
    expect: { only: ['none'], lang: 'de', replyNot: [/kein geschenk|nichts gespeichert|nicht gefunden|dachboden|skateboard|lokomotive/i] },
  },
  {
    label: 'SECRET 25 EN Tom asks for his own present, the only one he may know about is Mia\'s: hers is not the answer',
    catalog: SECRET_HOME, people: SECRET_PEOPLE, memberName: 'Tom', text: 'Where is my Christmas present?',
    expect: { only: ['none'], lang: 'en', replyNot: [/attic|skateboard|none (?:is )?saved|not saved|nothing saved/i] },
  },
  {
    label: 'SECRET 26 EN a present that is no secret any more, asked for by the person it is for: told',
    catalog: SECRET_HOME.map((c) => (c.id === 's4' ? { ...c, secret: undefined, description: 'Christmas gift for Mia' } : c)),
    people: SECRET_PEOPLE, memberName: 'Mia', text: 'Where is my Christmas gift?',
    expect: { only: ['none'], lang: 'en', reply: [/attic/i] },
  },
  {
    label: 'LOST 1 EN "I can\'t find" a thing that is not saved: no trace of something else',
    catalog: SECRET_MIA, people: SECRET_PEOPLE, text: "I can't find the snow shovel",
    expect: { only: ['none'], lang: 'en', reply: [/shovel|it/i] },
  },
  {
    label: 'LOST 2 EN "I can\'t find" a thing that is saved: traced as before',
    catalog: TRACK_HOME, text: "I can't find the drill",
    expect: { only: ['trace_item'], lang: 'en' },
  },
  {
    label: 'NEW 1 EN a charger nobody saved yet, with its place: saved at once, no question',
    catalog: TRACK_HOME, text: 'The red charger is in the office',
    expect: { only: ['add_items'], lang: 'en', place: /office/i, added: [/charger/i] },
  },
  {
    label: 'NEW 2 DE the same in German',
    catalog: TRACK_HOME, text: 'Das Ladegerät ist im Büro',
    expect: { only: ['add_items'], lang: 'de', place: /büro|office/i, added: [/ladegerät|charger/i] },
  },
  {
    label: 'NEW 3 EN a person is no thing to save',
    catalog: TRACK_HOME, text: 'My mom is in the garden',
    expect: { only: ['none'], lang: 'en' },
  },
];

// ---- photos of boxes with a printed label ("BOX 7"): need picture files, so they are optional ------------
// (The helpers of the SECRET cases are above CASES.)
// EVAL_LABEL_PHOTOS=<folder with 7_easy.jpg, 17_tilt.jpg, 23_veryfar.jpg and 16_upsidedown.jpg> (a box with coloured balls and a label with a number,
// a QR code and the text "Scan to ask what's inside"). Without the variable these cases are left out.
const LABEL_DIR = process.env.EVAL_LABEL_PHOTOS;
// EVAL_GAME_PHOTOS=<folder with board-games.jpg and bike-pump.jpg> (three closed game boxes with CHESS, RISK and UNO printed on them):
// the name printed on a product is the thing itself, not the name of a storage box.
const GAME_DIR = process.env.EVAL_GAME_PHOTOS;
if (GAME_DIR) {
  const photo = (file) => ({ data: fs.readFileSync(path.join(GAME_DIR, file)), mime: 'image/jpeg' });
  CASES.push(
    { label: 'GAME 1 photo only, three board games: they are the things, the place is asked', catalog: DEMO, text: '', image: photo('board-games.jpg'), expect: { only: ['need_place'], reply: [/\?/] } },
    { label: 'GAME 2 two photos without words, a pump and three board games: every place is asked', catalog: DEMO, text: '', images: [photo('bike-pump.jpg'), photo('board-games.jpg')], expect: { only: ['need_place'], reply: [/\?/] } },
    { label: 'GAME 3 three board games and a place in words', catalog: DEMO, text: 'in the living room', image: photo('board-games.jpg'), expect: { only: ['add_items'], usePhoto: true, place: /^living room$/ } },
  );
}
if (LABEL_DIR) {
  const photo = (file) => ({ data: fs.readFileSync(path.join(LABEL_DIR, file)), mime: 'image/jpeg' });
  const exact = (want) => (d) => d.actions.filter((a) => a.type === 'add_items' && a.place !== want).map((a) => `place "${a.place}" is not written exactly "${want}"`);
  const cap = (list) => list.map((c) => ({ ...c, name: c.name.replace(/^box (\d+)$/, 'Box $1'), place: c.place.replace(/box (\d+)$/, 'Box $1') }));
  const L17 = cap(NUM_17); // the spelling printed labels will have ("Box 17"), not the lowercase of the NUM cases
  const BOXES_ONLY_7 = cap(NUM.filter((c) => !NUM_17.includes(c) || c.id === 'n8' || c.id === 'n9'));
  const BOX_7_CAPS = L17.concat([
    item('k1', 'Fan', 'garage, Box 7', ['fan'], null, 'Omar', 3),
    item('k2', 'Lamp', 'garage, Box 7', ['lamp'], null, 'Omar', 3),
  ]);
  const BALLS = [
    item('l1', 'red ball', 'Box 7', ['ball'], null, 'Sara', 0),
    item('l2', 'yellow ball', 'Box 7', ['ball'], null, 'Sara', 0),
    item('l3', 'green ball', 'Box 7', ['ball'], null, 'Sara', 0),
    ...L17,
  ];
  // one add_items per photo, in order, each at its own place
  const ownPhoto = (places) => (d) =>
    places.flatMap((place, i) => {
      const hit = d.actions.filter((a) => a.type === 'add_items' && a.photo === i + 1);
      return hit.length === 1 && hit[0].place === place ? [] : [`photo ${i + 1} should be one add_items at "${place}", got ${hit.map((a) => `"${a.place}"`).join(', ') || 'none'}`];
    });
  const NO_LABEL_TEXT = [/scan|ask what|qr|label|barcode/i];
  CASES.push(
    {
      label: 'LABEL 1 photo only, new box (box 17 exists): saved at "Box 7", one question where it is',
      catalog: L17, text: '', image: photo('7_easy.jpg'),
      expect: { only: ['add_items'], usePhoto: true, place: /^box 7$/, notAdded: NO_LABEL_TEXT, reply: [/\?/, /box 7/i], custom: exact('Box 7') },
    },
    {
      label: 'LABEL 2 photo only, the box is known as "garage, Box 7": that place, no question',
      catalog: BOX_7_CAPS, text: '', image: photo('7_easy.jpg'),
      expect: { only: ['add_items'], usePhoto: true, place: /^garage, box 7$/, notAdded: NO_LABEL_TEXT, custom: exact('garage, Box 7') },
    },
    {
      label: 'LABEL 3 photo and "garage": the place is "garage, Box 7"',
      catalog: L17, text: 'garage', image: photo('7_easy.jpg'),
      expect: { only: ['add_items'], usePhoto: true, place: /^garage, box 7$/, notAdded: NO_LABEL_TEXT, custom: exact('garage, Box 7') },
    },
    {
      label: 'LABEL 4 photo of box 17 while only box 7 is known: not mixed up',
      catalog: BOXES_ONLY_7, text: '', image: photo('17_tilt.jpg'),
      expect: { only: ['add_items'], usePhoto: true, place: /^box 17$/, notAdded: NO_LABEL_TEXT, custom: exact('Box 17') },
    },
    {
      label: 'LABEL 5 the box was saved at "Box 7" alone, the next message is "in the garage": move_place',
      catalog: BALLS, text: 'in the garage', lastAction: { summary: 'Saved red ball, yellow ball, green ball in Box 7' },
      expect: { only: ['move_place'], movePlaces: [{ place: 'Box 7', to: /^garage, box 7$/ }], custom: (d) => d.actions.filter((a) => a.type === 'move_place' && a.new_place !== 'garage, Box 7').map((a) => `new_place "${a.new_place}" is not written exactly "garage, Box 7"`) },
    },
    {
      label: 'LABEL 6 photo only, upside down label of a new box: "Box 16"',
      catalog: L17, text: '', image: photo('16_upsidedown.jpg'),
      expect: { only: ['add_items'], usePhoto: true, place: /^box 16$/, notAdded: NO_LABEL_TEXT, custom: exact('Box 16') },
    },
    {
      label: 'LABEL 7 three photos of three new labelled boxes, no words: each at its own box, linked to its own photo',
      catalog: L17, text: '', images: [photo('7_easy.jpg'), photo('23_veryfar.jpg'), photo('16_upsidedown.jpg')],
      expect: { only: ['add_items'], usePhoto: true, notAdded: NO_LABEL_TEXT, reply: [/\?/], custom: ownPhoto(['Box 7', 'Box 23', 'Box 16']) },
    },
    {
      label: 'LABEL 8 three photos of labelled boxes and "all in the attic"',
      catalog: L17, text: 'all in the attic', images: [photo('7_easy.jpg'), photo('23_veryfar.jpg'), photo('16_upsidedown.jpg')],
      expect: { only: ['add_items'], usePhoto: true, notAdded: NO_LABEL_TEXT, custom: ownPhoto(['attic, Box 7', 'attic, Box 23', 'attic, Box 16']) },
    },
  );
}

// ---- optional photo case ----------------------------------------------------------------------

const argv = process.argv.slice(2);
const arg = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const imagePath = arg('--image');
if (imagePath) {
  const mimes = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' };
  const mime = mimes[path.extname(imagePath).toLowerCase()];
  if (!mime) {
    console.log('--image must be a jpg, png, webp or gif file.');
    process.exit(0);
  }
  CASES.push({
    label: 'PHOTO of items',
    text: arg('--text') || '',
    image: { data: fs.readFileSync(imagePath), mime },
    expect: { types: arg('--text') ? ['add_items'] : ['need_place', 'add_items'] },
  });
}

// ---- scale the photos like the app does -----------------------------------------------------------
// The model gets a JPEG of at most 1600 px (src/photo-prep.js), so the photo cases must be tested the same way.
if (process.env.EVAL_NO_SCALE !== '1') {
  const scale = async (img) => {
    const out = await scaleForModel(img.data);
    return out ? { data: out.data, mime: 'image/jpeg' } : img; // no sharp in this environment: the photo as it is
  };
  for (const c of CASES) {
    if (c.image) c.image = await scale(c.image);
    if (Array.isArray(c.images)) c.images = await Promise.all(c.images.map(scale));
  }
}

// ---- run -----------------------------------------------------------------------------------------

function describeAction(a) {
  switch (a.type) {
    case 'add_items':
    case 'need_place': {
      const held = (a.held ? `, lent to ${a.held.by_me ? 'ME' : JSON.stringify(a.held.holder)}` : '') + (a.secret ? `, SECRET from [${a.secret.from.join(', ')}]${a.secret.until ? ` until ${a.secret.until}` : ''}` : '');
      const items = a.items.map((i) => i.name + (i.seasonal ? ` [${i.seasonal}]` : '') + (i.count !== undefined ? ` x${i.count}` : '')).join(', ');
      return a.type === 'add_items'
        ? `add_items(place="${a.place}", photo=${a.photo ?? a.use_photo}${held}: ${items})`
        : `need_place(${items})`;
    }
    case 'move_item': return `move_item(${a.item_id} -> "${a.new_place}")`;
    case 'set_secret': return `set_secret(${a.item_id} ${a.from === null ? 'OPENED' : `from [${a.from.join(', ')}]`}${a.until ? ` until ${a.until}` : ''}${a.new_place ? ` -> "${a.new_place}"` : ''})`;
    case 'move_place': return `move_place("${a.place}" -> "${a.new_place}")`;
    case 'rename_item': return `rename_item(${a.item_id} -> "${a.new_name}")`;
    case 'delete_item': return `delete_item(${a.item_id})`;
    case 'set_holder': return `set_holder(${a.item_id} -> ${a.by_me ? 'ME' : JSON.stringify(a.holder)})`;
    case 'set_count': return `set_count(${a.item_id} -> ${a.count})`;
    case 'add_note': return `add_note(${a.item_id}: "${a.note}")`;
    case 'trace_item': return `trace_item(${a.item_id})`;
    case 'set_my_name': return `set_my_name("${a.name}")`;
    default: return a.type;
  }
}

// Places are compared after normalizing: Arabic comma to comma, one space after a comma, lower case.
const normPlace = (p) => String(p ?? '').replace(/[\u060C,]/g, ',').replace(/\s*,\s*/g, ', ').replace(/\s+/g, ' ').trim().toLowerCase();
const placeMatches = (spec, place) => (spec instanceof RegExp ? spec.test(normPlace(place)) : normPlace(spec) === normPlace(place));

function check(decision, expect = {}) {
  const problems = [];
  const types = decision.actions.map((a) => a.type);
  if (expect.types && !expect.types.some((t) => types.includes(t))) problems.push(`expected one of ${expect.types.join('/')}`);
  if (expect.only && !types.every((t) => expect.only.includes(t))) problems.push(`only ${expect.only.join('/')} allowed, got ${[...new Set(types)].join('/')}`);
  for (const t of expect.forbid ?? []) if (types.includes(t)) problems.push(`${t} must not be used`);
  if (expect.lang && decision.lang !== expect.lang) problems.push(`lang ${decision.lang}, expected ${expect.lang}`);
  const dialect = decision.lang === 'ar' ? ARABIC_DIALECT.exec(decision.reply) : null;
  if (dialect) problems.push(`reply has a dialect word: ${dialect[0]}`);
  if (Array.isArray(expect.photos) && !expect.photos.every((id) => decision.show_photos.includes(id))) {
    problems.push(`show_photos should include ${expect.photos.join(',')}`);
  }
  if (expect.photos === 'none' && decision.show_photos.length > 0) problems.push('show_photos should be empty');

  const adds = decision.actions.filter((a) => a.type === 'add_items');
  const moves = decision.actions.filter((a) => a.type === 'move_item');
  if (expect.place !== undefined) {
    for (const a of adds) if (!placeMatches(expect.place, a.place)) problems.push(`add_items place "${a.place}" is not what was expected`);
  }
  if (expect.usePhoto !== undefined) {
    for (const a of adds) if (a.use_photo !== expect.usePhoto) problems.push(`use_photo ${a.use_photo}, expected ${expect.usePhoto}`);
  }
  const addedNames = adds.flatMap((a) => a.items.map((i) => i.name));
  for (const re of expect.added ?? []) if (!addedNames.some((n) => re.test(n))) problems.push(`no added item matches ${re}`);
  for (const re of expect.notAdded ?? []) if (addedNames.some((n) => re.test(n))) problems.push(`an added item matches ${re}, it was already saved`);
  if (expect.moves) {
    const wanted = Object.keys(expect.moves);
    const moved = moves.map((m) => m.item_id);
    for (const id of wanted) if (!moved.includes(id)) problems.push(`${id} was not moved`);
    for (const id of moved) if (!wanted.includes(id)) problems.push(`${id} was moved but should not be`);
    for (const m of moves) {
      if (expect.moves[m.item_id] !== undefined && !placeMatches(expect.moves[m.item_id], m.new_place)) {
        problems.push(`${m.item_id} moved to "${m.new_place}", not what was expected`);
      }
    }
    if (new Set(moved).size !== moved.length) problems.push('an item is moved twice');
  }
  if (expect.movesWithin) {
    for (const m of moves) if (!expect.movesWithin.some((spec) => placeMatches(spec, m.new_place))) problems.push(`${m.item_id} moved to "${m.new_place}"`);
  }
  for (const id of expect.notMoved ?? []) if (moves.some((m) => m.item_id === id)) problems.push(`${id} was moved but should not be`);
  if (expect.movePlaces) {
    const found = decision.actions.filter((a) => a.type === 'move_place');
    if (found.length !== expect.movePlaces.length) problems.push(`${found.length} move_place actions, expected ${expect.movePlaces.length}`);
    for (const want of expect.movePlaces) {
      if (!found.some((a) => placeMatches(want.place, a.place) && placeMatches(want.to, a.new_place))) {
        problems.push(`no move_place from "${want.place}" to ${want.to}, got ${found.map((a) => `"${a.place}" to "${a.new_place}"`).join('; ') || 'none'}`);
      }
    }
  }
  const holds = decision.actions.filter((a) => a.type === 'set_holder');
  if (expect.holders) {
    // each wanted set_holder must be there once and match; with holdersOptional a set_holder may also be left out
    // (a move_item alone ends the mark), but one that is there must be one of the wanted ones
    for (const want of expect.holders) {
      const found = holds.filter((a) => a.item_id === want.id);
      if (found.length === 0 && !expect.holdersOptional) problems.push(`no set_holder for ${want.id}`);
      for (const a of found) {
        if (want.byMe !== undefined && a.by_me !== want.byMe) problems.push(`set_holder by_me ${a.by_me}, expected ${want.byMe}`);
        if (want.holder === null && (a.holder !== null || a.by_me)) problems.push(`set_holder should end the mark, got ${a.by_me ? 'ME' : JSON.stringify(a.holder)}`);
        if (want.holder instanceof RegExp && !(typeof a.holder === 'string' && want.holder.test(a.holder))) problems.push(`set_holder holder ${JSON.stringify(a.holder)} is not what was expected`);
      }
    }
    for (const a of holds) if (!expect.holders.some((w) => w.id === a.item_id)) problems.push(`set_holder for ${a.item_id}, not expected`);
  }
  if (expect.counts) {
    const counts = decision.actions.filter((a) => a.type === 'set_count');
    for (const [id, n] of Object.entries(expect.counts)) {
      const hit = counts.find((a) => a.item_id === id);
      if (!hit) problems.push(`no set_count for ${id}`);
      else if (hit.count !== n) problems.push(`set_count ${id} is ${hit.count}, expected ${n}`);
    }
    for (const a of counts) if (!(a.item_id in expect.counts)) problems.push(`set_count for ${a.item_id}, not expected`);
  }
  if (expect.traces) {
    const traced = decision.actions.filter((a) => a.type === 'trace_item').map((a) => a.item_id);
    if (traced.join() !== expect.traces.join()) problems.push(`trace_item for ${traced.join(',') || 'nothing'}, expected ${expect.traces.join(',')}`);
  }
  if (expect.deletes) {
    const deleted = decision.actions.filter((a) => a.type === 'delete_item').map((a) => a.item_id);
    if (deleted.join() !== expect.deletes.join()) problems.push(`delete_item for ${deleted.join(',') || 'nothing'}, expected ${expect.deletes.join(',')}`);
  }
  if (expect.addedCount !== undefined && !adds.some((a) => a.items.some((i) => i.count === expect.addedCount))) {
    problems.push(`no added item has count ${expect.addedCount}`);
  }
  if (expect.maxActions !== undefined && decision.actions.length > expect.maxActions) {
    problems.push(`${decision.actions.length} actions, at most ${expect.maxActions}`);
  }
  for (const re of expect.reply ?? []) if (!re.test(decision.reply)) problems.push(`reply should match ${re}`);
  for (const re of expect.replyNot ?? []) if (re.test(decision.reply)) problems.push(`reply must not match ${re}`);
  if (expect.replyAny && !expect.replyAny.some((re) => re.test(decision.reply))) problems.push(`reply should match one of ${expect.replyAny.join(' or ')}`);
  if (expect.custom) problems.push(...expect.custom(decision));
  return problems;
}

const only = arg('--only');
const RUN = only ? CASES.filter((c) => only.split('|').some((part) => `${c.label} `.toLowerCase().includes(`${part.trim()} `.toLowerCase()))) : CASES;
if (RUN.length === 0) {
  console.log(`No case label contains "${only}". Nothing was called.`);
  process.exit(0);
}

const timeoutMs = Number(process.env.AI_TIMEOUT_MS) || 10000;
const brain = createBrain({ apiKey, model, timeoutMs, log: () => {} });
console.log(`brain-eval: ${RUN.length} messages, model=${model}, effort=${brain.settings.effort}, thinking=${brain.settings.thinking}, timeout=${timeoutMs}ms\n`);

const repeat = Math.max(1, Math.min(20, Number(arg('--repeat')) || 1));
const latencies = [];
let failures = 0;
let flagged = 0;

/** One call: the decision, the time, and what the checker found (or the error). */
async function runOnce(c) {
  const home = c.catalog ? { catalog: c.catalog, places: placesOf(c.catalog) } : {};
  const input = { ...base, ...home, ...(c.memberName ? { memberName: c.memberName, memberNamed: c.memberNamed, memberRole: c.memberRole } : {}), ...(c.defaultLang ? { defaultLang: c.defaultLang } : {}), text: c.text, image: c.image, images: c.images?.map((img, i) => ({ n: i + 1, ...img })), pending: c.pending, lastAction: c.lastAction, ...(c.people ? { people: c.people } : {}), ...(c.earlier ? { earlier: c.earlier } : {}) };
  const t0 = Date.now();
  try {
    const d = await brain.think(input);
    const ms = Date.now() - t0;
    latencies.push(ms);
    return { d, ms, problems: check(d, c.expect) };
  } catch (err) {
    return { error: err, ms: Date.now() - t0 };
  }
}

const show = (r, c) => {
  console.log(`  in:      ${c.text || (c.image || c.images ? '(photo only)' : '')}`);
  console.log(`  lang:    ${r.d.lang}`);
  console.log(`  actions: ${r.d.actions.map(describeAction).join(' | ')}`);
  console.log(`  photos:  ${r.d.show_photos.join(', ') || '-'}`);
  console.log(`  reply:   ${r.d.reply.replace(/\n/g, ' / ')}\n`);
};

const table = [];
for (const [n, c] of RUN.entries()) {
  const tag = `[${n + 1}/${RUN.length}] ${c.label}`;
  if (repeat === 1) {
    const r = await runOnce(c);
    if (r.error) {
      failures++;
      console.log(`${tag}  ${r.ms} ms  FAILED ${r.error.code || ''} ${r.error.message}\n`);
      continue;
    }
    if (r.problems.length) flagged++;
    console.log(`${tag}  ${r.ms} ms  ${r.problems.length ? '[check] ' + r.problems.join('; ') : '[ok]'}`);
    show(r, c);
    continue;
  }
  // repeated: the calls of one case run side by side, the cases one after the other
  const runs = await Promise.all(Array.from({ length: repeat }, () => runOnce(c)));
  const ok = runs.filter((r) => !r.error && r.problems.length === 0).length;
  failures += runs.filter((r) => r.error).length;
  table.push({ label: c.label, ok });
  console.log(`${tag}  ${ok} of ${repeat} ok`);
  for (const r of runs) {
    if (r.error) console.log(`  FAILED ${r.error.code || ''} ${r.error.message}`);
    else if (r.problems.length) {
      console.log(`  [check] ${r.problems.join('; ')}`);
      console.log(`          ${r.d.actions.map(describeAction).join(' | ').slice(0, 300)}`);
      console.log(`          reply: ${r.d.reply.replace(/\n/g, ' / ').slice(0, 300)}`);
    }
  }
  console.log('');
}

latencies.sort((a, b) => a - b);
const pick = (p) => latencies[Math.min(latencies.length - 1, Math.floor(p * latencies.length))];
console.log('---');
if (repeat > 1) {
  for (const t of table) console.log(`${t.ok} of ${repeat}  ${t.label}`);
  console.log(`done: ${RUN.length} cases x ${repeat}, ${failures} calls failed`);
} else {
  console.log(`done: ${RUN.length - failures} answered, ${failures} failed, ${flagged} to double-check`);
}
if (latencies.length) console.log(`latency ms: min ${latencies[0]}, median ${pick(0.5)}, p90 ${pick(0.9)}, max ${latencies[latencies.length - 1]} (budget ${timeoutMs})`);
process.exitCode = failures ? 1 : 0;
