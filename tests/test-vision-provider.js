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
function distinctFrames(dir, prefix, count = 4) {
  return Array.from({ length: count }, (_, index) => {
    const framePath = path.join(dir, `${prefix}-${index + 1}.jpg`);
    fs.writeFileSync(framePath, Buffer.from([0xff, 0xd8, index + 1, 0xff, 0xd9]));
    return { index: index + 1, framePath };
  });
}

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

    await test('vérification groupée: quatre verdicts JSON distincts et résultats équivalents aux appels individuels', async () => {
      process.env.OLLAMA_HOST = 'http://ollama.test';
      const frames = [1, 2, 3, 4].map(i => {
        const file = path.join(tmp, `frame-${i}.jpg`); fs.writeFileSync(file, Buffer.from([0xff, 0xd8, i, 0xff, 0xd9]));
        return { index: i, framePath: file };
      });
      let batchCalls = 0, individualCalls = 0;
      const expected = ['MATCH', 'PARTIAL', 'NO_MATCH', 'UNCERTAIN'];
      global.fetch = async (url, options = {}) => {
        if (String(url).endsWith('/api/tags')) return response({ models: [{ name: 'qwen2.5vl:7b' }] });
        if (String(url).endsWith('/api/show')) return response({ capabilities: ['vision'] });
        const body = JSON.parse(options.body);
        if (body.messages[0].images.length === 4) {
          batchCalls++; assert.equal(body.format, 'json');
          return response({ message: { content: JSON.stringify({ results: expected.map((verdict, i) => ({
            index: i + 1, verdict, reason: `visible ${i + 1}`, confidence: 0.9,
          })) }) } });
        }
        individualCalls++;
        return response({ message: { content: expected[individualCalls - 1] } });
      };
      vision._resetCatalogCache();
      const batched = await vision.verifyFrames({ narration: 'La filière cacao.', frames, provider: 'ollama' });
      const individual = [];
      for (const frame of frames) individual.push(await vision.verifyFrame({ narration: 'La filière cacao.', framePath: frame.framePath, provider: 'ollama' }));
      assert.equal(batched.batched, true);
      assert.deepEqual(batched.results.map(row => row.verdict), individual.map(row => row.content));
      assert.deepEqual(batched.results.map(row => row.index), [1, 2, 3, 4]);
      assert.equal(batchCalls, 1);
      assert.equal(individualCalls, 4);
    });

    await test('une réponse groupée incomplète est rejetée, sans verdict global imputé aux frames', async () => {
      const frames = distinctFrames(tmp, 'incomplete');
      const previous = global.fetch;
      global.fetch = async (url, options = {}) => {
        if (String(url).endsWith('/api/tags')) return response({ models: [{ name: 'qwen2.5vl:7b' }] });
        if (String(url).endsWith('/api/show')) return response({ capabilities: ['vision'] });
        return response({ message: { content: JSON.stringify({ verdict: 'MATCH', reason: 'global' }) } });
      };
      vision._resetCatalogCache();
      await assert.rejects(vision.verifyFrames({ narration: 'test', frames, provider: 'ollama' }), /incomplète/);
      global.fetch = previous;
    });

    await test('fournisseur refusant plusieurs images utilise les quatre appels de secours individuels', async () => {
      process.env.OLLAMA_HOST = 'http://ollama.test';
      let calls = 0;
      global.fetch = async (url, options = {}) => {
        if (String(url).endsWith('/api/tags')) return response({ models: [{ name: 'qwen2.5vl:7b' }] });
        if (String(url).endsWith('/api/show')) return response({ capabilities: ['vision'] });
        const body = JSON.parse(options.body); calls++;
        if (body.messages[0].images.length === 4) return response({ error: 'multiple images are not supported' }, 400);
        return response({ message: { content: 'MATCH' } });
      };
      vision._resetCatalogCache();
      const result = await vision.verifyFrames({ narration: 'test', frames: distinctFrames(tmp, 'fallback'), provider: 'ollama' });
      assert.equal(result.batched, false);
      assert.equal(result.results.length, 4);
      assert(result.results.every(row => row.verdict === 'MATCH'));
      assert.equal(calls, 5);
    });

    await test('OpenRouter découvre dynamiquement les modèles multimodaux gratuits au tarif catalogue réel', async () => {
      process.env.VISION_ALLOW_CLOUD = '1'; process.env.OPENROUTER_API_KEY = 'test-key';
      process.env.OPENROUTER_BASE_URL = 'https://openrouter.test/api/v1';
      const priced = (patch = {}) => ({ prompt: '0', completion: '0', image: '0', request: '0', ...patch });
      const meta = (id, pricing, patch = {}) => ({ id, architecture: {
        input_modalities: ['text', 'image'], output_modalities: ['text'] }, pricing, ...patch });
      const catalog = [
        meta('vendor/not-image:free', priced(), { architecture: { input_modalities: ['text'], output_modalities: ['text'] } }),
        meta('new-vendor/new-multimodal-model:free', priced()),
        meta('vendor/paid-token', priced({ prompt: '0.00001' })),
        meta('vendor/paid-image', priced({ image: '0.0001' })),
        meta('vendor/paid-request', priced({ request: '0.0001' })),
        meta('vendor/paid-cache', priced({ input_cache_read: '0.0001' })),
        meta('vendor/null-price-unknown', priced({ completion: null })),
        meta('vendor/missing-request', { prompt: '0', completion: '0', image: '0' }),
        meta('vendor/conditional-price', { ...priced(), overrides: [{ prompt: '0', completion: '0', request: '0', image: '0.0002' }] }),
        meta('vendor/nested-override-cost', { ...priced(), overrides: [{ pricing: priced(), image_cost_per_request: '0.02' }] }),
      ];
      let seenUrl = '';
      global.fetch = async url => {
        const currentUrl = String(url);
        if (currentUrl.includes('/models?')) { seenUrl = currentUrl; return response({ data: catalog }); }
        if (currentUrl.includes('/endpoints')) return response({ data: { endpoints: [{ name: 'free-provider',
          pricing: { prompt: '0', completion: '0', image: '0', request: '0' } }] } });
        return response({ output_text: 'MATCH' });
      };
      vision._resetCatalogCache();
      const result = await vision.selectVision({ provider: 'openrouter', model: 'auto' });
      assert.equal(result.model, 'new-vendor/new-multimodal-model:free');
      assert.match(seenUrl, /input_modalities=image/);
      assert.match(seenUrl, /output_modalities=text/);
      assert.equal(vision.zeroCost(catalog[1]), true);
      for (const row of catalog.slice(2)) assert.equal(vision.zeroCost(row), false, row.id);
      assert.equal(vision.isZeroPrice('0'), true);
      assert.equal(vision.isZeroPrice('0.0'), true);
      assert.equal(vision.isZeroPrice('0.00'), true);
      assert.equal(vision.isZeroPrice('0.000'), true);
      assert.equal(vision.isZeroPrice('0.01'), false);
      assert.equal(vision.isZeroPrice(null), false);
      assert.equal(vision.zeroCost(meta('vendor/numeric-zero', { prompt: 0, completion: 0, image: 0, request: 0 })), true);
      assert.equal(vision.zeroCost(meta('vendor/decimal-zero', { prompt: '0.0', completion: '0.00', image: '0.000', request: '0' })), true);
      assert.equal(vision.zeroCost(meta('vendor/unknown-image-price', { prompt: '0', completion: '0', request: '0' })), false);
      assert.equal(vision.zeroCost(meta('vendor/empty-endpoints', priced(), { endpoints: [] })), false);
    });

    await test('OpenRouter refuse si la liste réelle des endpoints est vide ou si un endpoint est payant', async () => {
      process.env.VISION_ALLOW_CLOUD = '1'; process.env.OPENROUTER_API_KEY = 'test-key';
      process.env.OPENROUTER_BASE_URL = 'https://openrouter.test/api/v1';
      const catalog = [{ id: 'new/model:free', architecture: { input_modalities: ['image'], output_modalities: ['text'] },
        pricing: { prompt: '0', completion: '0', image: '0', request: '0' } }];
      let endpointRows = [];
      global.fetch = async url => String(url).includes('/models?') ? response({ data: catalog })
        : response({ data: { endpoints: endpointRows } });
      vision._resetCatalogCache();
      await assert.rejects(vision.selectVision({ provider: 'openrouter', model: 'auto' }), /endpoint effectivement disponible/);
      endpointRows = [{ name: 'conditional', pricing: { prompt: '0', completion: '0', image: '0.01', request: '0' } }];
      vision._resetCatalogCache();
      await assert.rejects(vision.selectVision({ provider: 'openrouter', model: 'auto' }), /endpoint effectivement disponible/);
    });

    await test('openRouterEndpointIsFreeAndAvailable examine réellement les prix et disponibilités de chaque endpoint', async () => {
      process.env.OPENROUTER_BASE_URL = 'https://openrouter.test/api/v1';
      const model = { id: 'vendor/model', architecture: { input_modalities: ['image'], output_modalities: ['text'] },
        pricing: { prompt: '0', completion: '0', image: '0', request: '0' } };
      let rows = [];
      global.fetch = async () => response({ data: { endpoints: rows } });
      rows = [{ is_available: true, pricing: { prompt: '0.0', completion: '0', image: '0.00', request: '0.000' } }];
      assert.equal(await vision.openRouterEndpointIsFreeAndAvailable(model, 'test-key'), true);
      rows = [{ is_available: false, pricing: { prompt: '0', completion: '0', image: '0', request: '0' } }];
      assert.equal(await vision.openRouterEndpointIsFreeAndAvailable(model, 'test-key'), false);
      rows = [{ is_available: true, pricing: { prompt: '0', completion: '0', image: '0.0001', request: '0' } }];
      assert.equal(await vision.openRouterEndpointIsFreeAndAvailable(model, 'test-key'), false);
      rows = [{ is_available: true, pricing: { prompt: '0', completion: '0', image: null, request: '0' } }];
      assert.equal(await vision.openRouterEndpointIsFreeAndAvailable(model, 'test-key'), false);
      rows = [];
      assert.equal(await vision.openRouterEndpointIsFreeAndAvailable(model, 'test-key'), false);
    });

    await test('parseBatch valide chaque objet réellement et rejette les indices ambigus', async () => {
      const valid = { results: [1, 2, 3, 4].map(index => ({ index, verdict: 'MATCH', reason: `frame ${index}` })) };
      assert.deepEqual(vision.parseBatch(JSON.stringify(valid), 4).map(x => x.index), [1, 2, 3, 4]);
      await assert.rejects(async () => vision.parseBatch('not json', 4), /JSON strict/);
      await assert.rejects(async () => vision.parseBatch(JSON.stringify({ results: valid.results.slice(0, 3) }), 4), /incomplète/);
      const duplicate = structuredClone(valid); duplicate.results[3].index = 3;
      await assert.rejects(async () => vision.parseBatch(JSON.stringify(duplicate), 4), /ambiguë/);
      const unknown = structuredClone(valid); unknown.results[0].verdict = 'MAYBE';
      await assert.rejects(async () => vision.parseBatch(JSON.stringify(unknown), 4), /invalide/);
    });

    await test('OpenRouter envoie quatre images multimodales dans une requête JSON structurée', async () => {
      process.env.VISION_ALLOW_CLOUD = '1'; process.env.OPENROUTER_API_KEY = 'test-key';
      process.env.OPENROUTER_BASE_URL = 'https://openrouter.test/api/v1';
      const frames = distinctFrames(tmp, 'openrouter-batch');
      let requestCount = 0;
      global.fetch = async (url, options = {}) => {
        if (String(url).includes('/models?')) return response({ data: [{ id: 'new/vision-free:free',
          architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
          pricing: { prompt: '0', completion: '0', image: '0', request: '0' } }] });
        if (String(url).includes('/endpoints')) return response({ data: { endpoints: [{ name: 'free-provider',
          pricing: { prompt: '0', completion: '0', image: '0', request: '0' } }] } });
        requestCount++;
        const body = JSON.parse(options.body), parts = body.input[0].content;
        assert.equal(parts.filter(part => part.type === 'input_image').length, 4);
        assert.equal(body.text.format.type, 'json_schema');
        return response({ output_text: JSON.stringify({ results: [1, 2, 3, 4].map(index => ({ index,
          verdict: 'MATCH', reason: `image ${index}`, confidence: 0.95 })) }) });
      };
      vision._resetCatalogCache();
      const result = await vision.verifyFrames({ narration: 'Cacao.', frames, provider: 'openrouter' });
      assert.equal(result.provider, 'openrouter');
      assert.equal(result.batched, true);
      assert.equal(requestCount, 1);
      assert.equal(result.results.length, 4);
    });

    await test('Groq garde le support multimodal groupé et réserve un seul appel budgété', async () => {
      process.env.VISION_ALLOW_CLOUD = '1'; process.env.GROQ_API_KEY = 'groq-test';
      process.env.GROQ_BASE_URL = 'https://groq.test/openai/v1';
      process.env.VISION_CLOUD_MAX_SPEND_USD = '0.02';
      process.env.VISION_CLOUD_MAX_COST_PER_CALL_USD = '0.01';
      process.env.VISION_CLOUD_SPEND_FILE = path.join(tmp, 'groq-batch-spend.json');
      global.fetch = async (url, options = {}) => {
        if (String(url).endsWith('/models')) return response({ data: [{ id: 'qwen/qwen3.8-27b' }] });
        const body = JSON.parse(options.body), content = body.messages[0].content;
        assert.equal(content.filter(part => part.type === 'image_url').length, 4);
        assert.equal(body.response_format.type, 'json_object');
        return response({ choices: [{ message: { content: JSON.stringify({ results: [1, 2, 3, 4].map(index => ({
          index, verdict: 'MATCH', reason: `image ${index}`, confidence: 0.8,
        })) }) } }] });
      };
      vision._resetCatalogCache();
      const result = await vision.verifyFrames({ narration: 'Cacao.', frames: distinctFrames(tmp, 'groq-batch'), provider: 'groq' });
      assert.equal(result.provider, 'groq');
      assert.equal(result.batched, true);
      assert.equal(JSON.parse(fs.readFileSync(process.env.VISION_CLOUD_SPEND_FILE, 'utf8')).reservedUsd, 0.01);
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
