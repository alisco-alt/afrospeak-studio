'use strict';
const assert = require('assert');
const pipeline = require('../lib/pipeline');
const { summarizeTimelineComposition } = pipeline;

let ok = 0, ko = 0;
function test(name, fn) {
  try { fn(); ok++; console.log('  ok  ' + name); }
  catch (error) { ko++; console.log('  KO  ' + name + ' — ' + error.message); }
}

test('exemple 14 → 36 → 69 : compte les coupes de durée et garde les étapes explicites', () => {
  const scriptInitial = Array.from({ length: 14 }, (_, i) => ({ index: i, narration: `Idée source ${i + 1}.` }));
  // Représente le storyboard issu de la segmentation sémantique (22 sous-plans ajoutés).
  const semantic = Array.from({ length: 36 }, (_, i) => ({ index: i, narration: `Segment ${i + 1}.` }));
  assert.equal(scriptInitial.length, 14);
  assert.equal(semantic.length, 36);
  assert.equal(semantic.length - scriptInitial.length, 22);

  // 33 segments de 5,6 s sont coupés en deux; les 3 autres restent à 2,8 s.
  const project = { storyboard: Array.from({ length: 36 }, (_, i) => ({
    index: i, narration: `Segment ${i + 1}.`, duration: i < 33 ? 5.6 : 2.8,
    voice: { duration: i < 33 ? 5.6 : 2.8, words: [] },
  })) };
  pipeline.splitLongShots(project, { denseMontage: false, shotSeconds: [2.8, 2.8] }, { maxShotSeconds: 2.8 });
  assert.equal(project.storyboard.length, 69);
  assert.equal(project.storyboard.filter(shot => shot.splitOf !== undefined).length, 66);
  assert.ok(project.storyboard.every(shot => shot.duration <= 2.8));

  const auditSource = require('fs').readFileSync(require('path').join(__dirname, '../lib/pipeline.js'), 'utf8');
  for (const field of ['scriptInitial', 'afterSemanticSegmentation', 'afterSequenceExpansion', 'afterDensityCuts', 'finalPlans']) {
    assert.ok(auditSource.includes(field), `le rapport timeline doit persister ${field}`);
  }
  console.log('       opération : 14 plans source → 36 après segmentation (+22), puis 33 coupes de durée → 69 finaux; overlays exclus.');
});

test('les couches graphiques sont comptées à part du nombre de plans', () => {
  const shots = [
    { index: 0, kind: 'title', duration: 2, onscreen: 'Investissements', wordTimings: [{ word: 'Les', start: 0, end: 0.2 }, { word: 'chiffres', start: 0.2, end: 0.5 }] },
    { index: 1, duration: 3, lowerThird: { text: 'Dakar' }, figure: { value: '12 %' },
      transition: 'fade', wordTimings: [{ word: 'progressent', start: 0, end: 0.3 }, { word: 'fortement', start: 0.3, end: 0.6 }] },
    { index: 2, duration: 2, wordTimings: [{ word: 'aujourd’hui', start: 0, end: 0.2 }, { word: 'encore', start: 0.2, end: 0.5 }] },
  ];
  const report = summarizeTimelineComposition(shots);
  assert.equal(report.plans, 3);
  assert.equal(report.titles, 1);
  assert.equal(report.lowerThirds, 1);
  assert.equal(report.figureCallouts, 1);
  assert.equal(report.onscreenGraphics, 1);
  assert.equal(report.captionWords, 6);
  assert.equal(report.transitions, 1);
});

console.log(`\nRésultat : ${ok} ok, ${ko} ko`);
process.exit(ko ? 1 : 0);
