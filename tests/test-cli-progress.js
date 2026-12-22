'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const source = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
assert.match(source, /Production démarrée — suivi des étapes/);
assert.match(source, /else if \(changed\) \{[\s\S]{0,240}console\.log\(`  \[\$\{String\(percent\)/,
  'la progression doit également être visible sans TTY');
assert.match(source, /say\.kv\('Fichier', done\.result\.video\)/,
  'le chemin MP4 doit être affiché après livraison');
assert.match(source, /say\.err\('Production en échec : '/,
  'les erreurs capturées par le pipeline doivent être restituées');
assert.match(source, /setInterval\(render, 600\)/,
  'le statut doit être suivi pendant l’exécution, pas seulement à la fin');
console.log('Résultat : 5 ok, 0 ko');
