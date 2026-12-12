'use strict';
const assert = require('node:assert/strict');
const { isPrivateAddress, validatePublicHttpUrl } = require('../lib/urlSecurity');
const { fetchBuf } = require('../lib/util');

(async () => {
  let ok = 0;
  const test = async (name, fn) => { await fn(); ok++; console.log('  ✓ ' + name); };
  await test('adresses IPv4/IPv6 privées, loopback et link-local reconnues', async () => {
    for (const address of ['127.0.0.1', '10.2.3.4', '172.16.0.1', '192.168.1.1', '169.254.169.254', '::1', 'fc00::1', 'fe80::1']) {
      assert.equal(isPrivateAddress(address), true, address);
    }
    assert.equal(isPrivateAddress('8.8.8.8'), false);
  });
  await test('URL non HTTP, localhost et DNS privé refusés avant fetch', async () => {
    await assert.rejects(() => validatePublicHttpUrl('file:///etc/passwd'), /HTTP/);
    await assert.rejects(() => validatePublicHttpUrl('http://localhost/admin'), /local/);
    await assert.rejects(() => validatePublicHttpUrl('http://example.test/', { lookup: async () => [{ address: '10.0.0.4', family: 4 }] }), /privée/);
  });
  await test('les redirections vers une adresse interne sont bloquées avant le second fetch', async () => {
    const original = global.fetch;
    let calls = 0;
    global.fetch = async () => {
      calls++;
      return { status: 302, headers: new Headers({ location: 'http://127.0.0.1/latest/meta-data' }) };
    };
    try {
      await assert.rejects(() => fetchBuf('http://93.184.216.34/start', { retries: 0, timeout: 1000, safeRedirects: true }), /local|privée/);
      assert.equal(calls, 1);
    } finally { global.fetch = original; }
  });
  await test('chaque redirection est revalidée et la troisième connexion privée n’est jamais tentée', async () => {
    const original = global.fetch; let calls = 0;
    global.fetch = async url => {
      calls++;
      if (String(url).includes('93.184.216.34')) return { status: 302, headers: new Headers({ location: 'http://8.8.8.8/next' }) };
      return { status: 302, headers: new Headers({ location: 'http://10.1.2.3/private' }) };
    };
    try {
      await assert.rejects(() => fetchBuf('http://93.184.216.34/start', { retries: 0, timeout: 1000, safeRedirects: true }), /privée/);
      assert.equal(calls, 2);
    } finally { global.fetch = original; }
  });
  await test('la socket utilise l’IP DNS validée plutôt que de résoudre une seconde fois (anti-rebinding)', async () => {
    const http = require('node:http'); const util = require('../lib/util');
    const server = http.createServer((req, res) => { res.end('pinned'); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = server.address().port;
      const response = await util._requestPinnedHttp({
        url: new URL(`http://rebind-simulation.test:${port}/asset`), host: 'rebind-simulation.test',
        addresses: [{ address: '127.0.0.1', family: 4 }],
      });
      assert.equal(response.status, 200);
      assert.equal(Buffer.from(await response.arrayBuffer()).toString(), 'pinned');
    } finally { await new Promise(resolve => server.close(resolve)); }
  });
  await test('API historique exige une session et le mode mono-utilisateur est explicite', async () => {
    const fs = require('node:fs'); const path = require('node:path');
    const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
    const webapp = fs.readFileSync(path.join(__dirname, '../lib/webapp.js'), 'utf8');
    const queue = fs.readFileSync(path.join(__dirname, '../lib/queue.js'), 'utf8');
    const auth = fs.readFileSync(path.join(__dirname, '../lib/auth.js'), 'utf8');
    const util = fs.readFileSync(path.join(__dirname, '../lib/util.js'), 'utf8');
    const urlSecurity = fs.readFileSync(path.join(__dirname, '../lib/urlSecurity.js'), 'utf8');
    const autopilot = fs.readFileSync(path.join(__dirname, '../lib/autopilot.js'), 'utf8');
    assert.match(server, /app\.use\('\/api', auth\.required\)/);
    assert.match(server, /SINGLE_USER === '1'/);
    assert.match(server, /record\.user_id !== req\.user\.id/);
    assert.match(server, /app\.post\('\/api\/config', auth\.adminOnly/);
    assert.match(server, /app\.use\('\/output', auth\.required\)/);
    assert.match(server, /app\.use\('\/cache', auth\.required\)/);
    assert.match(server, /async function userOwnsArtifact\(userId, file\)/);
    assert.match(server, /await userOwnsArtifact\(req\.user\.id, file\)/);
    assert.match(server, /db\.listVideos\(userId/);
    assert.match(server, /row\.user_id === userId/);
    assert.match(server, /video_url', 'thumb_url', 'srt_url', 'meta_url/);
    assert.match(server, /containsPath\(project\)/);
    assert.match(server, /app\.get\('\/api\/media\/file', async/);
    assert.match(server, /const ownedFiles = new Set/);
    assert.match(util, /lookup: \(_hostname, lookupOptions, callback\)/);
    assert.match(util, /resolvePublicHttpUrl\(current\)/);
    assert.match(urlSecurity, /addresses\.some\(record => isPrivateAddress\(record\.address\)\)/);
    assert.match(webapp, /router\.use\(\(req, res, next\) =>/);
    assert.match(webapp, /productionEngine\.createProject\(brief\)/);
    assert.match(autopilot, /productionEngine\.createProject\(/);
    assert.match(autopilot, /productionEngine\.run\(/);
    assert.doesNotMatch(autopilot, /pipeline\.run\(/);
    assert.match(queue, /production-queue\.json/);
    assert.match(queue, /async function restore\(rebuild\)/);
    assert.match(server, /await queue\.restore\(/);
    assert.match(server, /app\.post\('\/api\/projects\/:id\/cancel', wrap\(async/);
    assert.match(server, /storyboard\/:shotIdx\/verify/);
    assert.match(server, /Vérification MATCH manquante ou périmée/);
    assert.match(server, /strictMedia\.proofIsCurrent/);
    assert.match(server, /app\.use\('\/output', async/);
    assert.match(server, /app\.use\('\/cache', async/);
    assert.match(server, /const state = queue\.cancel\(id\)/);
    assert.match(server, /pipeline\.markCancelled\(id\)/);
    assert.match(queue, /cancelRequested/);
    assert.match(auth, /const role = n === 0 \? 'admin' : 'user'/);
    assert.match(auth, /async function ensureSingleUser\(\)/);
    assert.match(webapp, /router\.post\('\/auth\/register'/);
    assert.match(webapp, /router\.post\('\/auth\/login'/);
    assert.match(server, /express\.static\(path\.join\(__dirname, 'public'\)\)/);
  });
  console.log(`Résultat : ${ok} ok, 0 ko`);
})().catch(error => { console.error(error); process.exitCode = 1; });
