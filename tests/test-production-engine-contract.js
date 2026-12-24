'use strict';
const assert = require('node:assert/strict');
const pipeline = require('../lib/pipeline');
const engine = require('../lib/productionEngine');
const localProduction = require('../lib/localProduction');
let ok = 0, ko = 0;
async function test(name, fn) {
  try { await fn(); ok++; console.log(`  ✓ ${name}`); }
  catch (error) { ko++; console.error(`  ✗ ${name}: ${error.stack || error}`); }
}
(async () => {
  const originalLoad = pipeline.loadProject;
  try {
    let project = { id: 'history-current', status: 'running', progress: 0.4, step: 'verify',
      stageHistory: [{ name: 'source', status: 'completed' }, { name: 'verify', status: 'running' }],
      stages: [{ name: 'stale-legacy' }] };
    pipeline.loadProject = id => id === project.id ? project : null;
    await test('productionEngine.status lit le contrat canonique stageHistory, pas project.stages', () => {
      const status = engine.status(project.id);
      assert.deepEqual(status.stageHistory.map(row => row.name), ['source', 'verify']);
      assert.deepEqual(status.stages, status.stageHistory);
    });
    await test('anciennes versions de projets conservent et normalisent leur historique', () => {
      project = { id: 'history-old', status: 'completed', history: ['script', { stage: 'render', completedAt: '2020-01-01T00:00:00Z' }] };
      pipeline.loadProject = () => project;
      const status = engine.status(project.id);
      assert.deepEqual(status.stageHistory.map(row => row.name), ['script', 'render']);
      assert(status.stageHistory.every(row => row.legacy));
    });
    await test('stageHistory historique sous forme de chaînes reste exploitable', () => {
      project = { id: 'history-strings', stageHistory: ['script', 'media'] };
      pipeline.loadProject = () => project;
      const status = engine.status(project.id);
      assert.deepEqual(status.stageHistory.map(row => row.name), ['script', 'media']);
      assert(status.stageHistory.every(row => row.status === 'completed'));
    });
    await test('absence de projet retourne null sans créer d’état artificiel', () => {
      pipeline.loadProject = () => null;
      assert.equal(engine.status('missing'), null);
    });
    await test('crédits gardent l’horodatage de vérification et la plage source réellement validée', () => {
      const verification = { checkedAt: '2026-12-07T12:00:00.000Z', verdict: 'MATCH', framesExamined: [
        { index: 1, seconds: 12.5, frameSha256: 'frame-hash' },
      ] };
      const document = localProduction.buildCredits([{ narration: 'Cacao et exportation.', duration: 6, asset: {
        url: 'https://media.example/clip.mp4', pageUrl: 'https://media.example/source', author: 'Author',
        license: 'CC BY 4.0', secondsUsed: 6, sourceIn: 10, sourceOut: 16, visualVerification: verification,
      } }], '2026-12-07T12:01:00.000Z');
      assert.equal(document.schemaVersion, 2);
      assert.equal(document.generatedAt, '2026-12-07T12:01:00.000Z');
      assert.equal(document.plans[0].sourceIn, 10);
      assert.equal(document.plans[0].sourceOut, 16);
      assert.equal(document.plans[0].verifiedAt, verification.checkedAt);
      assert.equal(document.plans[0].verificationFrames[0].seconds, 12.5);
    });
  } finally { pipeline.loadProject = originalLoad; }
  console.log(`\nRésultat : ${ok} ok, ${ko} ko`);
  process.exitCode = ko ? 1 : 0;
})().catch(error => { console.error(error); process.exitCode = 1; });
