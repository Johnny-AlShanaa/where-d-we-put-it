// The brain with several photos: labels, limits, the photo number of an action. No network: a fake client records
// every request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBrain, validateDecision } from '../src/brain.js';
import { MAX_IMAGE_B64, MAX_IMAGES_B64_TOTAL, MAX_PHOTOS_PER_MESSAGE, b64Size } from '../src/model-limits.js';

const MODEL = 'test-model';
const NONE = { lang: 'en', reply: 'Hello!', actions: [{ type: 'none' }], show_photos: [] };
const item = (name) => ({ name, description: '', tags: [], seasonal: null });
const add = (place, name, extra = {}) => ({ type: 'add_items', place, use_photo: true, items: [item(name)], ...extra });

function message(obj) {
  return {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model: MODEL,
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: JSON.stringify(obj) }],
    usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  };
}

function fakeClient(responder) {
  const calls = [];
  return {
    calls,
    messages: {
      create: async (params) => {
        calls.push(structuredClone(params));
        return typeof responder === 'function' ? responder(calls.length, params) : responder;
      },
    },
  };
}

const brainWith = (client) => createBrain({ apiKey: 'test-key', model: MODEL, client, log: () => {} });
const INPUT = { text: 'all of this is in the garage', catalog: [], places: [], memberName: 'Sara' };
const jpeg = (n, size = 8) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(size, n)]);
const image = (n, extra = {}) => ({ n, data: jpeg(n), mime: 'image/jpeg', ...extra });
const userText = (params) => params.messages[0].content.at(-1).text;

// ---- what goes into the request ----

test('the number of a photo is never a place: without words the app asks, with words the model answers again', () => {
  const raw = { lang: 'en', reply: 'I can see a pump. Where is it?', show_photos: [], actions: [{ type: 'add_items', place: 'Photo 1', use_photo: true, photo: 1, items: [{ name: 'pump', description: '', tags: [], seasonal: null, count: null }] }] };
  const alone = validateDecision(raw, new Set(), { images: [image(1)], photoOnly: true });
  assert.deepEqual(alone.actions.map((a) => [a.type, a.photo, a.place, a.items[0].name]), [['need_place', 1, undefined, 'pump']]);
  assert.throws(() => validateDecision(raw, new Set(), { images: [image(1)], hasText: true }), /"Photo 1" is not a place/);
  const album = { ...raw, actions: [{ ...raw.actions[0], place: 'photo shelf' }] };
  assert.equal(validateDecision(album, new Set(), { images: [image(1)], hasText: true }).actions[0].place, 'photo shelf');
});

test('photos without words: the name printed on a thing is not its place, the label of a storage box is', () => {
  const thing = (name) => ({ name, description: '', tags: [], seasonal: null, count: null });
  const place = (where, ...names) => {
    const raw = { lang: 'en', reply: 'Where are they?', show_photos: [], actions: [{ type: 'add_items', place: where, use_photo: true, photo: null, items: names.map(thing) }] };
    const [a] = validateDecision(raw, new Set(), { images: [image(1)], photoOnly: true }).actions;
    return a.type === 'need_place' ? 'asks' : a.place;
  };
  assert.equal(place('UNO', 'Uno card game'), 'asks');
  assert.equal(place('Chess', 'chess box'), 'asks');
  assert.equal(place('Box UNO', 'uno'), 'asks');
  assert.equal(place('Box CHESS', 'chess game'), 'asks');
  assert.equal(place('CHESS, RISK, UNO', 'chess', 'Risk', 'Uno'), 'asks');
  assert.equal(place('Box 7', 'red ball'), 'Box 7');
  assert.equal(place('Christmas box', 'Christmas lights', 'stockings'), 'Christmas box');
  assert.equal(place('Christmas box', 'Christmas lights'), 'Christmas box');
  assert.equal(place('Tools', 'hammer', 'pliers'), 'Tools');
});

test('photos without words: the model is told next to them that nobody gave a place', async () => {
  const said = /wrote nothing, so no place was given.*Products with their own name printed on them are things, not boxes/;
  const sent = async (extra) => {
    const client = fakeClient(message(NONE));
    await brainWith(client).think({ ...INPUT, ...extra });
    return userText(client.calls[0]);
  };
  assert.match(await sent({ text: '', images: [image(1)] }), said);
  assert.match(await sent({ text: '', images: [image(1), image(2)] }), said);
  assert.doesNotMatch(await sent({ images: [image(1)] }), said); // with words
  assert.doesNotMatch(await sent({ text: '', images: [] }), said); // without a photo
});

test('several photos: a label before each image, in arrival order, then the text', async () => {
  const client = fakeClient(message(NONE));
  await brainWith(client).think({ ...INPUT, images: [image(1), image(2), image(3)] });
  const content = client.calls[0].messages[0].content;
  assert.deepEqual(content.map((b) => b.type), ['text', 'image', 'text', 'image', 'text', 'image', 'text']);
  assert.deepEqual(content.filter((b, i) => i % 2 === 0 && i < 6).map((b) => b.text), ['Photo 1:', 'Photo 2:', 'Photo 3:']);
  assert.deepEqual(content[1].source, { type: 'base64', media_type: 'image/jpeg', data: jpeg(1).toString('base64') });
  assert.deepEqual(content[5].source.data, jpeg(3).toString('base64'));
  assert.match(userText(client.calls[0]), /PHOTOS: 3 attached above, each after its label: Photo 1, Photo 2, Photo 3\n/);
  assert.match(userText(client.calls[0]), /all of this is in the garage/);
});

test('the number of a photo is the one the agent gives, so a photo that failed leaves a gap and is named', async () => {
  const client = fakeClient(message(NONE));
  await brainWith(client).think({ ...INPUT, images: [image(1), image(3)], unreadablePhotos: [2] });
  const content = client.calls[0].messages[0].content;
  assert.deepEqual(content.filter((b) => b.type === 'text').slice(0, 2).map((b) => b.text), ['Photo 1:', 'Photo 3:']);
  assert.match(userText(client.calls[0]), /PHOTOS: 2 attached above, each after its label: Photo 1, Photo 3\. Could not be read, so you cannot see it: Photo 2/);
});

test('one photo, number 1, nothing missing: sent exactly as before (no label), through images or image', async () => {
  const viaImages = fakeClient(message(NONE));
  const viaImage = fakeClient(message(NONE));
  await brainWith(viaImages).think({ ...INPUT, images: [image(1)] });
  await brainWith(viaImage).think({ ...INPUT, image: { data: jpeg(1), mime: 'image/jpeg' } });
  for (const client of [viaImages, viaImage]) {
    const content = client.calls[0].messages[0].content;
    assert.deepEqual(content.map((b) => b.type), ['image', 'text']);
    assert.match(userText(client.calls[0]), /PHOTO: attached above/);
  }
  assert.deepEqual(viaImages.calls[0].messages, viaImage.calls[0].messages);
});

test('a single photo with a number other than 1 is labelled, and no photo at all says none', async () => {
  const client = fakeClient(message(NONE));
  await brainWith(client).think({ ...INPUT, images: [image(2)], unreadablePhotos: [1] });
  assert.equal(client.calls[0].messages[0].content[0].text, 'Photo 2:');
  await brainWith(client).think(INPUT);
  assert.match(userText(client.calls[1]), /PHOTO: none/);
  await brainWith(client).think({ ...INPUT, unreadablePhotos: [1, 2] });
  assert.match(userText(client.calls[2]), /PHOTOS: none you can see\. Could not be read, so you cannot see them: Photo 1, Photo 2/);
});

test('the system prompt tells the model how to use several photos, with no em or en dash', async () => {
  const client = fakeClient(message(NONE));
  await brainWith(client).think(INPUT);
  const prompt = client.calls[0].system[0].text;
  assert.match(prompt, /^SEVERAL PHOTOS$/m);
  assert.match(prompt, /one add_items per photo/);
  assert.match(prompt, /The SAME thing again/);
  assert.match(prompt, /write ONE action only/);
  assert.match(prompt, /"drawer, shelf, box 7"/);
  assert.match(prompt, /one need_place per photo/);
  assert.match(prompt, /Never mention a photo you cannot see/);
  assert.doesNotMatch(prompt, new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`));
});

// ---- limits, checked before any call ----

test('at most 6 photos: a seventh is refused before any call', async () => {
  const client = fakeClient(message(NONE));
  const seven = Array.from({ length: MAX_PHOTOS_PER_MESSAGE + 1 }, (_, i) => image(i + 1));
  await assert.rejects(brainWith(client).think({ ...INPUT, images: seven }), { code: 'INVALID_INPUT' });
  assert.equal(client.calls.length, 0);
  const six = seven.slice(0, 6);
  await brainWith(client).think({ ...INPUT, images: six });
  assert.equal(client.calls[0].messages[0].content.filter((b) => b.type === 'image').length, 6);
});

test('photo numbers must be different whole numbers from 1 to 6', async () => {
  const client = fakeClient(message(NONE));
  for (const images of [[image(0)], [image(7)], [image(1.5)], [image(1), image(1)], [image('2')]]) {
    await assert.rejects(brainWith(client).think({ ...INPUT, images }), { code: 'INVALID_INPUT' }, JSON.stringify(images.map((i) => i.n)));
  }
  assert.equal(client.calls.length, 0);
});

test('an image over the per-image limit, or over the limit of the whole request, is refused before any call', async () => {
  const client = fakeClient(message(NONE));
  // the largest file whose base64 still fits one image
  const edge = Buffer.alloc(Math.floor((MAX_IMAGE_B64 / 4) * 3), 1);
  assert.ok(b64Size(edge.length) <= MAX_IMAGE_B64);
  const over = Buffer.alloc(edge.length + 3, 1);
  assert.ok(b64Size(over.length) > MAX_IMAGE_B64);
  await assert.rejects(brainWith(client).think({ ...INPUT, images: [{ n: 1, data: over, mime: 'image/png' }] }), { code: 'INVALID_INPUT', message: /Photo 1 is larger/ });

  // each photo fits, together they do not (6 x 9.9 MB of base64 is more than the 40 MB total)
  const each = Buffer.alloc(7_400_000, 2);
  assert.ok(b64Size(each.length) <= MAX_IMAGE_B64);
  assert.ok(6 * b64Size(each.length) > MAX_IMAGES_B64_TOTAL);
  const six = Array.from({ length: 6 }, (_, i) => ({ n: i + 1, data: each, mime: 'image/jpeg' }));
  await assert.rejects(brainWith(client).think({ ...INPUT, images: six }), { code: 'INVALID_INPUT', message: /together/ });
  assert.equal(client.calls.length, 0);

  // four of them are inside the total
  await brainWith(client).think({ ...INPUT, images: six.slice(0, 4) });
  assert.equal(client.calls.length, 1);
});

test('the limits are the documented ones: 6 photos, 10 MB of base64 each, 8000 px, a total below the 128 MB request limit', () => {
  assert.equal(MAX_PHOTOS_PER_MESSAGE, 6);
  assert.equal(MAX_IMAGE_B64, 10_000_000);
  assert.ok(MAX_IMAGES_B64_TOTAL < 128 * 1024 * 1024);
  assert.ok(MAX_IMAGES_B64_TOTAL >= MAX_IMAGE_B64);
  assert.equal(b64Size(3), 4);
  assert.equal(b64Size(4), 8);
  assert.equal(b64Size(Buffer.from('hello world').length), Buffer.from('hello world').toString('base64').length);
});

// ---- the action contract ----

test('output schema: add_items and need_place both have an optional photo number, null allowed, every field still required', async () => {
  const client = fakeClient(message(NONE));
  await brainWith(client).think(INPUT);
  const variants = client.calls[0].output_config.format.schema.properties.actions.items.anyOf;
  const byType = (type) => variants.find((v) => v.properties.type.enum[0] === type);
  for (const type of ['add_items', 'need_place']) {
    const v = byType(type);
    assert.deepEqual(v.properties.photo.anyOf.map((x) => x.type).sort(), ['integer', 'null'], type);
    assert.ok(v.required.includes('photo'), type);
    assert.equal(v.additionalProperties, false);
  }
  assert.deepEqual(Object.keys(byType('add_items').properties), ['type', 'place', 'use_photo', 'photo', 'items']);
});

test('a photo number is kept on add_items (with use_photo true) and on need_place', () => {
  const d = validateDecision(
    { ...NONE, actions: [add('garage', 'drill', { photo: 2 }), { type: 'need_place', photo: 3, items: [item('saw')] }] },
    new Set(),
  );
  assert.equal(d.actions[0].photo, 2);
  assert.equal(d.actions[0].use_photo, true);
  assert.equal(d.actions[1].photo, 3);
});

test('old decisions stay exactly as they were: no photo key unless a number was given', () => {
  const d = validateDecision(
    {
      ...NONE,
      actions: [
        { type: 'add_items', place: 'garage', use_photo: true, items: [item('a')] },
        { type: 'add_items', place: 'garage', use_photo: false, photo: null, items: [item('b')] },
        { type: 'need_place', items: [item('c')] },
        { type: 'need_place', photo: null, items: [item('d')] },
      ],
    },
    new Set(),
  );
  for (const a of d.actions) assert.equal('photo' in a, false);
});

test('use_photo false drops the photo number, even a wrong one', () => {
  const d = validateDecision({ ...NONE, actions: [{ type: 'add_items', place: 'garage', use_photo: false, photo: 99, items: [item('a')] }] }, new Set());
  assert.equal('photo' in d.actions[0], false);
});

test('a photo number that is not a whole number from 1 to 6 is rejected', () => {
  for (const photo of [0, -1, 7, 1.5, '2', true, [], {}, NaN]) {
    assert.throws(() => validateDecision({ ...NONE, actions: [add('garage', 'drill', { photo })] }, new Set()), { code: 'INVALID_OUTPUT' }, String(photo));
    assert.throws(() => validateDecision({ ...NONE, actions: [{ type: 'need_place', photo, items: [item('drill')] }] }, new Set()), { code: 'INVALID_OUTPUT' }, String(photo));
  }
});

test('a number the model was not given is rejected: only the photos of this call (and of the open question) are allowed', () => {
  const given = new Set([1, 3]);
  assert.equal(validateDecision({ ...NONE, actions: [add('garage', 'drill', { photo: 3 })] }, new Set(), { photoNums: given }).actions[0].photo, 3);
  assert.throws(() => validateDecision({ ...NONE, actions: [add('garage', 'drill', { photo: 2 })] }, new Set(), { photoNums: given }), { code: 'INVALID_OUTPUT', message: /photo 2 is not one of the photos you were given: 1, 3/ });
  assert.throws(() => validateDecision({ ...NONE, actions: [{ type: 'need_place', photo: 4, items: [item('a')] }] }, new Set(), { photoNums: given }), { code: 'INVALID_OUTPUT' });
  // no photo at all in the call: any number is wrong, no number is fine (the old behaviour)
  assert.throws(() => validateDecision({ ...NONE, actions: [add('garage', 'drill', { photo: 1 })] }, new Set(), { photoNums: new Set() }), { code: 'INVALID_OUTPUT', message: /none/ });
  assert.equal('photo' in validateDecision({ ...NONE, actions: [add('garage', 'drill')] }, new Set(), { photoNums: new Set() }).actions[0], false);
});

test('think() checks the number against the photos it sent: a wrong one is answered once more, with the reason', async () => {
  const wrong = { ...NONE, reply: 'Saved.', actions: [add('garage', 'drill', { photo: 5 })] };
  const right = { ...NONE, reply: 'Saved.', actions: [add('garage', 'drill', { photo: 2 })] };
  const client = fakeClient((n) => message(n === 1 ? wrong : right));
  const d = await brainWith(client).think({ ...INPUT, images: [image(1), image(2)] });
  assert.equal(d.actions[0].photo, 2);
  assert.equal(client.calls.length, 2);
  const note = client.calls[1].messages[0].content.at(-1).text;
  assert.match(note, /previous answer was rejected: actions\[0\]\.photo 5 is not one of the photos you were given: 1, 2/);
});

test('if the model keeps naming a photo it was not given, think() fails and nothing is linked', async () => {
  const wrong = { ...NONE, reply: 'Saved.', actions: [add('garage', 'drill', { photo: 5 })] };
  await assert.rejects(brainWith(fakeClient(message(wrong))).think({ ...INPUT, images: [image(1)] }), { code: 'INVALID_OUTPUT' });
});

test('the photo numbers of an open question are allowed when the message has no photos', async () => {
  const answer = { ...NONE, reply: 'Saved.', actions: [add('garage', 'ladder', { photo: 2 })] };
  const client = fakeClient(message(answer));
  const pending = { kind: 'need_place', payload: { items: [{ name: 'ladder', photo: 2 }], photoId: null, photos: [1, 2] } };
  const d = await brainWith(client).think({ ...INPUT, text: 'garage', pending });
  assert.equal(d.actions[0].photo, 2);
  assert.match(userText(client.calls[0]), /PENDING: need_place \{"items":\[\{"name":"ladder","photo":2\}\],"photoId":null,"photos":\[1,2\]\}/);
});

test('a larger open question is not cut at 1500 characters any more', async () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ name: `thing number ${i}`, description: 'a plain description', tags: ['one', 'two'], seasonal: null, photo: 1 + (i % 6) }));
  const client = fakeClient(message(NONE));
  await brainWith(client).think({ ...INPUT, pending: { kind: 'need_place', payload: { items, photoId: null, photos: [1, 2, 3, 4, 5, 6] } } });
  const line = userText(client.calls[0]).split('\n').find((l) => l.startsWith('PENDING:'));
  assert.ok(line.length > 1600);
  assert.ok(line.includes('thing number 19'));
});
