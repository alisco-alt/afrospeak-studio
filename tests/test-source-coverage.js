'use strict';
const assert = require('assert');
const pipeline = require('../lib/pipeline');
let ok = 0, ko = 0;
function test(name, fn) {
  try { fn(); ok++; console.log('  ok  ' + name); }
  catch (error) { ko++; console.log('  KO  ' + name + ' — ' + error.message); }
}

test('une seule page officielle substantielle est acceptée mais explicitement non recoupée', () => {
  const c = pipeline.summarizeSourceCoverage([{
    title: 'Statistiques nationales', publisher: 'Office National de la Statistique',
    link: 'https://www.stat.gouv.ci/publication', textStatus: 'body_extracted',
  }], { articlePagesAttempted: 1, articlePagesDownloaded: 1 }, 2);
  assert.equal(c.status, 'single_official_source_not_cross_checked');
  assert.equal(c.articlesFound, 1);
  assert.equal(c.articlePagesDownloaded, 1);
  assert.equal(c.substantialBodiesExtracted, 1);
  assert.equal(c.factsActuallyCrossChecked, 0);
  assert.equal(c.crossCheckClaimAllowed, false);
  assert.match(c.limitation, /source substantielle/);
});

test('plusieurs éditeurs ne sont pas présentés comme des faits vérifiés', () => {
  const c = pipeline.summarizeSourceCoverage([
    { publisher: 'Journal A', link: 'https://a.example/news/1', textStatus: 'body_extracted' },
    { publisher: 'Journal B', link: 'https://b.example/news/2', textStatus: 'body_extracted' },
    { publisher: 'Journal A', link: 'https://a.example/news/3', textStatus: 'rss_summary' },
  ], { articlePagesAttempted: 3, articlePagesDownloaded: 2 }, 2);
  assert.equal(c.articlesFound, 3);
  assert.equal(c.articlePagesDownloaded, 2);
  assert.equal(c.substantialBodiesExtracted, 2);
  assert.equal(c.distinctPublishers, 2);
  assert.equal(c.distinctPublishersWithSubstantialBody, 2);
  assert.equal(c.status, 'multiple_sources_facts_not_cross_checked');
  assert.equal(c.readingCoverageThresholdMet, true);
  assert.equal(c.factsActuallyCrossChecked, 0);
  assert.equal(c.factCrossCheckStatus, 'not_performed');
  assert.equal(c.crossCheckClaimAllowed, false);
});

test('le mode strict bloque les corps éditoriaux insuffisants et accepte plusieurs éditeurs ou une primaire officielle', () => {
  const insufficient = pipeline.summarizeSourceCoverage([
    { publisher: 'Presse Exemple', link: 'https://presse.example/a', textStatus: 'rss_summary' },
  ], { articlePagesDownloaded: 0 }, 2);
  assert.equal(pipeline.admissionCouvertureSource(insufficient, true).ok, false);
  assert.match(pipeline.admissionCouvertureSource(insufficient, true).reason, /0\/2 éditeurs/);
  assert.equal(pipeline.admissionCouvertureSource(insufficient, false).ok, true);
  const official = pipeline.summarizeSourceCoverage([{
    publisher: 'Ministère des Finances', link: 'https://finances.gouv.ci/data', textStatus: 'body_extracted',
  }], {}, 2);
  assert.equal(pipeline.admissionCouvertureSource(official, true).ok, true);
  const covered = pipeline.summarizeSourceCoverage([
    { publisher: 'Journal A', link: 'https://a.example/a', textStatus: 'body_extracted' },
    { publisher: 'Journal B', link: 'https://b.example/b', textStatus: 'body_extracted' },
  ], {}, 2);
  assert.equal(pipeline.admissionCouvertureSource(covered, true).ok, true);
});

test('un teaser RSS et une source éditoriale unique restent insuffisants', () => {
  const c = pipeline.summarizeSourceCoverage([
    { publisher: 'Presse Exemple', link: 'https://presse.example/a', textStatus: 'rss_summary' },
  ], { articlePagesAttempted: 1, articlePagesDownloaded: 0 }, 2);
  assert.equal(c.status, 'insufficient_reading_coverage');
  assert.equal(c.substantialBodiesExtracted, 0);
  assert.equal(c.distinctPublishersWithSubstantialBody, 0);
  assert.equal(c.articlePagesDownloaded, 0);
  assert.equal(c.factsActuallyCrossChecked, 0);
});

console.log(`\nRésultat : ${ok} ok, ${ko} ko`);
process.exit(ko ? 1 : 0);
