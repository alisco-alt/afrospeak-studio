'use strict';
const assert = require('node:assert/strict');
const { BANKS, parseArgs, redactUrl, candidateRecord, statusFor, main } = require('../scripts/bench-media-banks');
let ok = 0, ko = 0;
async function test(name, fn) {
  try { await fn(); ok++; console.log(`  ✓ ${name}`); }
  catch (error) { ko++; console.error(`  ✗ ${name}: ${error.stack || error}`); }
}
(async () => {
  await test('le banc ne référence que les banques déjà présentes dans le studio', () => {
    assert.deepEqual(BANKS, ['pressPhotos', 'pexels', 'pixabay', 'unsplash', 'openverse', 'wikimedia',
      'wikimediaVideo', 'archive', 'nasa', 'duckduckgo', 'bing', 'gdelt', 'dailymotion', 'youtube']);
  });
  await test('le mode live est explicite et les options valident le type de média', () => {
    assert.equal(parseArgs(['--query', 'cacao']).live, false);
    assert.throws(() => parseArgs(['--live', '--bank', 'new-provider']), /Banque inconnue/);
    assert.throws(() => parseArgs(['--format', 'audio']), /--format/);
  });
  await test('le rapport masque les clés d’API dans les URL', () => {
    const url = redactUrl('https://api.example.test/search?key=secret-value&page=2');
    assert.match(url, /key=%5BREDACTED%5D/);
    assert.doesNotMatch(url, /secret-value/);
  });
  await test('HTTP 200 sans candidats est explicitement un résultat vide, pas un succès média', () => {
    assert.equal(statusFor({ candidates: [], httpRequests: [{ status: 200 }] }), 'http_success_no_media_candidates');
    assert.equal(statusFor({ candidates: [], httpRequests: [{ status: 401 }] }), 'http_error_no_candidates');
    assert.equal(statusFor({ candidates: [], httpRequests: [{ status: 200 }, { status: 503 }] }), 'mixed_http_responses_no_candidates');
    assert.equal(statusFor({ candidates: [{}], httpRequests: [{ status: 200 }] }), 'candidates_returned_not_yet_verified');
  });
  await test('la présence de licence ne vaut pas validation des droits ou de la sémantique', () => {
    const record = candidateRecord({ provider: 'Wikimedia Commons', kind: 'image', title: 'Cocoa harvest',
      url: 'https://media.example/cocoa.jpg', pageUrl: 'https://commons.wikimedia.org/wiki/File:Cocoa',
      license: 'CC BY 4.0', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/' },
    'cocoa harvest Côte d’Ivoire', 'wikimedia', () => 0.8);
    assert.equal(record.semanticReview, 'pending_human_review');
    assert.equal(record.editorialClassification, 'pending_human_classification');
    assert.equal(record.rightsStatus, 'metadata_present_check_terms');
    assert.equal(record.lexicalRelevance, 0.8);
  });
  await test('le mode aperçu énumère les banques sans lancer de recherche', async () => {
    const oldWrite = process.stdout.write;
    let output = '';
    process.stdout.write = chunk => { output += String(chunk); return true; };
    try {
      const result = await main(['--bank', 'openverse']);
      assert.equal(result.dryRun, true);
      assert.deepEqual(result.banks, ['openverse']);
      assert.match(output, /aucune banque n'est contactée/i);
    } finally { process.stdout.write = oldWrite; }
  });
  console.log(`\nRésultat : ${ok} ok, ${ko} ko`);
  process.exitCode = ko ? 1 : 0;
})().catch(error => { console.error(error); process.exitCode = 1; });
