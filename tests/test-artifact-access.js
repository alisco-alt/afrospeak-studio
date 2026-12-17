'use strict';
// Integration checks against the real Express output/cache/media-file gates.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const util = require('../lib/util');
const db = require('../lib/db');
const pipeline = require('../lib/pipeline');
const auth = require('../lib/auth');
const strictMedia = require('../lib/verifiedMedia');
const rows = [];
const projects = new Map();

// Keep the production route stack, but supply deterministic local identities/data.
auth.required = (req, _res, next) => { req.user = { id: req.headers['x-test-user'] || '' }; next(); };
db.listVideos = async userId => rows.filter(row => row.user_id === userId);
db.getVideo = async id => rows.find(row => row.id === id) || null;
pipeline.loadProject = id => projects.get(id) || null;
const { app } = require('../server');

let ok = 0, ko = 0;
async function test(name, fn) {
  try { await fn(); ok++; console.log(`  ✓ ${name}`); }
  catch (error) { ko++; console.error(`  ✗ ${name}: ${error.stack || error}`); }
}

(async () => {
  const suffix = `it-${process.pid}`;
  const out = [
    path.join(util.DIRS.output, `${suffix}-owner.mp4`),
    path.join(util.DIRS.output, `${suffix}-other.mp4`),
  ];
  const cache = path.join(util.DIRS.cache, `${suffix}.jpg`);
  let server;
  try {
    fs.mkdirSync(util.DIRS.output, { recursive: true });
    fs.mkdirSync(util.DIRS.cache, { recursive: true });
    out.forEach((file, i) => fs.writeFileSync(file, `video-${i}`));
    fs.writeFileSync(cache, 'preview');
    rows.push(
      { id: 'owner-project', user_id: 'owner', video_url: `/output/${path.basename(out[0])}` },
      { id: 'other-project', user_id: 'other', video_url: `/output/${path.basename(out[1])}` },
      { id: 'review-project', user_id: 'owner', video_url: null },
    );
    const reviewProject = { id: 'review-project', status: 'awaiting_review', progress: 0.62,
      workDir: path.join(util.DIRS.work, `review-project-${suffix}`),
      brief: { topic: 'Cacao ivoirien', visionModel: 'auto', visionProvider: 'auto' },
      storyboard: [{ index: 0, narration: 'La récolte du cacao.', asset: { file: out[0], sourceIn: 0, sourceOut: 4 } }] };
    fs.mkdirSync(reviewProject.workDir, { recursive: true });
    projects.set('review-project', reviewProject);
    projects.set('owner-project', { id: 'owner-project', storyboard: [{ asset: { file: cache } }] });
    projects.set('other-project', { id: 'other-project', storyboard: [] });
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = async (url, user) => fetch(base + url, { headers: { 'x-test-user': user } });

    await test('output: le propriétaire du projet peut lire sa vidéo', async () => {
      const response = await get(`/output/${path.basename(out[0])}`, 'owner');
      assert.equal(response.status, 200);
      assert.equal(await response.text(), 'video-0');
    });
    await test('output: une session d’un autre utilisateur ne donne pas accès au fichier', async () => {
      const response = await get(`/output/${path.basename(out[0])}`, 'other');
      assert.equal(response.status, 404);
    });
    await test('cache et aperçus: l’accès suit la référence dans le projet propriétaire', async () => {
      const allowed = await get(`/cache/${path.basename(cache)}`, 'owner');
      assert.equal(allowed.status, 200);
      assert.equal(await allowed.text(), 'preview');
      const denied = await get(`/cache/${path.basename(cache)}`, 'other');
      assert.equal(denied.status, 404);
    });
    await test('api/media/file: un média output n’est pas partageable entre propriétaires', async () => {
      const query = `/api/media/file?p=${encodeURIComponent(out[0])}`;
      assert.equal((await get(query, 'owner')).status, 200);
      assert.equal((await get(query, 'other')).status, 404);
    });
    await test('awaiting_review est visible et une approbation directe sans preuve est refusée', async () => {
      const status = await get('/api/projects/review-project', 'owner');
      assert.equal(status.status, 200);
      const data = await status.json();
      assert.equal(data.project.status, 'awaiting_review');
      const approval = await fetch(base + '/api/projects/review-project/approve', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-test-user': 'owner' }, body: '{}',
      });
      assert.equal(approval.status, 409);
      assert.match((await approval.json()).error, /MATCH manquante ou périmée/);
    });
    await test('la route de revérification ne cible que le plan demandé et conserve awaiting_review', async () => {
      const original = strictMedia.verifyStoryboard;
      let checked = null;
      strictMedia.verifyStoryboard = async shots => {
        checked = shots.map(shot => shot.index);
        return { ok: false, failures: [{ plan: 1, reason: 'frame encore partiellement pertinente',
          verdict: 'PARTIAL', status: 'partial_match', needsHumanReview: true,
          framesExamined: [{ index: 1, seconds: 1, verdict: 'PARTIAL', imageFile: '' }] }], plans: [] };
      };
      try {
        const response = await fetch(base + '/api/projects/review-project/storyboard/0/verify', {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-test-user': 'owner' }, body: '{}',
        });
        assert.equal(response.status, 200);
        const result = await response.json();
        assert.equal(result.matched, false);
        assert.deepEqual(checked, [0]);
        assert.equal(reviewProject.status, 'awaiting_review');
        assert.equal(reviewProject.mediaVerification.failures[0].reason, 'frame encore partiellement pertinente');
      } finally { strictMedia.verifyStoryboard = original; }
    });
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    for (const file of [...out, cache]) fs.rmSync(file, { force: true });
    fs.rmSync(path.join(util.DIRS.work, `review-project-${suffix}`), { recursive: true, force: true });
  }
  console.log(`\nRésultat : ${ok} ok, ${ko} ko`);
  process.exitCode = ko ? 1 : 0;
})().catch(error => { console.error(error); process.exitCode = 1; });
