#!/usr/bin/env node
'use strict';
/**
 * Assistant terminal AfroSpeak : pose les seules questions nécessaires,
 * puis remet le brief au même moteur de production que le Studio.
 */
const readline = require('node:readline/promises');
const { stdin, stdout } = require('node:process');
require('../lib/env').chargerEnv();
const { main: produire, applySafeProductionDefaults } = require('./produce-local');

async function checkTextEngine() {
  const llm = require('../lib/llm');
  const llmStatus = await llm.status();
  const localTextEngine = !!(llmStatus.openaiCompat || (llmStatus.ollama.available && llmStatus.ollama.best));
  const freeOpenRouter = llm.availableCloud().some(provider => provider.id === 'openrouter');
  if (!localTextEngine && !freeOpenRouter) {
      throw new Error('Aucun moteur de rédaction prêt. Au choix : installez un modèle texte local (ex. « ollama pull qwen2.5:7b »), ou ouvrez AfroSpeak Studio → Réglages pour configurer la clé OpenRouter, puis relancez et autorisez uniquement les modèles :free.');
  }
  return { local: localTextEngine, freeOpenRouter };
}

async function preflight() {
  let util;
  try { util = require('../lib/util'); }
  catch (error) { throw new Error('Dépendances Node absentes. Depuis le dossier AfroSpeak, exécutez npm ci --ignore-scripts.'); }
  for (const [label, binary, args] of [
    ['FFmpeg', util.FFMPEG, ['-version']], ['FFprobe', util.FFPROBE, ['-version']],
    ['Tesseract', process.env.TESSERACT_CMD || 'tesseract', ['--version']],
  ]) {
    try { await util.run(binary, args, { timeout: 12000 }); }
    catch (_) {
      const install = label === 'Tesseract'
        ? 'sudo apt install tesseract-ocr tesseract-ocr-fra tesseract-ocr-eng'
        : 'sudo apt install ffmpeg';
      throw new Error(`${label} est absent ou inutilisable. Installez-le avec « ${install} », puis relancez.`);
    }
  }
  const visionModel = process.env.VISION_MODEL || process.env.OLLAMA_VISION_MODEL || 'qwen2.5vl:3b';
  let vision;
  try {
    vision = await require('../lib/visionProvider').selectVision({ provider: 'ollama', model: visionModel });
  } catch (error) {
    throw new Error(`Vision locale non prête (${error.message}). Démarrez Ollama (« ollama serve ») `
      + `et, si nécessaire, installez le modèle avec « ollama pull ${visionModel} ».`);
  }

  // Vérifier une vraie sortie vocale gratuite (et non le seul nom d’un moteur).
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'afrospeak-voice-check-'));
  let voice;
  try {
    const tts = require('../lib/tts');
    const text = 'Vérification audio AfroSpeak, la narration est audible.';
    voice = await tts.speak(text, { provider: 'auto', lang: 'fr', dir: temp });
    await tts.validateSpeechAudio(voice.file, text);
    if (voice.silent || !['edge', 'google'].includes(voice.provider)) {
      throw new Error(`fournisseur vocal non autorisé ou sortie silencieuse (${voice.provider || 'inconnu'})`);
    }
  } catch (error) {
    throw new Error(`Test réel de narration gratuite échoué (${error.message}). Vérifiez Internet et le fournisseur Edge/Google.`);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  return { ffmpeg: util.FFMPEG, ffprobe: util.FFPROBE, vision, voice };
}

async function run({ input = stdin, output = stdout, cli = null, question = null,
  check = preflight, checkText = checkTextEngine } = {}) {
  if (!input.isTTY && !question) {
    throw new Error('L’assistant interactif exige un terminal. Relancez avec : node scripts/produce-interactive.js');
  }
  applySafeProductionDefaults();
  // Le consentement cloud est demandé à chaque lancement interactif, même
  // si un ancien réglage .env avait laissé cette option à 1.
  process.env.AFROSPEAK_ALLOW_CLOUD = '0';
  output.write('AfroSpeak Studio — préparation de la production\nVérification des outils locaux et du modèle de vision…\n');
  const ready = await check();
  output.write(`Pré-vérifications locales réussies — FFmpeg/FFprobe/Tesseract, vision ${ready.vision.provider}/${ready.vision.model}, voix réelle ${ready.voice.provider}.\n`);
  const rl = question ? null : readline.createInterface({ input, output });
  const ask = question || (prompt => rl.question(prompt));
  try {
    output.write('\nAfroSpeak Studio — nouvelle production\n');
    output.write('Aucun fournisseur payant ne sera autorisé par cette commande.\n');
    const topic = String(await ask('Sujet de la vidéo : ')).trim();
    if (!topic) throw new Error('Le sujet ne peut pas être vide.');
    const minutesRaw = String(await ask('Durée souhaitée en minutes (ex. 2) : ')).trim();
    const minutes = Number(minutesRaw.replace(',', '.'));
    if (!Number.isFinite(minutes) || minutes < 0.5 || minutes > 120) {
      throw new Error('Indiquez une durée comprise entre 0,5 et 120 minutes.');
    }
    const cloudAnswer = String(await ask(
      'Autoriser OpenRouter uniquement si son tarif zéro est vérifié? Le texte sera transmis au fournisseur (o/N) : ',
    )).trim().toLowerCase();
    if (['o', 'oui', 'y', 'yes'].includes(cloudAnswer)) {
      process.env.AFROSPEAK_LOCAL_MODE = '1';
      process.env.AFROSPEAK_ALLOW_CLOUD = '1';
      process.env.AFROSPEAK_FREE_LLM_ONLY = '1';
      process.env.AFROSPEAK_LLM_PROVIDERS = 'openrouter';
      process.env.AFROSPEAK_ALLOW_PAID = '0';
      process.env.VISION_ALLOW_CLOUD = '0';
      process.env.VISION_ALLOW_PAID = '0';
      output.write('LLM distant autorisé : OpenRouter seulement, modèles :free vérifiés; appels payants bloqués.\n');
    } else {
      process.env.AFROSPEAK_ALLOW_CLOUD = '0';
      output.write('LLM distant désactivé; AfroSpeak utilisera les moteurs locaux disponibles.\n');
    }
    const textEngine = await checkText();
    output.write(`Moteur rédaction : ${textEngine.local ? 'local' : 'OpenRouter :free (clé configurée; tarif contrôlé avant chaque requête)'}.\n`);
    output.write(`Lancement : « ${topic} » · ${minutes} min · format paysage · contrôle strict.\n\n`);
    const args = ['--topic', topic, '--minutes', String(minutes), '--format', 'landscape', '--strict'];
    return await produire(args, cli ? { cli } : {});
  } finally {
    if (rl) rl.close();
  }
}

if (require.main === module) {
  run().then(result => {
    if (!result) process.exitCode = 1;
  }).catch(error => {
    console.error(`\nProduction non démarrée : ${error.message}`);
    process.exitCode = 1;
  });
}
module.exports = { run };
