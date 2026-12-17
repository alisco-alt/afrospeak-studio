'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const migration = require('../scripts/audit-legacy-projects');
let ok = 0, ko = 0;
async function test(name, fn) {
  try { await fn(); ok++; console.log(`  ✓ ${name}`); }
  catch (error) { ko++; console.error(`  ✗ ${name}: ${error.stack || error}`); }
}
(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'afro-legacy-migration-'));
  const projectsDir = path.join(root, 'projects'), dbFile = path.join(root, 'db.json'), backupRoot = path.join(root, 'backups');
  fs.mkdirSync(projectsDir);
  const dbData = { users: [{ id: 'user-owner', email: 'owner@example.test', role: 'admin' },
    { id: 'user-other', email: 'other@example.test', role: 'user' }], videos: [
    { id: 'owned-project', user_id: 'user-other', topic: 'Already owned' },
    { id: 'orphan-project', user_id: 'deleted-user', topic: 'Owner unknown' },
  ], sessions: [], usage: [] };
  fs.writeFileSync(dbFile, JSON.stringify(dbData, null, 2));
  const originals = {
    'new-legacy.json': { id: 'new-legacy', topic: 'Unowned old file', createdAt: '2022-04-01T00:00:00.000Z', storyboard: [] },
    'owned-project.json': { id: 'owned-project', topic: 'Owned project', storyboard: [] },
    'orphan-project.json': { id: 'orphan-project', topic: 'Orphan', storyboard: [] },
  };
  for (const [name, data] of Object.entries(originals)) fs.writeFileSync(path.join(projectsDir, name), JSON.stringify(data));
  try {
    await test('inventaire sépare les fichiers non associés, propriétaires existants et références orphelines', () => {
      const rows = migration.inventory({ dbData, projectsDir });
      assert.deepEqual(rows.map(row => [row.id, row.ownership]).sort(), [
        ['new-legacy', 'unassociated'], ['orphan-project', 'orphaned-owner'], ['owned-project', 'owned'],
      ]);
    });
    await test('migration exige la sélection explicite et refuse toute réattribution', () => {
      assert.throws(() => migration.applyMigration({ dbFile, projectsDir, backupRoot,
        ownerId: 'user-owner', ownerEmail: 'owner@example.test', projectIds: ['owned-project'] }), /refusing to change or reassign/);
      assert.throws(() => migration.applyMigration({ dbFile, projectsDir, backupRoot,
        ownerId: 'user-other', ownerEmail: 'wrong@example.test', projectIds: ['new-legacy'] }), /do not match/);
      assert.equal(JSON.parse(fs.readFileSync(dbFile, 'utf8')).videos.length, 2);
    });
    await test('migration approuvée crée une sauvegarde récupérable et ne modifie aucun ancien JSON', () => {
      const result = migration.applyMigration({ dbFile, projectsDir, backupRoot,
        ownerId: 'user-owner', ownerEmail: 'owner@example.test', projectIds: ['new-legacy'] });
      const after = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
      assert.equal(after.videos[0].user_id, 'user-owner');
      assert.equal(after.videos[0].id, 'new-legacy');
      assert.equal(after.videos[0].created_at, originals['new-legacy.json'].createdAt);
      assert(fs.existsSync(path.join(result.backupDir, 'db.json')));
      assert(fs.existsSync(path.join(result.backupDir, 'projects', 'new-legacy.json')));
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(projectsDir, 'new-legacy.json'), 'utf8')), originals['new-legacy.json']);
      assert.equal(JSON.parse(fs.readFileSync(dbFile, 'utf8')).videos.length, 3);
    });
    await test('aucun projet portant un propriétaire inconnu n’est réaffecté', () => {
      assert.throws(() => migration.applyMigration({ dbFile, projectsDir, backupRoot,
        ownerId: 'user-owner', ownerEmail: 'owner@example.test', projectIds: ['orphan-project'] }), /orphaned-owner/);
      assert.equal(JSON.parse(fs.readFileSync(dbFile, 'utf8')).videos.find(row => row.id === 'orphan-project').user_id, 'deleted-user');
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  console.log(`\nRésultat : ${ok} ok, ${ko} ko`);
  process.exitCode = ko ? 1 : 0;
})().catch(error => { console.error(error); process.exitCode = 1; });
