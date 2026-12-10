#!/usr/bin/env node
'use strict';
/**
 * Compatibility entry point for `npm run produce`.
 * All production is delegated to index.js -> productionEngine -> pipeline;
 * no separate local media/voice/render implementation is started here.
 */
const fs = require('fs');
const path = require('path');
function args(argv) {
  const out = {};
  const booleans = new Set(['strict', 'offline', 'allow-degraded-voice', 'no-grade', 'help']);
  const values = new Set(['script', 'output', 'format', 'piper-model', 'retries', 'grade-look', 'topic', 'style', 'minutes', 'channel', 'voice']);
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (!flag.startsWith('--')) throw new Error(`Argument inattendu : ${flag}`);
    const key = flag.slice(2);
    if (booleans.has(key)) out[key] = true;
    else {
      if (!values.has(key)) throw new Error(`Option inconnue : ${flag}`);
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error(`Valeur manquante : ${flag}`);
      out[key] = argv[++i];
    }
  }
  return out;
}
async function main(argv = process.argv.slice(2)) {
  const a = args(argv);
  if (a.help) {
    console.log('Usage : npm run produce -- --script fichier.txt|json [--topic sujet] [--format landscape|vertical] [--style bankable|moneyradar] [--minutes 1.5] [--channel afrospeak] [--strict]');
    return;
  }
  if (!a.script) throw new Error('--script fichier.txt|json requis');
  if (a.format && !['landscape', 'vertical', 'square'].includes(a.format)) throw new Error('Format : landscape, vertical ou square');
  if (a['grade-look']) throw new Error('--grade-look appartenait au moteur local distinct; utilisez --style dans le moteur partagé.');
  if (a['piper-model']) throw new Error('--piper-model n’est pas pris en charge par le moteur partagé; configurez une voix dans AfroSpeak Studio.');
  const cli = require('../index');
  const brief = cli.briefFromArgs(a, a.topic || '');
  brief.scriptFourni = fs.readFileSync(path.resolve(a.script), 'utf8');
  return cli.produce(brief);
}
if (require.main === module) main().catch(e => { console.error(e.message); process.exitCode = 1; });
module.exports = { main, args };
