// Manual check of the brain against the real model. NOT part of npm test (it calls the network and costs a little).
//
//   node --env-file=.env scripts/brain-eval.mjs
//   node --env-file=.env scripts/brain-eval.mjs --image ./box.jpg --text "garage, second shelf"
//
// Needs ANTHROPIC_API_KEY and AI_MODEL in the environment. Optional: AI_EFFORT (low, medium, high, xhigh, max),
// AI_THINKING (off, adaptive, default), AI_TIMEOUT_MS (default 10000). Compare settings by running it twice.
// Prints one block per sample message: the decision, the latency, and a quick [ok] / [check] against what we expect.
import fs from 'node:fs';
import path from 'node:path';
import { createBrain } from '../src/brain.js';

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
  --image <file> [--text "<caption>"]    add one photo case (jpg, png, webp or gif)

Nothing was called. Exiting.`);
  process.exit(0);
}

// ---- sample home ---------------------------------------------------------------------------

const DAY = 24 * 3600 * 1000;
const now = Date.now();
const item = (id, name, place, tags, seasonal, by, daysAgo) => ({
  id, name, description: '', place, tags, seasonal, added_by_name: by, updated_at: now - daysAgo * DAY,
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

// expect: action types that must appear, photos that must be in show_photos (subset), lang, photos: 'none'
const CASES = [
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
];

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

// ---- run -----------------------------------------------------------------------------------------

function describeAction(a) {
  switch (a.type) {
    case 'add_items':
    case 'need_place': {
      const items = a.items.map((i) => i.name + (i.seasonal ? ` [${i.seasonal}]` : '')).join(', ');
      return a.type === 'add_items'
        ? `add_items(place="${a.place}", photo=${a.use_photo}: ${items})`
        : `need_place(${items})`;
    }
    case 'move_item': return `move_item(${a.item_id} -> "${a.new_place}")`;
    case 'rename_item': return `rename_item(${a.item_id} -> "${a.new_name}")`;
    case 'delete_item': return `delete_item(${a.item_id})`;
    default: return a.type;
  }
}

function check(decision, expect = {}) {
  const problems = [];
  const types = decision.actions.map((a) => a.type);
  if (expect.types && !expect.types.some((t) => types.includes(t))) problems.push(`expected one of ${expect.types.join('/')}`);
  if (expect.lang && decision.lang !== expect.lang) problems.push(`lang ${decision.lang}, expected ${expect.lang}`);
  if (Array.isArray(expect.photos) && !expect.photos.every((id) => decision.show_photos.includes(id))) {
    problems.push(`show_photos should include ${expect.photos.join(',')}`);
  }
  if (expect.photos === 'none' && decision.show_photos.length > 0) problems.push('show_photos should be empty');
  return problems;
}

const timeoutMs = Number(process.env.AI_TIMEOUT_MS) || 10000;
const brain = createBrain({ apiKey, model, timeoutMs, log: () => {} });
console.log(`brain-eval: ${CASES.length} messages, model=${model}, effort=${brain.settings.effort}, thinking=${brain.settings.thinking}, timeout=${timeoutMs}ms\n`);

const latencies = [];
let failures = 0;
let flagged = 0;
for (const [n, c] of CASES.entries()) {
  const input = { ...base, text: c.text, image: c.image, pending: c.pending, lastAction: c.lastAction };
  const t0 = Date.now();
  try {
    const d = await brain.think(input);
    const ms = Date.now() - t0;
    latencies.push(ms);
    const problems = check(d, c.expect);
    if (problems.length) flagged++;
    console.log(`[${n + 1}/${CASES.length}] ${c.label}  ${ms} ms  ${problems.length ? '[check] ' + problems.join('; ') : '[ok]'}`);
    console.log(`  in:      ${c.text || (c.image ? '(photo only)' : '')}`);
    console.log(`  lang:    ${d.lang}`);
    console.log(`  actions: ${d.actions.map(describeAction).join(' | ')}`);
    console.log(`  photos:  ${d.show_photos.join(', ') || '-'}`);
    console.log(`  reply:   ${d.reply.replace(/\n/g, ' / ')}\n`);
  } catch (err) {
    failures++;
    console.log(`[${n + 1}/${CASES.length}] ${c.label}  ${Date.now() - t0} ms  FAILED ${err.code || ''} ${err.message}\n`);
  }
}

latencies.sort((a, b) => a - b);
const pick = (p) => latencies[Math.min(latencies.length - 1, Math.floor(p * latencies.length))];
console.log('---');
console.log(`done: ${CASES.length - failures} answered, ${failures} failed, ${flagged} to double-check`);
if (latencies.length) console.log(`latency ms: min ${latencies[0]}, median ${pick(0.5)}, p90 ${pick(0.9)}, max ${latencies[latencies.length - 1]} (budget ${timeoutMs})`);
process.exitCode = failures ? 1 : 0;
