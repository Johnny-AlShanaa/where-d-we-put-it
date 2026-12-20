// The first message in the private chat says who is writing: the bot is called Tag, in every language, like in the family group.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COPY } from '../src/agent.js';
import { SUPPORTED_LANGS } from '../src/lang.js';
import { makeWorld } from './helpers.mjs';

const A = '+10000000001';

test('the welcome introduces itself as Tag in all five languages, with the name in the first sentence', () => {
  for (const lang of SUPPORTED_LANGS) {
    const text = COPY.welcome[lang]('MAPLE-42');
    assert.match(text, /\bTag\b/, `welcome ${lang}`);
    assert.ok(text.search(/\bTag\b/) < 40, `welcome ${lang}: the name comes right after the greeting`);
    assert.match(text, /JOIN MAPLE-42/, `welcome ${lang} still shows the join command`);
  }
});

test('the welcome of an invited person names Tag too, in one short sentence of its own', () => {
  for (const lang of SUPPORTED_LANGS) {
    const text = COPY.invitedWelcome[lang]('MAPLE-42');
    assert.match(text, /\bTag\b/, `invited welcome ${lang}`);
    const intro = text.split('\n')[0].split(/(?<=[.!?])\s/u).find((s) => /\bTag\b/.test(s));
    assert.ok(intro && intro.length <= 30, `invited welcome ${lang}: "${intro}" is a short sentence`);
  }
});

test('a new sender who says hello in any language is told the name of the bot', async (t) => {
  const w = await makeWorld();
  t.after(w.cleanup);
  const r = await w.send(A, 'START');
  assert.match(r.parts[0].value, /^Hi! I'm Tag, your home's shared memory\./);
});
