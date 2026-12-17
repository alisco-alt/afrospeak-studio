'use strict';
const assert = require('node:assert/strict');
const llm = require('../lib/llm');
let ok = 0, ko = 0;
async function test(name, fn) {
  try { await fn(); ok++; console.log(`  ✓ ${name}`); }
  catch (error) { ko++; console.error(`  ✗ ${name}: ${error.stack || error}`); }
}
(async () => {
  const oldOrder = process.env.LLM_PROVIDER_ORDER;
  const providers = [{ id: 'openrouter', free: true }, { id: 'groq', free: true }, { id: 'openai', free: false }];
  try {
    await test('freeOnly exclut un fournisseur payant même lorsqu’il est prioritaire dans la configuration', () => {
      process.env.LLM_PROVIDER_ORDER = 'openai,groq';
      assert.deepEqual(llm.orderCloudProviders(providers, { freeOnly: true }).map(provider => provider.id), ['groq', 'openrouter']);
    });
    await test('le comportement historique sans freeOnly garde les fournisseurs payants en dernier recours', () => {
      process.env.LLM_PROVIDER_ORDER = '';
      assert.deepEqual(llm.orderCloudProviders(providers, {}).map(provider => provider.id), ['openrouter', 'groq', 'openai']);
    });
  } finally {
    if (oldOrder === undefined) delete process.env.LLM_PROVIDER_ORDER; else process.env.LLM_PROVIDER_ORDER = oldOrder;
  }
  console.log(`\nRésultat : ${ok} ok, ${ko} ko`);
  process.exitCode = ko ? 1 : 0;
})().catch(error => { console.error(error); process.exitCode = 1; });
