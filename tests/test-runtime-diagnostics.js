'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');

const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
assert.match(source, /await util\.run\(util\.FFMPEG,\s*\['-version'\]/,
  'doctor must execute FFmpeg and check its exit status');
assert.doesNotMatch(source, /util\.ffmpeg\(\['-version'\][\s\S]{0,180}\.catch\(e\s*=>\s*\(\{\s*stderr:/,
  'doctor must not turn a failed binary probe into a successful diagnostic');
const engineSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'productionEngine.js'), 'utf8');
const webSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'webapp.js'), 'utf8');
assert.match(engineSource, /requireVerifiedMedia: true/);
assert.match(engineSource, /await pipeline\.run\(projectId, options\)/);
assert.match(webSource, /productionEngine\.createProject\(brief\)/);
assert.match(webSource, /productionEngine\.run\(projectId\)/);
const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const cliSource = source;
const wrapperSource = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'produce-local.js'), 'utf8');
assert.match(serverSource, /productionEngine\.createProject\(brief\)/);
assert.match(serverSource, /productionEngine\.run\(/);
assert.match(webSource, /scriptFourni: String\(b\.scriptFourni/);
assert.match(cliSource, /productionEngine\.createProject\(brief\)/);
assert.match(cliSource, /productionEngine\.run\(proj\.id\)/);
assert.match(wrapperSource, /index\.js/);
const cli = require('../index');
const brief = cli.briefFromArgs({ format: 'vertical', style: 'bankable', minutes: '1.5', channel: 'afrospeak' }, 'Cacao ivoirien');
assert.equal(brief.channelId, 'afrospeak');
assert.equal(brief.format, 'vertical');
assert.equal(brief.style, 'bankable');
assert.equal(brief.minutes, 1.5);
assert.throws(() => cli.briefFromArgs({ channel: 'unknown-channel' }, 'Sujet'), /Canal inconnu/);
console.log('Résultat : 17 ok, 0 ko');
