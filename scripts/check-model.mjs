// One real call to the model, to run before every deploy: node --env-file=.env scripts/check-model.mjs
// The unit tests use a fake model, so they cannot see that the API refuses the request itself (for example
// 400 "compiled grammar is too large" after a new action was added). One short message is enough to see it.
// Exit code 0: the model took the request and answered. Exit code 1: do not deploy.
import { createBrain } from '../src/brain.js';

const { ANTHROPIC_API_KEY: apiKey, AI_MODEL: model } = process.env;
const started = Date.now();
try {
  const brain = createBrain({ apiKey, model, timeoutMs: 30000, log: () => {} });
  const decision = await brain.think({
    text: 'The tent is in the garage',
    catalog: [],
    places: ['garage'],
    memberName: 'Tom',
  });
  const saved = decision.actions.some((a) => a.type === 'add_items');
  console.log(`${saved ? 'ok' : 'WRONG ANSWER'}: model ${model}, ${Date.now() - started} ms, actions ${decision.actions.map((a) => a.type).join(', ')}`);
  if (!saved) process.exitCode = 1;
} catch (err) {
  console.error(`FAILED: ${err?.code ?? 'UNKNOWN'} ${err?.message ?? err}`);
  process.exitCode = 1;
}
