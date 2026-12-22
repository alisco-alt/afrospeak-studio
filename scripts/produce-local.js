#!/usr/bin/env node
'use strict';
/** Compatibility CLI. All actual production goes through index.js ->
 * productionEngine -> pipeline. Offline is a fixture-only contract check. */
const fs = require('fs');
const path = require('path');

function args(argv) {
  const out = {};
  const booleans = new Set(['strict', 'offline', 'allow-degraded-voice', 'no-grade', 'help']);
  const values = new Set(['script', 'output', 'format', 'piper-model', 'retries', 'grade-look', 'topic',
    'style', 'minutes', 'channel', 'voice', 'offline-fixtures', 'vision-provider', 'vision-model']);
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

const USAGE = 'Usage : node scripts/produce-interactive.js (questions sujet/durée, préflight local, contrôle strict)\n'
  + '  ou : npm run produce -- --topic "sujet de la vidéo" [--minutes 3] [--output fichier.mp4] '
  + '\n  ou : npm run produce -- --script fichier.txt|json [--topic "sujet"] [--output fichier.mp4] '
  + '[--format landscape|vertical|square] [--voice auto|edge|openvoice|elevenlabs|openai|google] '
  + '[--channel afrospeak] [--vision-provider auto|ollama|openrouter|groq] [--vision-model nom|auto] [--strict]\n'
  + 'Mode fixture uniquement : npm run produce -- --offline --offline-fixtures fixture.json\n'
  + '--retries, --no-grade, --allow-degraded-voice, --piper-model et --grade-look sont refusés par le moteur partagé.';

function applySafeProductionDefaults(env = process.env) {
  const defaults = {
    AFROSPEAK_LOCAL_MODE: '1',
    AFROSPEAK_ALLOW_CLOUD: '0',
    AFROSPEAK_FREE_LLM_ONLY: '1',
    AFROSPEAK_LLM_PROVIDERS: 'openrouter',
    AFROSPEAK_ALLOW_PAID: '0',
    VISION_ALLOW_CLOUD: '0',
    VISION_ALLOW_PAID: '0',
  };
  for (const [key, value] of Object.entries(defaults)) {
    if (key === 'AFROSPEAK_ALLOW_PAID' || key === 'VISION_ALLOW_PAID' || key === 'VISION_ALLOW_CLOUD'
        || env[key] === undefined || env[key] === '') env[key] = value;
  }
  return env;
}

function validateOptions(a) {
  if (a['no-grade']) throw new Error('--no-grade est refusé : une option CLI ne peut pas assouplir les contrôles qualité.');
  if (a['allow-degraded-voice']) throw new Error('--allow-degraded-voice est refusé : la livraison exige une narration réelle audible.');
  if (a.retries !== undefined) throw new Error('--retries n’est pas pris en charge par le moteur partagé; les reprises sont gouvernées par le pipeline.');
  if (a['piper-model']) throw new Error('--piper-model n’est pas pris en charge par le moteur partagé; configurez une voix dans AfroSpeak Studio.');
  if (a['grade-look']) throw new Error('--grade-look n’est pas pris en charge par le moteur partagé; le grade reste contrôlé par le pipeline.');
  if (a.output && !/\.mp4$/i.test(String(a.output))) throw new Error('--output doit désigner un fichier .mp4');
  if (a.format && !['landscape', 'vertical', 'square'].includes(a.format)) {
    throw new Error('Format : landscape, vertical ou square');
  }
  if (a.voice && !['auto', 'edge', 'openvoice', 'elevenlabs', 'openai', 'google'].includes(a.voice)) {
    throw new Error(`--voice non pris en charge pour une livraison : ${a.voice}`);
  }
  if (a['vision-provider'] && !['auto', 'ollama', 'openrouter', 'groq'].includes(a['vision-provider'])) {
    throw new Error(`--vision-provider invalide : ${a['vision-provider']}`);
  }
  if (a['offline-fixtures'] && !a.offline) throw new Error('--offline-fixtures exige --offline.');
  if (a.offline && a.script) throw new Error('--offline est un contrôle de fixtures non livrable; --script est interdit dans ce mode.');
  if (a.offline && !a['offline-fixtures']) throw new Error('--offline exige --offline-fixtures <json>.');
}

async function main(argv = process.argv.slice(2), dependencies = {}) {
  const a = args(argv);
  if (a.help) { console.log(USAGE); return; }
  validateOptions(a);
  applySafeProductionDefaults();
  const cli = dependencies.cli || require('../index');
  if (a.offline) {
    if (typeof cli.main !== 'function') throw new Error('Mode offline indisponible dans cette version du moteur partagé.');
    const indexPath = path.resolve(__dirname, '../index.js');
    return cli.main(['node', indexPath, '--offline', '--offline-fixtures', path.resolve(a['offline-fixtures'])]);
  }
  if (!a.script && !String(a.topic || '').trim()) {
    throw new Error('--topic "sujet" requis en génération autonome, ou fournissez --script fichier.txt|json');
  }
  const brief = cli.briefFromArgs(a, a.topic || '');
  if (a.script) brief.scriptFourni = fs.readFileSync(path.resolve(a.script), 'utf8');
  if (a.output) brief.outputFile = path.resolve(a.output);
  if (a.voice) brief.voiceProvider = a.voice;
  if (a['vision-provider']) brief.visionProvider = a['vision-provider'];
  if (a['vision-model']) brief.visionModel = a['vision-model'];
  if (a['offline-fixtures']) brief.offlineFixturesPath = path.resolve(a['offline-fixtures']);
  if (a.strict) brief.qcStrict = true;
  const result = await cli.produce(brief);
  if (!result) throw new Error('Production refusée : aucun master validé n’a été livré.');
  return result;
}
if (require.main === module) main().catch(e => { console.error(e.message); process.exitCode = 1; });
module.exports = { main, args, validateOptions, applySafeProductionDefaults, USAGE };
