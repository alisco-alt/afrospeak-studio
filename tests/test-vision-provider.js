'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vision = require('../lib/visionProvider');
let ok = 0, ko = 0;
async function test(name, fn) {
  try { await fn(); ok++; console.log(`  ✓ ${name}`); }
  catch (error) { ko++; console.error(`  ✗ ${name}: ${error.stack || error}`); }
}
const response = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

(async () => {
  const originalFetch = global.fetch;
  const savedEnv = { ...process.env };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afro-vision-'));
  const image = path.join(tmp, 'sample.jpg'); fs.writeFileSync(image, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  try {
    await test('Ollama exige que /api/show certifie explicitement capabilities=vision', async () => {
      process.env.OLLAMA_HOST = 'http://ollama.test';
      delete process.env.OPENROUTER_API_KEY; delete process.env.GROQ_API_KEY;
      global.fetch = async url => String(url).endsWith('/api/tags')
        ? response({ models: [{ name: 'llama3.1:8b' }] })
        : response({ capabilities: ['completion', 'tools'] });
      vision._resetCatalogCache();
      await assert.rejects(vision.selectVision({ provider: 'ollama', model: 'llama3.1:8b' }), /ne contient pas vision/);
    });

    await test('Ollama exécute un modèle vision local et transmet réellement l’image', async () => {
      process.env.OLLAMA_HOST = 'http://ollama.test';
      let bodySeen = null;
      global.fetch = async (url, options = {}) => {
        if (String(url).endsWith('/api/tags')) return response({ models: [{ name: 'qwen2.5vl:7b' }] });
        if (String(url).endsWith('/api/show')) return response({ capabilities: ['completion', 'vision'] });
        bodySeen = JSON.parse(options.body);
        return response({ message: { content: 'MATCH' } });
      };
      vision._resetCatalogCache();
      const result = await vision.verifyFrame({ narration: 'Le port d’Abidjan.', framePath: image, model: 'qwen2.5vl:7b' });
      assert.equal(result.content, 'MATCH');
      assert.equal(result.provider, 'ollama');
      assert.equal(bodySeen.messages[0].images.length, 1);
      assert.match(bodySeen.messages[0].content, /PARTIAL/);
    });

    await test('OpenRouter écarte modèles texte-seul et payants avant sélection', async () => {
      process.env.VISION_ALLOW_CLOUD = '1'; process.env.OPENROUTER_API_KEY = 'test-key';
      process.env.OPENROUTER_BASE_URL = 'https://openrouter.test/api/v1';
      const seen = [];
      global.fetch = async (url, options = {}) => {
        seen.push({ url: String(url), options });
        if (String(url).includes('/models?')) return response({ data: [
          { id: 'vendor/text-only:free', architecture: { input_modalities: ['text'], output_modalities: ['text'] }, pricing: { prompt: null, completion: null, image: null, request: null, input_cache_read: null, input_cache_write: null } },
          { id: 'vendor/qwen2.5-vl-7b-instruct', architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, pricing: { prompt: '0.01', completion: '0.01', image: null, request: null } },
          { id: 'vendor/qwen2.5-vl-7b-missing-pricing', architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, pricing: { prompt: null, completion: null } },
          { id: 'qwen/qwen2.5-vl-7b-instruct:free', architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, pricing: { prompt: null, completion: null, image: null, request: null, input_cache_read: null, input_cache_write: null } },
        ] });
        const sent = JSON.parse(options.body);
        assert(sent.input[0].content.some(part => part.type === 'input_image'));
        return response({ output_text: 'PARTIAL' });
      };
      vision._resetCatalogCache();
      const result = await vision.verifyFrame({ narration: 'Port d’Abidjan.', framePath: image, provider: 'openrouter' });
      assert.equal(result.model, 'qwen/qwen2.5-vl-7b-instruct:free');
      assert.equal(result.content, 'PARTIAL');
      assert.match(seen[0].url, /input_modalities=image/);
      assert(seen[0].options.headers.authorization === 'Bearer test-key');
    });

    await test('Groq utilise seulement un modèle multimodal allowlisté et présent dans le catalogue actif', async () => {
      process.env.VISION_ALLOW_CLOUD = '1'; process.env.GROQ_API_KEY = 'groq-test';
      process.env.GROQ_BASE_URL = 'https://groq.test/openai/v1';
      process.env.VISION_CLOUD_MAX_SPEND_USD = '0.01';
      process.env.VISION_CLOUD_MAX_COST_PER_CALL_USD = '0.01';
      process.env.VISION_CLOUD_SPEND_FILE = path.join(tmp, 'vision-spend.json');
      let completionBody, completionCalls = 0;
      global.fetch = async (url, options = {}) => {
        if (String(url).endsWith('/models')) return response({ data: [{ id: 'qwen/qwen3.8-27b' }, { id: 'text/model' }] });
        completionCalls++;
        completionBody = JSON.parse(options.body);
        return response({ choices: [{ message: { content: 'MATCH' } }] });
      };
      vision._resetCatalogCache();
      const result = await vision.verifyFrame({ narration: 'Le port d’Abidjan.', framePath: image, provider: 'groq' });
      assert.equal(result.provider, 'groq');
      assert.equal(result.model, 'qwen/qwen3.8-27b');
      assert.equal(completionBody.messages[0].content[1].type, 'image_url');
      const budget = JSON.parse(fs.readFileSync(process.env.VISION_CLOUD_SPEND_FILE, 'utf8'));
      assert.equal(budget.reservedUsd, 0.01);
      await assert.rejects(vision.verifyFrame({ narration: 'Deuxième image.', framePath: image, provider: 'groq' }), /Plafond vision cloud journalier atteint/);
      assert.equal(completionCalls, 1);
      await assert.rejects(vision.selectVision({ provider: 'auto', model: 'groq:text/model' }), /compatibilité vision vérifiée/);
    });

    await test('aucune vision ne donne un diagnostic bloquant et aucune requête cloud sans opt-in', async () => {
      delete process.env.VISION_ALLOW_CLOUD; delete process.env.OPENROUTER_API_KEY; delete process.env.GROQ_API_KEY;
      process.env.OLLAMA_HOST = 'http://127.0.0.1:1';
      let calls = 0; global.fetch = async () => { calls++; throw new Error('offline'); };
      vision._resetCatalogCache();
      const diagnostic = await vision.diagnose();
      assert.equal(diagnostic.ready, false);
      assert.equal(calls, 1); // Ollama local probe only; cloud is gated off.
      await assert.rejects(vision.verifyFrame({ narration: 'test', framePath: image }), /Aucun moteur de vision fonctionnel/);
    });
  } finally {
    global.fetch = originalFetch;
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    for (const [key, value] of Object.entries(savedEnv)) process.env[key] = value;
    vision._resetCatalogCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\nRésultat : ${ok} ok, ${ko} ko`);
  process.exitCode = ko ? 1 : 0;
})().catch(error => { console.error(error); process.exitCode = 1; });
