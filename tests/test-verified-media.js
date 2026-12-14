'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const verified = require('../lib/verifiedMedia');

let ok = 0, ko = 0;
async function test(name, fn) {
  try { await fn(); ok++; console.log(`  ✓ ${name}`); }
  catch (error) { ko++; console.error(`  ✗ ${name}: ${error.stack || error}`); }
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verified-media-'));
  try {
    const image = path.join(dir, 'real-fixture.png');
    // 1×1 valid PNG fixture, local-only: no source or vision network calls.
    fs.writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2sAAAAASUVORK5CYII=', 'base64'));
    const narration = 'Les cabosses de cacao mûrissent sur les troncs des cacaoyers.';
    const asset = {
      file: image, title: 'Cocoa pods on tree', provider: 'Offline fixture',
      url: 'https://fixture.invalid/media.png', pageUrl: 'https://fixture.invalid/source',
      author: 'Fixture author', license: 'CC BY 4.0', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
      fixtureOnly: true,
    };
    const fixtures = [{ narration, asset, verdict: 'MATCH' }];

    await test('normalisation des métadonnées historiques compacte bien les espaces', () => {
      assert.equal(require('../lib/localProduction').clean(' Auteur\n\t et titre '), 'Auteur et titre');
    });

    await test('classificateur typé couvre médias éditoriaux et illustrations', () => {
      const classify = verified.classifyMedia;
      assert.equal(classify({ kind: 'video' }, { hasVideo: true }), 'documentary_video');
      assert.equal(classify({ provider: 'Internet Archive', kind: 'video' }, { hasVideo: true }), 'archival_video');
      assert.equal(classify({ kind: 'image' }, { isImage: true }), 'photograph');
      assert.equal(classify({ mediaCategory: 'carte géographique' }), 'map');
      assert.equal(classify({ mediaCategory: 'graphique' }), 'graphic');
      assert.equal(classify({ mediaCategory: 'infographie' }), 'infographic');
      assert.equal(classify({ mediaCategory: 'animation explicative' }), 'explanatory_animation');
      assert.equal(classify({ mediaCategory: 'illustration générée' }), 'generated_illustration');
    });

    await test('direction cacao sépare production, récolte, export, port et cours mondiaux', () => {
      const cases = [
        ['Les producteurs de cacao en Côte d’Ivoire travaillent dans les plantations.', 'cocoa_farming'],
        ['La récolte des cabosses de cacao commence en octobre.', 'cocoa_harvest'],
        ['Les exportations de cacao ivoirien progressent.', 'cocoa_export'],
        ['Le port d’Abidjan accueille les navires et conteneurs.', 'commercial_port_operations'],
        ['Les cours mondiaux du cacao évoluent cette semaine.', 'global_commodity_prices'],
      ];
      for (const [text, expected] of cases) assert.equal(verified.visualSearchPlan(text).sequenceType, expected, text);
      const farming = verified.visualSearchPlan(cases[0][0]);
      assert(!farming.searchQueries.some(query => /port|navire|conteneur/i.test(query)));
    });

    await test('direction visuelle raisonnée respecte le schéma et génère une requête par séquence', async () => {
      let used = 0;
      const plan = await verified.visualSearchPlanWithModel(
        'La Côte d’Ivoire est un acteur important du marché mondial du cacao.', 'Cacao ivoirien', {
          planner: async () => { used++; return { model: 'local-reasoner', data: {
            subjectType: 'general_fact', primarySubject: 'Filière cacao ivoirienne', entities: ['Côte d’Ivoire'], locations: ['Côte d’Ivoire'],
            sequences: [
              { index: 1, visual: 'Plantations de cacao et cabosses sur les arbres', searchQuery: 'plantations cacao Côte d’Ivoire cabosses', alternateQueries: ['plantations cacao Côte d’Ivoire cabosses archive sequence', 'plantations cacao Côte d’Ivoire cabosses documentary footage'], evidenceType: 'documentary_broll', temporalContext: 'générique', geography: 'Côte d’Ivoire', reason: 'montre la production agricole mentionnée' },
              { index: 2, visual: 'Producteurs ouvrant des cabosses et récoltant les fèves', searchQuery: 'producteurs récolte cabosses cacao Côte d’Ivoire', alternateQueries: ['producteurs récolte cabosses cacao Côte d’Ivoire archive sequence', 'producteurs récolte cabosses cacao Côte d’Ivoire documentary footage'], evidenceType: 'documentary_broll', temporalContext: 'générique', geography: 'Côte d’Ivoire', reason: 'illustre la récolte sans prétendre prouver un chiffre' },
              { index: 3, visual: 'Transformation des fèves dans une usine', searchQuery: 'usine transformation fèves cacao Côte d’Ivoire', alternateQueries: ['usine transformation fèves cacao Côte d’Ivoire archive sequence', 'usine transformation fèves cacao Côte d’Ivoire documentary footage'], evidenceType: 'documentary_broll', temporalContext: 'générique', geography: 'Côte d’Ivoire', reason: 'montre la transformation de la filière' },
              { index: 4, visual: 'Chargement de sacs et conteneurs pour exportation', searchQuery: 'export cacao conteneurs port Côte d’Ivoire', alternateQueries: ['export cacao conteneurs port Côte d’Ivoire archive sequence', 'export cacao conteneurs port Côte d’Ivoire documentary footage'], evidenceType: 'documentary_broll', temporalContext: 'générique', geography: 'Côte d’Ivoire', reason: 'illustre les échanges internationaux' },
              { index: 5, visual: 'Graphique sourcé des cours mondiaux du cacao', searchQuery: 'cours mondiaux cacao données marché', alternateQueries: ['cours mondiaux cacao données marché archive sequence', 'cours mondiaux cacao données marché documentary footage'], evidenceType: 'illustrative_data', temporalContext: 'données datées', geography: '', reason: 'représente le marché mondial sans inventer de valeur' },
            ],
          } }; },
        });
      assert.equal(used, 1);
      assert.equal(plan.planner, 'configured-reasoning-model');
      assert.equal(plan.model, 'local-reasoner');
      assert.equal(plan.sequences.length, 5);
      assert(plan.sequences.every(sequence => plan.searchQueries.includes(sequence.searchQuery)));
      assert(plan.searchQueries.length > plan.sequences.length);
      assert(plan.searchQueries.includes(plan.sequences[0].alternateQueries[0]));
      assert.equal(plan.sequences[4].evidenceType, 'illustrative_data');
    });

    await test('direction visuelle persistée est réutilisée seulement si narration et sujet n’ont pas changé', async () => {
      let calls = 0;
      const planner = async () => { calls++; return { model: 'local-reasoner', data: {
        subjectType: 'general_fact', primarySubject: 'Port d’Abidjan', entities: [], locations: ['Abidjan'],
        sequences: [
          { index: 1, visual: 'navires au terminal du port d’Abidjan', searchQuery: 'navires terminal port Abidjan',
            alternateQueries: ['port Abidjan porte-conteneurs', 'Abidjan harbour vessel documentary'],
            evidenceType: 'documentary_broll', temporalContext: 'générique', geography: 'Abidjan', reason: 'montre les navires mentionnés' },
          { index: 2, visual: 'grues déplaçant des conteneurs au quai', searchQuery: 'grues conteneurs quai port Abidjan',
            alternateQueries: ['Abidjan port container cranes', 'chargement conteneurs port ivoirien'],
            evidenceType: 'documentary_broll', temporalContext: 'générique', geography: 'Abidjan', reason: 'montre l’activité des quais' },
        ],
      } }; };
      const first = await verified.visualSearchPlanWithModel('Les navires arrivent au port d’Abidjan.', 'Port cacao', { planner });
      const second = await verified.visualSearchPlanWithModel('Les navires arrivent au port d’Abidjan.', 'Port cacao', { planner, cachedPlan: first });
      assert.equal(calls, 1);
      assert.equal(second.reused, true);
      assert.deepEqual(second.searchQueries, first.searchQueries);
      const changed = await verified.visualSearchPlanWithModel('Les navires arrivent au port de San Pedro.', 'Port cacao', { planner, cachedPlan: first });
      assert.equal(calls, 2);
      assert.equal(changed.reused, false);
      assert.notEqual(changed.inputSha256, first.inputSha256);
    });

    await test('direction visuelle invalide revient explicitement à l’heuristique', async () => {
      const fallback = await verified.visualSearchPlanWithModel('Récolte de cacao en Côte d’Ivoire.', '', {
        planner: async () => ({ data: { subjectType: 'unknown', sequences: [] } }),
      });
      assert.equal(fallback.planner, 'heuristic-fallback');
      assert.match(fallback.fallbackReason, /Schéma direction visuelle invalide/);
    });

    await test('la recherche par défaut n’inclut aucun fournisseur payant', () => {
      assert.equal(require('../lib/media').defaultProviders().includes('shutterstock'), false);
    });

    await test('verdicts stricts distinguent conformité, partiel, hors-sujet et revue humaine', () => {
      for (const token of ['MATCH', 'PARTIAL', 'NO_MATCH', 'UNCERTAIN', 'HUMAN_REVIEW']) {
        assert.deepEqual(verified.normalizeVerdict(token), { verdict: token, reason: '' });
      }
      for (const invalid of ['', 'match', 'MATCH.', 'MATCH because it looks relevant', 'ERROR', null]) {
        assert.equal(verified.normalizeVerdict(invalid).verdict, null, String(invalid));
      }
    });

    await test('erreur modèle, token inconnu et NO_MATCH échouent fermés', async () => {
      const extract = async file => ({ file, seconds: 0, info: { hasVideo: true, isImage: true, duration: 0 } });
      const productionAsset = { ...asset, fixtureOnly: false };
      for (const [verifier, expected] of [
        [async () => 'NO_MATCH', 'NO_MATCH'],
        [async () => 'MATCH: confiance 99%', 'HUMAN_REVIEW'],
        [async () => { throw new Error('vision unavailable'); }, 'ERROR'],
      ]) {
        const result = await verified.verifyAsset({ narration, asset: productionAsset, verifier, extract });
        assert.equal(result.ok, false);
        assert.equal(result.verdict, expected);
      }
    });

    await test('signature narration-led et offline fixture ne touchent jamais au réseau', async () => {
      let searched = 0, downloaded = 0, visionCalled = 0;
      const result = await verified.acquireForNarration({
        narration, offline: true, fixtures, seconds: 5,
        adapters: {
          search: async () => { searched++; throw new Error('network forbidden'); },
          download: async () => { downloaded++; throw new Error('network forbidden'); },
          verify: async () => { visionCalled++; throw new Error('fixture should replace vision'); },
          extract: async file => ({ file, seconds: 0, info: { hasVideo: true, isImage: true, duration: 0 } }),
        },
      });
      assert.equal(result.asset.visualVerification.verdict, 'MATCH');
      assert.equal(result.asset.visualVerification.mode, 'fixture');
      assert.equal(result.credit.narration, narration);
      assert.equal(result.credit.pageUrl, asset.pageUrl);
      assert.equal(result.credit.secondsUsed, 5);
      assert.equal(searched + downloaded + visionCalled, 0);
      const mismatch = await verified.acquireForNarration({
        narration, offline: true, fixtures: [{ narration, asset, verdict: 'NO_MATCH' }],
        adapters: {
          search: async () => { throw new Error('must not search'); },
          extract: async file => ({ file, seconds: 0, info: { hasVideo: true, isImage: true, duration: 0 } }),
        },
      });
      assert.equal(mismatch.asset, null);
      assert.equal(mismatch.audit[0].verdict, 'NO_MATCH');
    });

    await test('vidéo multi-images examine tout le contexte et classe un frame atypique en partiel à revoir', async () => {
      const videoAsset = { ...asset, fixtureOnly: false, kind: 'video' };
      const points = [], checks = [];
      const extract = async (file, at) => {
        points.push(at);
        return { file: image, seconds: at, info: { hasVideo: true, isImage: false, duration: 12 } };
      };
      const good = await verified.verifyAsset({ narration, asset: videoAsset, seconds: 8, extract,
        verifier: async ({ frameIndex }) => { checks.push(frameIndex); return 'MATCH'; } });
      assert.equal(good.ok, true);
      assert.equal(good.framesExamined.length, 4);
      assert(good.framesExamined.every(frame => frame.seconds >= good.asset.sourceIn && frame.seconds <= good.asset.sourceOut),
        'chaque preuve doit rester dans la plage source montée');
      assert.equal(good.asset.sourceOut - good.asset.sourceIn, 8);
      assert.equal(good.asset.mediaCategory, 'documentary_video');
      assert.equal(good.confidence, 1);
      const uncertain = await verified.verifyAsset({ narration, asset: videoAsset, seconds: 8, extract,
        verifier: async ({ frameIndex }) => frameIndex === 2 ? 'NO_MATCH' : 'MATCH' });
      assert.equal(uncertain.ok, false);
      assert.equal(uncertain.confidence, 0.75);
      assert.equal(uncertain.verdict, 'PARTIAL');
      assert.equal(uncertain.status, 'partial_match');
      assert.equal(uncertain.needsHumanReview, true);
      assert.equal(uncertain.framesExamined.length, 4);
      assert.equal(new Set(points).size >= 4, true);
    });

    await test('verifyAsset transmet exactement quatre images ensemble et associe leur verdict par index', async () => {
      const videoAsset = { ...asset, fixtureOnly: false, kind: 'video',
        info: { hasVideo: true, isImage: false, duration: 12, width: 1280, height: 720 } };
      const calls = { batch: 0, single: 0 }, framePaths = [];
      const extract = async (file, at, outputPath) => {
        const target = outputPath || path.join(dir, `sample-${framePaths.length}.jpg`);
        fs.writeFileSync(target, Buffer.from(`frame-${framePaths.length}-${at}`));
        framePaths.push(target);
        return { file: target, seconds: at, info: { hasVideo: true, isImage: false, duration: 12 } };
      };
      const verifier = async () => { calls.single++; return 'MATCH'; };
      verifier.verifyFrames = async ({ frames }) => {
        calls.batch++;
        assert.equal(frames.length, 4);
        assert.deepEqual(frames.map(frame => frame.index), [1, 2, 3, 4]);
        assert.deepEqual(frames.map(frame => frame.framePath), framePaths);
        return { batched: true, provider: 'test', model: 'batch', results: [
          { index: 1, verdict: 'MATCH', reason: 'first' }, { index: 2, verdict: 'MATCH', reason: 'second' },
          { index: 3, verdict: 'MATCH', reason: 'third' }, { index: 4, verdict: 'MATCH', reason: 'fourth' },
        ] };
      };
      const result = await verified.verifyAsset({ narration, asset: videoAsset, seconds: 8, extract, verifier });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.deepEqual(result.framesExamined.map(frame => frame.reason), ['first', 'second', 'third', 'fourth']);
      assert(result.framesExamined.every(frame => frame.batch === true));
      assert.equal(calls.batch, 1);
      assert.equal(calls.single, 0);
    });

    await test('verifyAsset refuse une réponse groupée mal indexée au lieu de la traiter comme MATCH global', async () => {
      const videoAsset = { ...asset, fixtureOnly: false, kind: 'video' };
      const verifier = async () => 'MATCH';
      verifier.verifyFrames = async () => ({ results: [1, 2, 3, 3].map(index => ({ index, verdict: 'MATCH', reason: 'same' })) });
      const result = await verified.verifyAsset({ narration, asset: videoAsset, seconds: 8,
        extract: async (file, at, outputPath) => {
          const target = outputPath || image; fs.writeFileSync(target, 'frame-' + at);
          return { file: target, seconds: at, info: { hasVideo: true, isImage: false, duration: 12 } };
        }, verifier });
      assert.equal(result.ok, false);
      assert.equal(result.verdict, 'ERROR');
      assert.match(result.reason, /incomplète ou ambiguë/);
    });

    await test('même une plage vidéo courte est contrôlée sur plusieurs frames dans ses bornes', async () => {
      const short = { ...asset, fixtureOnly: false, kind: 'video',
        info: { hasVideo: true, isImage: false, duration: 2, width: 640, height: 360 } };
      const sampled = [];
      const result = await verified.verifyAsset({ narration: 'Une courte séquence de récolte.', asset: short, seconds: 2,
        extract: async (file, at) => { sampled.push(at); return { file, seconds: at, info: short.info }; },
        verifier: async () => 'MATCH' });
      assert.equal(result.ok, true);
      assert.equal(result.framesExamined.length, 4);
      assert(result.framesExamined.every(frame => frame.seconds >= result.asset.sourceIn && frame.seconds <= result.asset.sourceOut));
    });

    await test('plage vérifiée est plafonnée à la durée réellement montée et pas au reste du fichier', async () => {
      const clip = { ...asset, fixtureOnly: false, kind: 'video', sourceIn: 2, sourceOut: 15,
        info: { hasVideo: true, isImage: false, duration: 20, width: 1280, height: 720 } };
      const sampleTimes = [];
      const result = await verified.verifyAsset({ narration, asset: clip, seconds: 4,
        extract: async (file, at) => { sampleTimes.push(at); return { file: image, seconds: at, info: clip.info }; },
        verifier: async () => 'MATCH' });
      assert.equal(result.ok, true);
      assert.equal(result.asset.sourceIn, 2);
      assert.equal(result.asset.sourceOut, 6);
      assert.equal(result.framesExamined.length, 4);
      assert(sampleTimes.every(time => time >= 2 && time <= 6));
    });

    await test('preuve visuelle lie le média, le plan et la plage source exacte', async () => {
      const productionAsset = { ...asset, fixtureOnly: false };
      const direction = verified.visualSearchPlan(narration, 'cacao');
      const result = await verified.verifyAsset({ narration, asset: productionAsset, visualPlan: direction,
        seconds: 4, extract: async file => ({ file, seconds: 0, info: { hasVideo: true, isImage: true, duration: 0 } }),
        verifier: async () => 'MATCH' });
      assert.equal(result.ok, true);
      assert.equal(result.asset.visualVerification.visualPlanSha256.length, 64);
      assert.equal(verified.proofIsCurrent(result.asset.visualVerification, narration, image, 'auto', 'auto', direction, 0, 0), true);
      assert.equal(verified.proofIsCurrent(result.asset.visualVerification, narration, image, 'auto', 'auto', { ...direction, action: 'autre contexte' }, 0, 0), false);
      assert.equal(verified.proofIsCurrent(result.asset.visualVerification, narration, image, 'auto', 'auto', direction, 1, 0), false);
    });

    await test('carte explicative sourcée est typée sans emprunter les métadonnées d’une vidéo', async () => {
      const map = { file: image, mediaCategory: 'map', illustrativeOnly: true, factSource: 'Source: données publiques', provider: 'AfroSpeak graphics' };
      const accepted = await verified.verifyAsset({ narration: 'La carte situe Abidjan.', asset: map,
        extract: async file => ({ file, seconds: 0, info: { hasVideo: true, isImage: true, duration: 0 } }),
        verifier: async () => 'MATCH' });
      assert.equal(accepted.ok, true);
      assert.equal(accepted.asset.mediaCategory, 'map');
      const generated = await verified.verifyAsset({ narration, asset: { ...asset, generated: true, fixtureOnly: false },
        extract: async file => ({ file, seconds: 0, info: { hasVideo: true, isImage: true, duration: 0 } }), verifier: async () => 'MATCH' });
      assert.equal(generated.ok, false);
      assert.match(generated.reason, /IA\/fond\/fixture/);
      const mislabeled = await verified.verifyAsset({ narration, asset: { ...asset, fixtureOnly: false, provider: 'AI generated illustration' },
        extract: async file => ({ file, seconds: 0, info: { hasVideo: true, isImage: true, duration: 0 } }), verifier: async () => 'MATCH' });
      assert.equal(mislabeled.ok, false);
      assert.match(mislabeled.reason, /IA\/fond\/fixture/);
    });

    await test('CLI --offline consomme le fixture local sans appeler modèle/source', async () => {
      const fixturesFile = path.join(dir, 'offline-fixtures.json');
      fs.writeFileSync(fixturesFile, JSON.stringify({ plans: [{
        narration, verdict: 'MATCH', frameFile: path.basename(image), seconds: 5,
        asset: { ...asset, file: path.basename(image) },
      }] }));
      const child = require('child_process').spawnSync(process.execPath,
        [path.join(__dirname, '../index.js'), '--offline', '--offline-fixtures', fixturesFile],
        { encoding: 'utf8', timeout: 15000 });
      assert.equal(child.status, 0, child.stderr);
      assert.match(child.stdout, /MATCH/);
      assert.match(child.stdout, /aucun réseau ni modèle appelé/);
    });

    await test('recherche structurée interroge plusieurs angles et rejette chaque candidat hors sujet', async () => {
      const inputs = [];
      const candidate = { ...asset, kind: 'video', fixtureOnly: false };
      const result = await verified.acquireForNarration({
        narration, topic: 'Port d’Abidjan et exportations de cacao', seconds: 4, useReasoning: false, adapters: {
          search: async text => { inputs.push(text); return [candidate]; },
          download: async value => ({ ...value }),
          extract: async file => ({ file, seconds: 0, info: { hasVideo: true, isImage: false, duration: 8 } }),
          verify: async () => 'NO_MATCH',
        },
      });
      const plan = verified.visualSearchPlan(narration, 'Port d’Abidjan et exportations de cacao');
      assert.deepEqual(inputs, plan.searchQueries.slice(0, 5));
      assert(inputs.length > 1);
      assert.equal(result.asset, null);
      assert.equal(result.audit.length, 1);
      assert.equal(result.visualPlan.sequenceType, 'commercial_port_operations');
      assert.equal(result.audit[0].verdict, 'NO_MATCH');
    });

    await test('acquisition utilise directement les requêtes du plan raisonné', async () => {
      const requested = [];
      const directionPlanner = async () => ({ data: { subjectType: 'general_fact', primarySubject: 'cacao ivoirien',
        sequences: [
          { index: 1, visual: 'plantations de cacao avec cabosses visibles', searchQuery: 'plantations cacao cabosses Côte d’Ivoire', alternateQueries: ['plantations cacao cabosses Côte d’Ivoire archive sequence', 'plantations cacao cabosses Côte d’Ivoire documentary footage'], evidenceType: 'documentary_broll', temporalContext: 'générique', geography: 'Côte d’Ivoire', reason: 'production décrite' },
          { index: 2, visual: 'producteurs récoltant et ouvrant les cabosses', searchQuery: 'producteurs récolte cabosses cacao Côte d’Ivoire', alternateQueries: ['producteurs récolte cabosses cacao Côte d’Ivoire archive sequence', 'producteurs récolte cabosses cacao Côte d’Ivoire documentary footage'], evidenceType: 'documentary_broll', temporalContext: 'générique', geography: 'Côte d’Ivoire', reason: 'action de récolte' },
        ] } });
      const result = await verified.acquireForNarration({ narration: 'La filière cacao ivoirienne progresse.',
        directionPlanner, seconds: 4, adapters: { search: async query => { requested.push(query); return []; } } });
      assert.equal(result.asset, null);
      assert.equal(result.visualPlan.planner, 'configured-reasoning-model');
      assert.deepEqual(requested, result.visualPlan.searchQueries);
    });

    await test('acquisition examine plusieurs vidéos, les classe avant les photos et choisit le meilleur', async () => {
      const downloaded = [], searched = [];
      const candidates = [
        { ...asset, kind: 'image', id: 'still', fixtureOnly: false },
        { ...asset, file: undefined, fixtureOnly: false, kind: 'video', id: 'clip-a', url: 'https://fixture.invalid/a.mp4', info: { duration: 5 }, _rel: .4 },
        { ...asset, file: undefined, fixtureOnly: false, kind: 'video', id: 'clip-b', url: 'https://fixture.invalid/b.mp4', info: { duration: 15 }, _rel: .9 },
      ];
      const result = await verified.acquireForNarration({ narration, seconds: 6, useReasoning: false, adapters: {
        search: async text => { searched.push(text); return candidates; },
        download: async candidate => {
          downloaded.push(candidate.id);
          const file = path.join(dir, `${candidate.id}.png`); fs.copyFileSync(image, file);
          return { ...candidate, file, info: candidate.info };
        },
        extract: async (file, at) => ({ file, seconds: at, info: { hasVideo: true, isImage: false, duration: 15, width: 1920, height: 1080 } }),
        verify: async () => 'MATCH',
      } });
      assert.deepEqual(searched, verified.visualSearchPlan(narration).searchQueries.slice(0, 4));
      assert.deepEqual(downloaded, ['clip-b', 'clip-a']);
      assert(result.asset, JSON.stringify(result.audit));
      assert.equal(result.asset.id, 'clip-b');
      assert.equal(result.asset.mediaCategory, 'documentary_video');
      assert.equal(result.audit.filter(row => row.verdict === 'MATCH').length, 2);
    });

    await test('une photographie est acceptée seulement avec intention fixe explicite', async () => {
      const photo = { ...asset, fixtureOnly: false, kind: 'image', info: { isImage: true, hasVideo: true, duration: 0 } };
      const extract = async file => ({ file, seconds: 0, info: photo.info });
      const denied = await verified.verifyStoryboard([{ narration, duration: 5, asset: photo }], { extract, verifier: async () => 'MATCH' });
      assert.equal(denied.ok, false);
      assert.match(denied.failures[0].reason, /intention éditoriale explicite/);
      const allowed = await verified.verifyStoryboard([{ narration, duration: 5, asset: photo, visualIntent: 'photograph' }], { extract, verifier: async () => 'MATCH' });
      assert.equal(allowed.ok, true);
      assert.equal(allowed.plans[0].media.category, 'photograph');
    });

    await test('fiche de direction visuelle produit sujet, contexte et requêtes alternatives portuaires', () => {
      const plan = verified.visualSearchPlan('Le port d’Abidjan joue un rôle majeur dans les exportations ivoiriennes de cacao.');
      assert.equal(plan.geography, 'Abidjan');
      assert.equal(plan.sequenceType, 'commercial_port_operations');
      assert.equal(plan.searchQueries.length >= 4, true);
      assert.match(plan.searchQueries.join(' | '), /navires commerciaux et conteneurs/);
      assert.match(plan.searchQueries.join(' | '), /chargement exportation/);
      assert(plan.mustHave.length >= 1);
    });

    await test('preuve réutilisée seulement si hash du média ET narration restent identiques', async () => {
      const photo = { ...asset, fixtureOnly: false, kind: 'image', info: { isImage: true, hasVideo: true, duration: 0 } };
      const shot = { index: 0, narration: 'La scène montre le port d’Abidjan.', duration: 4, asset: photo, visualIntent: 'photograph' };
      const extract = async file => ({ file, seconds: 0, info: photo.info });
      let calls = 0;
      const verify = async () => { calls++; return 'MATCH'; };
      const first = await verified.verifyStoryboard([shot], { extract, verifier: verify });
      assert.equal(first.ok, true);
      const second = await verified.verifyStoryboard([shot], { extract, verifier: verify });
      assert.equal(second.plans[0].proofReused, true);
      assert.equal(calls, 1);
      shot.narration = 'Les navires chargent les conteneurs du port.';
      const changedNarration = await verified.verifyStoryboard([shot], { extract, verifier: verify });
      assert.equal(changedNarration.ok, true);
      assert.equal(changedNarration.plans[0].proofReused, false);
      fs.appendFileSync(image, Buffer.from([1]));
      const changedFile = await verified.verifyStoryboard([shot], { extract, verifier: verify });
      assert.equal(changedFile.ok, true);
      assert.equal(changedFile.plans[0].proofReused, false);
      assert.equal(calls, 3);
    });

    await test('verifyStoryboard refuse un storyboard vide', async () => {
      const report = await verified.verifyStoryboard([]);
      assert.equal(report.ok, false);
      assert.equal(report.failures[0].reason, 'storyboard vide: aucun plan à vérifier');
    });

    await test('verifyStoryboard admet un MATCH et dresse chaque plan absent/NO_MATCH', async () => {
      const secondFile = path.join(dir, 'second.png'); fs.copyFileSync(image, secondFile);
      const shots = [
        { index: 0, narration, duration: 4, asset: { ...asset, fixtureOnly: false } },
        { index: 1, narration: 'Narration sans visuel.', duration: 3, asset: null },
        { index: 2, narration: 'Un port africain.', duration: 2, asset: { ...asset, file: secondFile, fixtureOnly: false } },
      ];
      const report = await verified.verifyStoryboard(shots, {
        verifier: async ({ narration: text }) => text === narration ? 'MATCH' : 'NO_MATCH',
        extract: async file => ({ file, seconds: 0, info: { hasVideo: true, isImage: true, duration: 0 } }),
      });
      assert.equal(report.ok, false);
      assert.equal(report.accepted, 1);
      assert.deepEqual(report.failures.map(row => row.plan), [2, 3]);
      assert.equal(shots[0].mediaCredit.secondsUsed, 4);
      assert.equal(shots[0].visualVerification.verdict, 'MATCH');
    });

    await test('crédits par plan incluent URL, auteur, licence et secondes utilisées', async () => {
      const record = await verified.verifyAsset({ narration, asset, offline: true, fixtures,
        extract: async file => ({ file, seconds: 0, info: { hasVideo: true, isImage: true, duration: 0 } }) });
      assert(record.ok);
      assert.deepEqual(Object.keys(record.credit).filter(k => ['url','pageUrl','author','license','secondsUsed'].includes(k)).sort(),
        ['author','license','pageUrl','secondsUsed','url']);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\nRésultat : ${ok} ok, ${ko} ko`);
  process.exitCode = ko ? 1 : 0;
})().catch(error => { console.error(error); process.exitCode = 1; });
