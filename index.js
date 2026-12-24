#!/usr/bin/env node
'use strict';
/**
 * AfroSpeak Studio — ORCHESTRATEUR AUTONOME (CLI)
 * ================================================
 * Enchaîne de bout en bout, sans intervention :
 *
 *   1. VEILLE      sources.js  → actualité africaine (RSS, articles)
 *   2. SCRIPT      llm.js + scriptwriter.js → LLM LOCAL gratuit
 *                  (Ollama / DeepSeek-R1) : hook, développement, CTA
 *   3. VOIX        tts.js      → voix off + timings MOT À MOT
 *   4. MÉDIAS      media.js + social.js → banques libres + scraping
 *                  réseaux sociaux/archives avec cookies de session
 *   5. MONTAGE     renderer.js → FFmpeg : Ken Burns, transitions, mixage
 *   6. INCRUSTATION captions.js + overlays.js → sous-titres mot à mot
 *                  + « Source : @compte / Réseau » dans un coin
 *
 * Chaque étape est protégée : une source morte, un cookie expiré ou un
 * média indisponible n'interrompt jamais la production.
 *
 * Usage :
 *   node index.js --topic "Cacao ivoirien" --format vertical --style brut
 *   node index.js --auto --count 3          # sujets choisis depuis la veille
 *   node index.js --watch --every 180       # production en continu
 *   node index.js --serve                   # interface web
 *   node index.js --doctor                  # diagnostic de l'environnement
 */
// Le .env doit être lu AVANT tout autre module (config.js lit process.env
// dès son chargement).
require('./lib/env').chargerEnv();

/* ── DURCISSEMENT ANTI-CRASH SERVEUR (Phase 5) ──
 * Le queue.js capture les erreurs par tâche, mais si une erreur
 * s'échappe d'un try/catch (callback FFmpeg, timer, etc.), elle
 * pourrait tuer le process Node ENTIER et arrêter le studio.
 * On logge et on continue — le studio ne doit JAMAIS crasher. */
process.on('uncaughtException', (err) => {
  console.error('[FATAL] uncaughtException:', err.message);
  if (err.stack) console.error(err.stack);
});
process.on('unhandledRejection', (reason) => {
  console.error('[FATAL] unhandledRejection:', reason);
});

const fs = require('fs');
const path = require('path');

const util = require('./lib/util');
const { DIRS, ensureDirs } = util;
ensureDirs();

const config = require('./lib/config');
// Réglages de production (interface) → variables d'environnement.
// Le .env reste prioritaire : appliquerProduction ne comble que le non-défini.
config.appliquerProduction();
const llm = require('./lib/llm');
const sources = require('./lib/sources');
const scriptwriter = require('./lib/scriptwriter');
const social = require('./lib/social');
const tts = require('./lib/tts');
const pipeline = require('./lib/pipeline');
const productionEngine = require('./lib/productionEngine');
const autopilot = require('./lib/autopilot');

/* ────────────────────────── Présentation ────────────────────────── */

const C = {
  r: '\x1b[0m', b: '\x1b[1m', dim: '\x1b[2m',
  gold: '\x1b[38;5;214m', green: '\x1b[38;5;42m', red: '\x1b[38;5;203m',
  blue: '\x1b[38;5;75m', grey: '\x1b[38;5;245m',
};
const supportsColor = process.stdout.isTTY;
const c = new Proxy(C, { get: (t, k) => (supportsColor ? t[k] : '') });

const say = {
  banner() {
    console.log(`
${c.gold}${c.b}   █▀▀█ █▀▀ █▀▀█ █▀▀█ █▀▀ █▀▀█ █▀▀ █▀▀█ █ █
   █▄▄█ █▀▀ █▄▄▀ █░░█ ▀▀█ █░░█ █▀▀ █▄▄█ █▀▄
   ▀░░▀ ▀░░ ▀░▀▀ ▀▀▀▀ ▀▀▀ █▀▀▀ ▀▀▀ ▀░░▀ ▀░▀${c.r}
   ${c.grey}Studio de génération vidéo autonome · 100 % libre${c.r}
`);
  },
  step: (n, total, t) => console.log(`\n${c.gold}${c.b}[${n}/${total}]${c.r} ${c.b}${t}${c.r}`),
  ok: t => console.log(`  ${c.green}✓${c.r} ${t}`),
  warn: t => console.log(`  ${c.gold}!${c.r} ${t}`),
  err: t => console.log(`  ${c.red}✗${c.r} ${t}`),
  info: t => console.log(`  ${c.grey}·${c.r} ${t}`),
  kv: (k, v) => console.log(`  ${c.grey}${String(k).padEnd(22)}${c.r}${v}`),
};

function bar(frac, width = 32) {
  const n = Math.round(Math.max(0, Math.min(1, frac)) * width);
  return `${c.gold}${'█'.repeat(n)}${c.grey}${'░'.repeat(width - n)}${c.r}`;
}

/* ───────────────────────── Arguments CLI ───────────────────────── */

function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 2; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith('--')) {
      const key = t.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) a[key] = true;
      else { a[key] = next; i++; }
    } else a._.push(t);
  }
  return a;
}

const HELP = `
${c.b}AfroSpeak Studio${c.r} — générateur de vidéos faceless autonome

${c.b}PRODUCTION${c.r}
  --topic "<sujet>"        Sujet de la vidéo (sinon choisi depuis la veille)
  --angle "<angle>"        Angle narratif imposé
  --format <f>             landscape | vertical | square      (défaut: landscape)
  --style <s>              ecofin | brut | moneyradar | doc    (défaut: ecofin)
  --minutes <n>            Durée cible en minutes             (défaut: 5)
  --quality <q>            draft | high | max                 (défaut: high)
  --voice <p>              auto | edge | openvoice | elevenlabs | openai | google
  --captions <m>           karaoke | word | phrase | none
  --script <fichier>       Production à partir d’un script TXT/JSON
  --output <fichier.mp4>   Sortie (ne doit pas exister)
  --channel <id>           Profil de chaîne (défaut : afrospeak)
  --vision-provider <id>   auto | ollama | openrouter | groq
  --vision-model <nom>     Modèle multimodal vérifié (défaut : auto)
  --offline                Mode fixture sans réseau/modèle (tests seulement)
  --offline-fixtures <json> Fixtures pour le contrôle offline (non livrable)
  --strict                 Bloque aussi le pipeline historique si QC en échec
  --thumbnail              Crée aussi deux miniatures PNG Remotion (16:9 + 9:16)
  --thumbnail-title "<t>"  Titre miniature facultatif, 3 à 6 mots
  --review                 Pause de validation des médias avant montage
                           (désactivée en CLI : pilote automatique)

${c.b}MÉDIAS & RÉSEAUX SOCIAUX${c.r}
  --social                 Active le scraping réseaux/archives
  --platforms <a,b>        archive,mastodon,reddit,x,tiktok,instagram,youtube
  --social-ratio <0-1>     Proportion de plans issus des réseaux (défaut: 0.35)
  --browser <nom>          Cookies depuis le navigateur (chrome, firefox…)
  --accounts <p:@h,…>      Comptes à scraper, ex. x:@AgenceEcofin,tiktok:@brut
  --credit-corner <coin>   bottom-right | bottom-left | top-right | top-left
  --credit-size <t>        tiny | small | medium | large

${c.b}MINIATURE SEULE${c.r}
  --thumbnail-only         Sans vidéo ; nécessite --image et --thumbnail-title
  --image "<fichier>"      Photo locale PNG/JPEG/WebP
  --thumbnail-output "<p>" Préfixe de sortie (sinon output/miniature)
  --source-author "<nom>"  Auteur de la photo ; --source-license et --source-page
  --source-license-url "<url>"  Lien de licence ; --source-news pour l'article
  --source-image-url "<url>"   Image originale ; --source-date pour sa date

${c.b}MODES${c.r}
  --auto [--count N]       Choisit N sujets depuis la veille et les produit
  --watch [--every M]      Production en continu toutes les M minutes
  --serve [--port P]       Lance l'interface web
  --doctor                 Diagnostic complet de l'environnement
  --list                   Liste les vidéos produites
  --help                   Cette aide

${c.b}EXEMPLES${c.r}
  ${c.grey}node index.js --topic "Le cacao ivoirien" --format vertical --style brut${c.r}
  ${c.grey}node index.js --social --platforms archive,mastodon --topic "Port d'Abidjan"${c.r}
  ${c.grey}node index.js --auto --count 3 --style ecofin${c.r}
  ${c.grey}node index.js --watch --every 180${c.r}
`;

/* ───────────────────────── Diagnostic ───────────────────────── */

async function doctor() {
  say.banner();
  console.log(`${c.b}Diagnostic de l'environnement${c.r}\n`);

  // FFmpeg : une commande qui échoue doit rester un échec du diagnostic.
  try {
    await util.run(util.FFMPEG, ['-version'], { timeout: 15000 });
    say.ok(`FFmpeg   ${c.grey}${util.FFMPEG}${c.r}`);
  } catch (e) { say.err(`FFmpeg indisponible (${String(e.message).slice(0, 120)})`); }
  try {
    await util.run(util.FFPROBE, ['-version']);
    say.ok(`FFprobe  ${c.grey}disponible${c.r}`);
  } catch (e) { say.err('FFprobe introuvable'); }

  // LLM local
  const L = await llm.status();
  if (L.ollama.available) {
    say.ok(`Ollama   ${c.grey}${L.ollama.host}${c.r}`);
    say.kv('Modèle retenu', `${c.b}${L.ollama.best}${c.r}${L.ollama.reasoningModel ? c.green + '  (raisonnement)' + c.r : ''}`);
    for (const m of L.ollama.models) {
      say.info(`${m.name}  ${c.grey}${m.sizeGB || '?'} Go${m.reasoning ? ' · raisonnement' : ''}${c.r}`);
    }
  } else if (L.openaiCompat) {
    say.ok(`Serveur LLM local compatible OpenAI : ${L.openaiCompat}`);
  } else if (L.remote) {
    // Nommer le service et le modèle réellement retenus : « une clé distante
    // est configurée » ne disait pas laquelle, ni si elle fonctionnait.
    const actif = L.cloud.find(x => x.id === L.cloudReady[0]);
    say.ok(`Moteur actif : ${c.b}${actif ? actif.label : L.cloudReady[0]}${c.r}`
      + (actif && actif.models ? ` ${c.grey}· ${actif.models[0]}${c.r}` : ''));
    if (L.cloudReady.length > 1) {
      say.info(`Repli disponible : ${L.cloudReady.slice(1).join(', ')}`);
    }
  } else {
    say.warn('Aucun LLM — le moteur local AfroWriter prendra le relais');
    /* `install` vaut `{ hint, cloud[], local[] }` (lib/llm.js:1071) et PAS
     * `{ steps }` : le diagnostic plantait en `TypeError: L.install.steps is
     * not iterable` — et il plantait précisément sur les machines où il sert,
     * celles où aucun moteur n'est encore installé (reproduit ici). Un `--doctor`
     * qui meurt emporte avec lui la seule explication que le nouveau venu
     * allait lire. On affiche le conseil puis les deux voies, et on tolère
     * qu'il n'y ait rien à conseiller (Ollama local détecté, cloud absent). */
    const I = L.install || {};
    if (I.hint) console.log(`    ${c.grey}${I.hint}${c.r}`);
    for (const s of (I.cloud || [])) console.log(`      ${c.blue}cloud · ${s}${c.r}`);
    for (const s of (I.local || [])) console.log(`      ${c.blue}local · ${s}${c.r}`);
    if (!I.hint && !(I.cloud || []).length && !(I.local || []).length) {
      say.info('OpenRouter ou Groq : une clé API et les scripts s\'améliorent tout seuls');
    }
  }

  // Vision: sonde de capacité image et disponibilité réelle du fournisseur.
  try {
    const vision = await require('./lib/visionProvider').diagnose();
    if (vision.ready) {
      for (const engine of vision.available) say.ok(`Vision ${engine.provider} · ${engine.model} (${engine.costPolicy})`);
      say.info('La sélection a confirmé une entrée multimodale image; seul un appel d’inférence confirme le chemin complet.');
    } else {
      say.err('Aucun moteur vision image fonctionnel détecté. Configurez un modèle Ollama visuel ou activez un fournisseur cloud compatible.');
      for (const row of vision.failures) say.warn(`${row.provider}: ${row.reason}`);
    }
  } catch (error) { say.err(`Diagnostic vision impossible: ${error.message}`); }

  // Voix
  const voices = tts.availableProviders().filter(v => v !== 'silence');
  say.ok(`Voix off ${c.grey}${voices.join(', ')}${c.r}`);

  // Outils de scraping
  const S = await social.toolStatus();
  say[S['yt-dlp'].available ? 'ok' : 'warn'](`yt-dlp   ${c.grey}${S['yt-dlp'].version || 'absent — pip install yt-dlp'}${c.r}`);
  say[S['gallery-dl'].available ? 'ok' : 'warn'](`gallery-dl ${c.grey}${S['gallery-dl'].version || 'absent — pip install gallery-dl'}${c.r}`);

  console.log(`\n  ${c.b}Plateformes${c.r}`);
  for (const p of S.platforms) {
    const state = !p.needsCookies ? `${c.green}ouverte${c.r}`
      : p.cookies.present
        ? (p.cookies.expired ? `${c.red}cookies expirés${c.r}` : `${c.green}session active${c.r}`)
        : `${c.grey}cookies requis${c.r}`;
    console.log(`    ${String(p.label).padEnd(20)} ${state}`);
  }

  // Veille
  try {
    const items = await sources.news({ limit: 3 });
    say.ok(`Veille   ${c.grey}${items.length} articles récupérés${c.r}`);
  } catch (e) { say.warn('Veille indisponible : ' + e.message); }

  // Ligne éditoriale (émancipation / unité / souveraineté)
  const ligne = require('./lib/ligne');
  const stLigne = ligne.statut();
  if (stLigne.active) {
    const fluxLigne = sources.FEEDS_LIGNE
      .map(id => (sources.FEEDS.find(f => f.id === id) || {}).name)
      .filter(Boolean);
    console.log(`\n  ${c.b}Ligne éditoriale${c.r}  ${c.grey}Afro Speak — émancipation, éveil, unité, souveraineté${c.r}`);
    say.kv('Mission', stLigne.mission);
    say.kv('Veille dédiée', `${fluxLigne.length} flux : ${fluxLigne.join(' · ')}`);
  } else {
    say.warn('Ligne éditoriale désactivée (LIGNE_EDITORIALE=0)');
  }

  console.log(`\n  ${c.b}Sorties${c.r}`);
  say.kv('Vidéos', DIRS.output);
  say.kv('Cookies', path.join(DIRS.data, 'cookies'));
  console.log();
}

/* ─────────────────── Production d'une vidéo ─────────────────── */

function briefFromArgs(a, topic) {
  const channelId = typeof a.channel === 'string' ? a.channel.trim().toLowerCase() : 'afrospeak';
  if (channelId !== 'afrospeak') throw new Error(`Canal inconnu « ${channelId} » : seul le profil afrospeak est configuré.`);
  const voice = String(a.voice || 'auto').toLowerCase();
  if (!['auto', 'edge', 'openvoice', 'elevenlabs', 'openai', 'google'].includes(voice)) {
    throw new Error(`Voix non prise en charge pour une livraison : ${voice}`);
  }
  const visionProvider = String(a['vision-provider'] || 'auto').toLowerCase();
  if (!['auto', 'ollama', 'openrouter', 'groq'].includes(visionProvider)) {
    throw new Error(`Fournisseur vision invalide : ${visionProvider}`);
  }
  const accounts = [];
  if (a.accounts && typeof a.accounts === 'string') {
    for (const chunk of a.accounts.split(',')) {
      const [platform, handle] = chunk.includes(':') ? chunk.split(':') : ['x', chunk];
      if (handle) accounts.push({ platform: platform.trim(), handle: handle.trim() });
    }
  }
  return {
    topic,
    qcStrict: !!a.strict,
    angle: typeof a.angle === 'string' ? a.angle : '',
    format: a.format || 'landscape',
    style: a.style || 'ecofin',
    minutes: Number(a.minutes) || 5,
    quality: a.quality || 'high',
    voiceProvider: voice,
    captionMode: typeof a.captions === 'string' ? a.captions : '',
    creditCorner: a['credit-corner'] || 'bottom-right',
    creditSize: a['credit-size'] || 'small',
    creditPrefix: a['credit-prefix'] !== undefined ? String(a['credit-prefix']) : 'Source :',
    social: !!a.social || accounts.length > 0,
    socialPlatforms: typeof a.platforms === 'string'
      ? a.platforms.split(',').map(s => s.trim()).filter(Boolean)
      : ['archive', 'mastodon'],
    socialRatio: a['social-ratio'] !== undefined ? Number(a['social-ratio']) : 0.35,
    socialBrowser: typeof a.browser === 'string' ? a.browser : '',
    socialAccounts: accounts,
    music: a.music !== 'false' && a['no-music'] !== true,
    thumbnail: a.thumbnail === true || a.thumbnail === 'true',
    thumbnailTitle: typeof a['thumbnail-title'] === 'string' ? a['thumbnail-title'] : '',
    sourceUrls: typeof a.url === 'string' ? [a.url] : [],
    /* La validation des médias est un point d'arrêt d'INTERFACE. En CLI,
     * elle laissait le studio sans vidéo : le pipeline s'arrêtait en
     * `awaiting_review`, personne ne pouvait approuver, et la commande
     * affichait malgré tout « Vidéo prête ». `--review` la réactive pour
     * un rendu supervisé. */
    review: a.review === true,
    channelId,
    channel: config.channel(),
    requireVerifiedMedia: true,
    visionProvider: typeof a['vision-provider'] === 'string' ? a['vision-provider'] : 'auto',
    visionModel: typeof a['vision-model'] === 'string' ? a['vision-model'] : 'auto',
    offlineMedia: !!a.offline,
    offlineFixturesPath: typeof a['offline-fixtures'] === 'string' ? path.resolve(a['offline-fixtures']) : '',
  };
}

/** Produit une vidéo et affiche la progression en direct. */
async function produce(brief) {
  /* Le point d'arrêt de validation est piloté par l'interface. En ligne de
   * commande, « pilote automatique » veut dire : on monte. `--review`
   * rétablit la pause pour un rendu supervisé. */
  process.env.MEDIA_REVIEW = brief.review ? '1' : '0';
  const proj = productionEngine.createProject(brief);
  say.kv('Projet', proj.id);
  say.kv('Sujet', `${c.b}${brief.topic}${c.r}`);
  say.kv('Format / style', `${brief.format} · ${brief.style} · ${brief.minutes} min`);
  say.info('Production démarrée — suivi des étapes, médias, narration, montage et contrôles ci-dessous.');
  if (brief.social) {
    say.kv('Réseaux sociaux', `${brief.socialPlatforms.join(', ')}${brief.socialBrowser ? ` (cookies ${brief.socialBrowser})` : ''}`);
  }
  console.log();

  let lastStep = '', lastProgress = -1, lastLogCount = 0;
  const render = () => {
    const p = pipeline.loadProject(proj.id);
    if (!p) return;
    for (const l of (p.logs || []).slice(lastLogCount)) {
      const fn = l.level === 'error' ? say.err : l.level === 'warn' ? say.warn : say.info;
      fn(l.msg);
    }
    lastLogCount = (p.logs || []).length;
    const progress = Math.max(0, Math.min(1, Number(p.progress) || 0));
    const percent = Math.round(progress * 100);
    const step = String(p.step || 'Préparation');
    const changed = step !== lastStep || Math.abs(percent - lastProgress) >= 2;
    if (process.stdout.isTTY) {
      process.stdout.write(`\r  ${bar(progress)} ${String(percent).padStart(3)}%  ${step.slice(0, 42).padEnd(42)}`);
    } else if (changed) {
      // Les sorties redirigées et les terminaux sans TTY doivent eux aussi
      // voir les étapes; auparavant seule la barre TTY affichait la progression.
      console.log(`  [${String(percent).padStart(3)}%] ${step}`);
    }
    lastStep = step;
    lastProgress = percent;
  };
  const iv = setInterval(render, 600);

  try {
    await productionEngine.run(proj.id);
    clearInterval(iv); render();
    if (process.stdout.isTTY) process.stdout.write('\n');
    const done = pipeline.loadProject(proj.id);

    /* ── LE PIPELINE NE LÈVE JAMAIS : IL CONSIGNE ────────────────────
     * `run()` capture volontairement ses erreurs et les écrit dans le
     * projet (`status: 'error'`, `error: ...`). L'interface web le sait
     * (elle teste `p.result`) ; la CLI, non : elle annonçait
     * « Vidéo prête » puis plantait sur `done.result.video` —
     * « Cannot read properties of null ». Constaté sur un run réel sans
     * réseau. On lit donc le statut AVANT de parler de succès. */
    if (!done || done.status !== 'done' || !done.result) {
      console.log();
      if (done && done.status === 'awaiting_review') {
        say.warn('Validation des médias en attente — aucune vidéo montée.');
        say.info('Approuvez dans l’interface (node index.js --serve), ou relancez sans --review.');
      } else if (done && done.status === 'cancelled') {
        say.warn('Production annulée.');
      } else {
        say.err('Production en échec : ' + ((done && done.error) || 'résultat absent'));
        process.exitCode = 1;
      }
      return null;
    }

    console.log();
    say.ok(`${c.b}${c.green}Vidéo prête${c.r}`);
    if (done.result.qcAdmissionStatus === 'degraded') {
      say.warn('Livraison dégradée, shortfall QC explicitement documenté.');
      if (done.result.qcAdmissionReport) say.kv('Rapport de dégradation QC', done.result.qcAdmissionReport);
    }
    say.kv('Titre', done.script.title);
    say.kv('Fichier', done.result.video);
    say.kv('Durée', `${pipeline.fmtDur(done.result.duration)}  ·  ${(done.result.size / 1e6).toFixed(1)} Mo  ·  ${done.result.width}×${done.result.height}`);
    if (done.result.srt) say.kv('Sous-titres', done.result.srt);
    if (done.result.thumbnail) say.kv('Miniature', done.result.thumbnail);
    for (const [f, file] of Object.entries(done.result.thumbnails || {})) say.kv('Miniature PNG ' + f, file);
    if (done.result.thumbnailSources) say.kv('Attribution miniature', done.result.thumbnailSources);
    if (done.result.thumbnailError) { say.warn('Miniatures demandées non produites : ' + done.result.thumbnailError); process.exitCode = 1; }
    if (done.result.metadata) say.kv('Métadonnées', done.result.metadata);
    if (done.script.engine) say.kv('Moteur script', `${done.script.engine.model} (${done.script.engine.provider})`);
    const nSocial = (done.storyboard || []).filter(s => s.asset && s.asset.social).length;
    if (nSocial) say.kv('Médias sociaux', `${nSocial} plans crédités « Source : @compte / Réseau »`);
    console.log();
    return done;
  } catch (e) {
    clearInterval(iv);
    if (process.stdout.isTTY) process.stdout.write('\n');
    say.err('Production interrompue : ' + e.message);
    return null;
  }
}

/** Choisit des sujets depuis la veille (LLM si dispo, sinon les titres). */
async function pickTopics(count, a) {
  say.info('Analyse de l’actualité africaine…');
  const items = await sources.news({ limit: 30, maxAgeHours: 72 }).catch(() => []);
  if (!items.length) {
    say.warn('Veille vide — sujet de repli utilisé.');
    return [{ topic: "L'économie africaine cette semaine", angle: '' }];
  }
  say.ok(`${items.length} articles collectés`);
  const ideas = await scriptwriter.ideas(items, count).catch(() => []);
  if (ideas.length) {
    ideas.slice(0, count).forEach((i, k) => say.info(`${k + 1}. ${c.b}${i.topic}${c.r}`));
    return ideas.slice(0, count).map(i => ({
      topic: i.topic, angle: i.angle || '',
      sourceItems: (i.sourceIds || []).map(id => items.find(x => x.id === id)).filter(Boolean),
    }));
  }
  return items.slice(0, count).map(i => ({
    topic: i.title, angle: '',
    sourceItems: [{ title: i.title, summary: i.summary, source: i.source, link: i.link }],
  }));
}

/* ──────────────────────────── main ──────────────────────────── */

async function main(argv = process.argv) {
  const a = parseArgs(argv);

  if (a.help || a.h) { console.log(HELP); return; }
  if (a.doctor) return doctor();
  if (a['no-grade']) throw new Error('--no-grade est refusé : le contrôle qualité ne peut pas être désactivé.');
  if (a['allow-degraded-voice']) throw new Error('--allow-degraded-voice est refusé : aucune narration dégradée/silencieuse ne peut être livrée.');
  if (a.retries !== undefined) throw new Error('--retries n’est pas pris en charge par le moteur partagé.');
  if (a['piper-model']) throw new Error('--piper-model n’est pas pris en charge par le moteur partagé.');
  if (a['grade-look']) throw new Error('--grade-look n’est pas pris en charge par le moteur partagé.');
  if (a['offline-fixtures'] && !a.offline) throw new Error('--offline-fixtures exige --offline.');
  if (a.offline && a.script) throw new Error('--offline teste uniquement des fixtures et ne produit pas de script.');
  if (a.offline) {
    if (typeof a['offline-fixtures'] !== 'string') {
      throw new Error('--offline est réservé aux tests sans réseau et exige --offline-fixtures <json>');
    }
    const verifiedMedia = require('./lib/verifiedMedia');
    const fixtures = verifiedMedia.loadOfflineFixtures(path.resolve(a['offline-fixtures']));
    const results = [];
    for (const fixture of fixtures) {
      const result = await verifiedMedia.acquireForNarration({
        narration: fixture.narration, offline: true, fixtures: [fixture], seconds: Number(fixture.seconds) || 5,
      });
      results.push({ narration: fixture.narration, ok: !!result.asset,
        verdict: result.asset?.visualVerification?.verdict || 'NO_MATCH', audit: result.audit });
      console.log(`${result.asset ? 'MATCH' : 'NO_MATCH'} — ${fixture.narration}`);
    }
    if (!results.length || results.some(r => !r.ok)) process.exitCode = 1;
    console.log(`Offline fixture: ${results.filter(r => r.ok).length}/${results.length} correspondance(s); aucun réseau ni modèle appelé.`);
    return results;
  }
  if (a.script) {
    if (typeof a.script !== 'string') throw new Error('--script attend un fichier');
    if (a.output && (typeof a.output !== 'string' || !/\.mp4$/i.test(a.output))) throw new Error('--output doit désigner un fichier .mp4');
    const scriptFourni = fs.readFileSync(path.resolve(a.script), 'utf8');
    const brief = briefFromArgs(a, typeof a.topic === 'string' ? a.topic : '');
    brief.scriptFourni = scriptFourni;
    if (typeof a.output === 'string') brief.outputFile = path.resolve(a.output);
    const result = await produce(brief);
    if (!result) throw new Error('Production du script refusée : vérifier le statut du projet et ses rapports.');
    return result;
  }
  if (a['thumbnail-only']) {
    const miniature = require('./lib/thumbnail');
    const provenance = {
      auteur: typeof a['source-author'] === 'string' ? a['source-author'] : '',
      licence: typeof a['source-license'] === 'string' ? a['source-license'] : '',
      licenceUrl: typeof a['source-license-url'] === 'string' ? a['source-license-url'] : '',
      page: typeof a['source-page'] === 'string' ? a['source-page'] : '',
      imageUrl: typeof a['source-image-url'] === 'string' ? a['source-image-url'] : '',
      actualite: typeof a['source-news'] === 'string' ? a['source-news'] : '',
      date: typeof a['source-date'] === 'string' ? a['source-date'] : '',
    };
    if (!a.image) throw new Error('Chemin de l’image manquant.');
    const source = miniature.validerProvenance(provenance);
    const r = await miniature.generer({
      image: a.image, titre: a['thumbnail-title'],
      base: typeof a['thumbnail-output'] === 'string' ? a['thumbnail-output'] : path.join(DIRS.output, 'miniature'),
      provenance: source,
    });
    for (const [f, file] of Object.entries(r.fichiers)) say.kv('Miniature PNG ' + f, file);
    say.kv('Attribution', r.sources);
    say.kv('Contraste minimal', `blanc ${r.contraste.primary.toFixed(2)}:1 · ambre ${r.contraste.accent.toFixed(2)}:1`);
    return;
  }

  if (a.list) {
    const files = fs.existsSync(DIRS.output) ? fs.readdirSync(DIRS.output).filter(f => f.endsWith('.mp4')) : [];
    say.banner();
    if (!files.length) { say.info('Aucune vidéo produite.'); return; }
    console.log(`${c.b}${files.length} vidéo(s)${c.r}\n`);
    for (const f of files) {
      const st = fs.statSync(path.join(DIRS.output, f));
      console.log(`  ${c.gold}▸${c.r} ${f}\n    ${c.grey}${(st.size / 1e6).toFixed(1)} Mo · ${st.mtime.toLocaleString('fr-FR')}${c.r}`);
    }
    console.log();
    return;
  }

  if (a.serve) {
    if (a.port) process.env.PORT = String(a.port);
    say.banner();
    require('./server.js');
    return;
  }

  say.banner();

  // Démarrage : état du moteur en une ligne
  const L = await llm.status();
  const engine = L.ollama.available
    ? `${c.green}${L.ollama.best}${c.r}${L.ollama.reasoningModel ? ' (raisonnement)' : ''}`
    : L.openaiCompat ? `${c.green}LLM local${c.r}`
      : L.remote ? `${c.green}LLM distant${c.r}`
        : `${c.gold}AfroWriter local${c.r}`;
  say.kv('Moteur de script', engine);
  say.kv('Voix off', tts.availableProviders().filter(v => v !== 'silence').join(', '));
  if (a.social || a.accounts) {
    const S = await social.toolStatus();
    say.kv('Scraping', `yt-dlp ${S['yt-dlp'].available ? '✓' : '✗'} · gallery-dl ${S['gallery-dl'].available ? '✓' : '✗'}`);
    const blocked = S.platforms.filter(p => p.needsCookies && !p.ready).map(p => p.label);
    if (blocked.length) say.warn(`Sessions manquantes : ${blocked.join(', ')} (importez des cookies)`);
  }

  /* Mode continu */
  if (a.watch) {
    const every = Number(a.every) || 180;
    config.save({
      autopilot: {
        enabled: true, intervalMinutes: every, perRun: Number(a.count) || 1,
        format: a.format || 'landscape', style: a.style || 'ecofin',
        targetMinutes: Number(a.minutes) || 5,
        thumbnail: a.thumbnail === true || a.thumbnail === 'true',
      },
    });
    say.step(1, 1, `Production en continu — un cycle toutes les ${every} min`);
    say.info('Ctrl+C pour arrêter.');
    autopilot.start();
    setInterval(() => {
      const s = autopilot.status();
      if (s.produced[0]) say.info(`Dernière production : ${s.produced[0].topic}`);
    }, every * 60000);
    return;
  }

  /* Mode auto : N sujets depuis la veille */
  if (a.auto) {
    const count = Number(a.count) || 1;
    say.step(1, 2, 'Veille & choix des sujets');
    const topics = await pickTopics(count, a);
    say.step(2, 2, `Production de ${topics.length} vidéo(s)`);
    let okCount = 0;
    for (const t of topics) {
      const brief = briefFromArgs(a, t.topic);
      brief.angle = brief.angle || t.angle;
      brief.sourceItems = t.sourceItems || [];
      const r = await produce(brief);
      if (r) okCount++;
    }
    say.ok(`${okCount}/${topics.length} vidéo(s) produite(s) — ${DIRS.output}`);
    if (a.strict && okCount < topics.length) throw new Error('Au moins une production refusée en mode strict.');
    return;
  }

  /* Mode direct : un sujet */
  let topic = typeof a.topic === 'string' ? a.topic : a._.join(' ').trim();
  if (!topic) {
    say.info('Aucun sujet fourni — sélection automatique depuis la veille.');
    const [t] = await pickTopics(1, a);
    topic = t.topic;
    a.__srcItems = t.sourceItems;
  }
  const brief = briefFromArgs(a, topic);
  if (a.__srcItems) brief.sourceItems = a.__srcItems;
  const result = await produce(brief);
  if (!result && (a.strict || brief.requireVerifiedMedia)) {
    throw new Error('Production refusée : médias réels vérifiés et QC requis avant livraison.');
  }
}

function cliKeepsProcessAlive(argv = process.argv) {
  return (argv || []).includes('--serve') || (argv || []).includes('--watch');
}

/** Flush stdout/stderr, puis terminer même si un worker a laissé un handle ouvert. */
function finalizeProcess(code = process.exitCode || 0) {
  const exitCode = Number.isInteger(Number(code)) ? Number(code) : 0;
  let pending = 2;
  let finished = false;
  const exit = () => {
    if (finished) return;
    finished = true;
    clearTimeout(watchdog);
    process.exit(exitCode);
  };
  const watchdog = setTimeout(exit, 1200);
  const flushed = () => { if (--pending <= 0) setImmediate(exit); };
  for (const stream of [process.stdout, process.stderr]) {
    try { stream.write('', flushed); } catch (error) { flushed(); }
  }
}

function runCli(entry = main, argv = process.argv) {
  const keepAlive = cliKeepsProcessAlive(argv);
  return Promise.resolve().then(entry).then(() => {
    if (!keepAlive) finalizeProcess(process.exitCode || 0);
  }, error => {
    say.err(error && error.stack ? error.stack.split('\n').slice(0, 3).join('\n') : String(error));
    finalizeProcess(1);
  });
}

if (require.main === module) runCli();

module.exports = { main, produce, pickTopics, doctor, briefFromArgs, cliKeepsProcessAlive, finalizeProcess, runCli };
