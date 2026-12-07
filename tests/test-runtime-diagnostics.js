'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');

const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
assert.match(source, /await util\.run\(util\.FFMPEG,\s*\['-version'\]/,
  'doctor must execute FFmpeg and check its exit status');
assert.doesNotMatch(source, /util\.ffmpeg\(\['-version'\][\s\S]{0,180}\.catch\(e\s*=>\s*\(\{\s*stderr:/,
  'doctor must not turn a failed binary probe into a successful diagnostic');
console.log('Résultat : 2 ok, 0 ko');
