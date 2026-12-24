'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const root = path.join(__dirname, '..');
const serverSource = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const launcher = fs.readFileSync(path.join(root, 'scripts/start-local.sh'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

async function main() {
  assert.match(serverSource, /process\.env\.AFROSPEAK_HOST \|\| \(process\.env\.NODE_ENV === 'production' \? '0\.0\.0\.0' : '127\.0\.0\.1'\)/,
    'desktop server must bind loopback unless explicitly configured/hosted');
  assert.match(serverSource, /app\.listen\(_port, HOST/);
  assert.match(launcher, /AFROSPEAK_LOCAL_MODE=1/);
  assert.match(launcher, /export SINGLE_USER=1/);
  assert.match(launcher, /export AFROSPEAK_FREE_LLM_ONLY=1/);
  assert.match(launcher, /export AFROSPEAK_LLM_PROVIDERS=openrouter,groq/);
  assert.match(launcher, /AFROSPEAK_HOST=.*127\.0\.0\.1/);
  assert.match(launcher, /npm ci --ignore-scripts/);
  assert.equal(pkg.scripts.start, 'bash scripts/start-local.sh');
  assert.equal(pkg.scripts['studio:local'], 'bash scripts/start-local.sh');
  execFileSync('bash', ['-n', path.join(root, 'scripts/start-local.sh')]);

  const old = {
    local: process.env.AFROSPEAK_LOCAL_MODE,
    cloud: process.env.AFROSPEAK_ALLOW_CLOUD,
    paid: process.env.AFROSPEAK_ALLOW_PAID,
  };
  try {
    process.env.AFROSPEAK_LOCAL_MODE = '1';
    delete process.env.AFROSPEAK_ALLOW_CLOUD;
    delete process.env.AFROSPEAK_ALLOW_PAID;
    assert.deepEqual(require('../lib/llm').availableCloud(), [], 'local-first must not send text to a configured cloud LLM by default');
    assert.equal(require('../lib/storage').configured(), false, 'local-first must not switch artifacts to S3/R2 implicitly');
    const providers = require('../lib/tts').availableProviders();
    assert(!providers.includes('openai') && !providers.includes('elevenlabs'), 'paid TTS providers must not be selected by default');
    process.env.AFROSPEAK_ALLOW_CLOUD = '1';
    assert.equal(require('../lib/llm').availableCloud().length, 0,
      'cloud opt-in alone must not invent a provider when no key is configured');
  } finally {
    if (old.local === undefined) delete process.env.AFROSPEAK_LOCAL_MODE; else process.env.AFROSPEAK_LOCAL_MODE = old.local;
    if (old.cloud === undefined) delete process.env.AFROSPEAK_ALLOW_CLOUD; else process.env.AFROSPEAK_ALLOW_CLOUD = old.cloud;
    if (old.paid === undefined) delete process.env.AFROSPEAK_ALLOW_PAID; else process.env.AFROSPEAK_ALLOW_PAID = old.paid;
  }

  // Exercise the actual HTTP middleware without bootstrapping the production
  // queue, DNS prewarmer or any cloud/provider integration.
  const childCode = `process.env.AFROSPEAK_LOCAL_MODE='1'; const {app}=require('./server'); const s=app.listen(0,'127.0.0.1',()=>console.log('LOCAL_TEST_PORT='+s.address().port));`;
  const child = spawn(process.execPath, ['-e', childCode], { cwd: root, env: { ...process.env, AFROSPEAK_LOCAL_MODE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  let port;
  try {
    const deadline = Date.now() + 12000;
    while (!port && Date.now() < deadline) {
      const match = /LOCAL_TEST_PORT=(\d+)/.exec(stdout);
      if (match) { port = Number(match[1]); break; }
      if (child.exitCode !== null) throw new Error(`local test server exited: ${stderr}`);
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert(port, `local test server did not start: ${stderr}`);
    const safe = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { Origin: `http://127.0.0.1:${port}` }, signal: AbortSignal.timeout(3000),
    });
    assert.equal(safe.status, 200);
    assert.equal(safe.headers.get('access-control-allow-origin'), `http://127.0.0.1:${port}`);
    const hostile = await fetch(`http://127.0.0.1:${port}/api/health`, {
      method: 'POST', headers: { Origin: 'http://attacker.invalid', 'Content-Type': 'application/json' }, body: '{}',
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(hostile.status, 403, 'local profile must reject cross-origin state-changing requests');
    console.log('Résultat : 10 ok, 0 ko — profil local, interface HTTP loopback et garde-fou d’origine vérifiés');
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await new Promise(resolve => {
        child.once('exit', resolve);
        setTimeout(resolve, 2000).unref();
      });
    }
  }
}
main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
