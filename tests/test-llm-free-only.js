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
  const envNames = ['AFROSPEAK_LOCAL_MODE', 'AFROSPEAK_ALLOW_CLOUD', 'AFROSPEAK_FREE_LLM_ONLY',
    'AFROSPEAK_LLM_PROVIDERS', 'OPENROUTER_API_KEY', 'GROQ_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY'];
  const oldEnv = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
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
    await test('profil local autorisé limite réellement les appels aux seuls OpenRouter/Groq gratuits', () => {
      process.env.AFROSPEAK_LOCAL_MODE = '1';
      process.env.AFROSPEAK_ALLOW_CLOUD = '1';
      process.env.AFROSPEAK_FREE_LLM_ONLY = '1';
      process.env.AFROSPEAK_LLM_PROVIDERS = 'openrouter,groq';
      process.env.OPENROUTER_API_KEY = 'test-openrouter-key';
      process.env.GROQ_API_KEY = 'test-groq-key';
      process.env.OPENAI_API_KEY = 'test-paid-openai-key';
      process.env.GEMINI_API_KEY = 'test-other-provider-key';
      assert.deepEqual(llm.availableCloud().map(provider => provider.id), ['openrouter', 'groq']);
    });
  } finally {
    if (oldOrder === undefined) delete process.env.LLM_PROVIDER_ORDER; else process.env.LLM_PROVIDER_ORDER = oldOrder;
    for (const name of envNames) {
      if (oldEnv[name] === undefined) delete process.env[name]; else process.env[name] = oldEnv[name];
    }
  }
  console.log(`\nRésultat : ${ok} ok, ${ko} ko`);
  process.exitCode = ko ? 1 : 0;
})().catch(error => { console.error(error); process.exitCode = 1; });
