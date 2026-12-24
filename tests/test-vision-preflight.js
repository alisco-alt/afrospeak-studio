'use strict';
const assert = require('assert');
const pipeline = require('../lib/pipeline');
const productionEngine = require('../lib/productionEngine');

let ok = 0, ko = 0;
async function test(name, fn) {
  try { await fn(); ok++; console.log('  ok  ' + name); }
  catch (error) { ko++; console.error('  KO  ' + name + ' — ' + (error.stack || error)); }
}

(async () => {
  const savedEnv = { ...process.env };
  const originalFetch = global.fetch;
  let projectId = '';
  try {
    await test('vision indisponible bloque avant les recherches médias et persiste la raison visible', async () => {
      process.env.OLLAMA_HOST = 'http://ollama-preflight.test';
      let providerCalls = 0;
      global.fetch = async url => {
        providerCalls++;
        if (String(url).endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'qwen2.5vl:7b' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } });
        throw new Error('unexpected vision call');
      };
      delete process.env.VISION_ALLOW_CLOUD;
      delete process.env.OPENROUTER_API_KEY;
      delete process.env.GROQ_API_KEY;
      delete process.env.VISION_ALLOW_PAID;
      const project = productionEngine.createProject({
        topic: 'Préflight vision sans fournisseur', format: 'landscape', minutes: 1,
        visionProvider: 'ollama', visionModel: 'absent-test-model',
      });
      projectId = project.id;
      assert.equal(project.brief.requireVerifiedMedia, true, 'le point d’entrée de production maintient la validation stricte');
      await pipeline.run(project.id, { stages: ['script', 'media'] });
      const saved = pipeline.loadProject(project.id);
      assert.equal(saved.status, 'error');
      assert.equal(saved.visionPreflight.status, 'blocked');
      assert.match(saved.visionPreflight.reason, /absent-test-model/);
      assert.equal(providerCalls, 1, 'le préflight s’arrête à la découverte, avant inference');
      assert.match(saved.error, /Préflight vision strict bloqué avant ressources/);
      assert(!saved.logs.some(row => /Recherche des visuels|Sonde réseau|acquisition média/i.test(row.message || row.text || '')),
        'aucune acquisition média ne précède le refus');
    });
  } finally {
    if (projectId) pipeline.deleteProject(projectId);
    global.fetch = originalFetch;
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    for (const [key, value] of Object.entries(savedEnv)) process.env[key] = value;
  }
  console.log(`\nRésultat : ${ok} ok, ${ko} ko`);
  process.exit(ko ? 1 : 0);
})();
