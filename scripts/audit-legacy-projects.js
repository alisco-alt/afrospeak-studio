'use strict';
/**
 * Inventory and explicitly approved migration of legacy local project JSON.
 * Dry-run is default; this script never deletes or edits project JSON files.
 */
const fs = require('node:fs');
const path = require('node:path');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}
function projectFiles(projectsDir) {
  if (!fs.existsSync(projectsDir)) return [];
  return fs.readdirSync(projectsDir).filter(name => name.endsWith('.json')
    && !/^(?:qc-admission-|.*\.manifest\.json$)/.test(name));
}
function inventory({ dbData, projectsDir }) {
  const users = Array.isArray(dbData.users) ? dbData.users : [];
  const videos = Array.isArray(dbData.videos) ? dbData.videos : [];
  const userIds = new Set(users.map(user => String(user.id)));
  return projectFiles(projectsDir).map(name => {
    const file = path.join(projectsDir, name);
    const project = readJson(file, null);
    if (!project || typeof project !== 'object' || Array.isArray(project)) return null;
    const id = String(project.id || path.basename(name, '.json'));
    if (!/^[A-Za-z0-9_-]+$/.test(id) || id !== path.basename(name, '.json')) return null;
    if (!project.id && !project.storyboard && !project.script && !project.brief) return null;
    const video = videos.find(row => String(row.id) === id);
    let ownership = 'unassociated';
    if (video && video.user_id && userIds.has(String(video.user_id))) ownership = 'owned';
    else if (video && video.user_id) ownership = 'orphaned-owner';
    else if (video) ownership = 'owner-missing';
    return { id, file, topic: String(project.brief?.topic || project.topic || project.title || ''), ownership,
      ownerId: video && video.user_id ? String(video.user_id) : null };
  }).filter(Boolean);
}
function backup({ dbFile, projectsDir, ids, backupRoot }) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = path.join(backupRoot, `legacy-project-migration-${stamp}-${process.pid}`);
  fs.mkdirSync(path.join(target, 'projects'), { recursive: true, mode: 0o700 });
  if (fs.existsSync(dbFile)) fs.copyFileSync(dbFile, path.join(target, 'db.json'));
  else fs.writeFileSync(path.join(target, 'db.json'), JSON.stringify({ users: [], videos: [], sessions: [], usage: [] }, null, 2), { mode: 0o600 });
  const saved = [];
  for (const id of ids) {
    const file = path.join(projectsDir, `${id}.json`);
    if (!fs.existsSync(file)) continue;
    const copy = path.join(target, 'projects', `${id}.json`);
    fs.copyFileSync(file, copy); saved.push({ id, backup: copy });
  }
  fs.writeFileSync(path.join(target, 'manifest.json'), JSON.stringify({ createdAt: new Date().toISOString(), dbFile,
    projectsDir, projectFiles: saved, recovery: 'Copy db.json back to the configured local data store; project snapshots are unchanged originals.' }, null, 2), { mode: 0o600 });
  return target;
}
function applyMigration({ dbFile, projectsDir, backupRoot, ownerId, ownerEmail, projectIds }) {
  if (!ownerId || !ownerEmail || !Array.isArray(projectIds) || projectIds.length === 0) {
    throw new Error('Migration requires --owner-id, --owner-email and explicit --projects IDs.');
  }
  const dbData = readJson(dbFile, null);
  if (!dbData || !Array.isArray(dbData.users) || !Array.isArray(dbData.videos)) {
    throw new Error('Local database missing or malformed; no migration was applied.');
  }
  const owner = dbData.users.find(user => String(user.id) === String(ownerId));
  if (!owner || String(owner.email || '').toLowerCase() !== String(ownerEmail).toLowerCase()) {
    throw new Error('Owner ID/email do not match an existing account; no reassignment permitted.');
  }
  const rows = inventory({ dbData, projectsDir });
  const selected = [...new Set(projectIds.map(String))];
  const byId = new Map(rows.map(row => [row.id, row]));
  for (const id of selected) {
    const row = byId.get(id);
    if (!row) throw new Error(`Project ${id} not found in local JSON inventory.`);
    if (row.ownership !== 'unassociated') {
      throw new Error(`Project ${id} is ${row.ownership}; refusing to change or reassign its owner.`);
    }
  }
  const backupDir = backup({ dbFile, projectsDir, ids: selected, backupRoot });
  const now = new Date().toISOString();
  for (const id of selected) {
    const project = readJson(path.join(projectsDir, `${id}.json`), {});
    dbData.videos.unshift({ id, user_id: String(ownerId), topic: String(project.brief?.topic || project.topic || project.title || 'Legacy project'),
      title: project.title || null, status: project.status || 'legacy', progress: Number(project.progress) || 0,
      step: project.step || null, error: project.error || null, format: project.brief?.format || null,
      style: project.brief?.style || null, minutes: Number(project.brief?.minutes) || null, duration: null,
      size_bytes: null, video_url: null, thumb_url: null, srt_url: null, meta_url: null,
      storage: 'local', script: project.script || null, credits: project.credits || null,
      brief: project.brief || {}, engine: { legacyProjectJson: true, migrationBackup: path.relative(backupRoot, backupDir) },
      created_at: project.createdAt || now, updated_at: now });
  }
  const temp = `${dbFile}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(dbData, null, 2), { mode: 0o600 });
  fs.renameSync(temp, dbFile);
  return { migrated: selected, ownerId: String(ownerId), backupDir };
}
function parseArgs(args) {
  const result = { projects: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--apply') result.apply = true;
    else if (arg === '--owner-id') result.ownerId = args[++i];
    else if (arg === '--owner-email') result.ownerEmail = args[++i];
    else if (arg === '--projects') result.projects = String(args[++i] || '').split(',').map(x => x.trim()).filter(Boolean);
    else if (arg === '--help') result.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return result;
}
async function main(args = process.argv.slice(2)) {
  const options = parseArgs(args);
  if (options.help) {
    console.log('Dry run: node scripts/audit-legacy-projects.js\nApply only explicitly selected unassociated IDs: --apply --owner-id ID --owner-email EMAIL --projects id1,id2');
    return;
  }
  const { DIRS } = require('../lib/util');
  const dbFile = path.join(DIRS.data, 'db.json');
  if (process.env.DATABASE_URL || process.env.NEON_DATABASE_URL) {
    throw new Error('This controlled utility only edits the local JSON store; unset DATABASE_URL only after taking a separate Neon backup, or use a reviewed SQL migration.');
  }
  const dbData = readJson(dbFile, { users: [], videos: [] });
  const projects = inventory({ dbData, projectsDir: DIRS.projects });
  if (!options.apply) {
    console.log(JSON.stringify({ mode: 'dry-run', projects, unassociatedIds: projects.filter(row => row.ownership === 'unassociated').map(row => row.id),
      protected: projects.filter(row => row.ownership !== 'unassociated') }, null, 2));
    return;
  }
  const result = applyMigration({ dbFile, projectsDir: DIRS.projects, backupRoot: path.join(DIRS.data, 'backups'),
    ownerId: options.ownerId, ownerEmail: options.ownerEmail, projectIds: options.projects });
  console.log(JSON.stringify(result, null, 2));
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { inventory, applyMigration, parseArgs, main };
