'use strict';
/**
 * COUCHE SaaS — routes d'authentification, tableau de bord, file de rendu.
 * Montée sur le serveur Express existant (server.js).
 */
const fs = require('fs');
const path = require('path');
const express = require('express');

const db = require('./db');
const auth = require('./auth');
const queue = require('./queue');
const storage = require('./storage');
const pipeline = require('./pipeline');
const productionEngine = require('./productionEngine');
const llm = require('./llm');
const social = require('./social');
const { DIRS, logger, clamp } = require('./util');

const log = logger('webapp');
const router = express.Router();

const ok = (res, data) => res.json({ ok: true, ...data });
const wrap = fn => (req, res) => Promise.resolve(fn(req, res)).catch(e => {
  const code = e.status || 500;
  if (code >= 500) log.error(e.message);
  res.status(code).json({ ok: false, error: e.message || 'Erreur serveur', code: e.code });
});

/* ────────────────────────── Authentification ────────────────────────── */

router.post('/auth/register', wrap(async (req, res) => {
  if (process.env.DISABLE_SIGNUP === '1') {
    throw Object.assign(new Error('Les inscriptions sont fermées.'), { status: 403 });
  }
  const { email, password, name } = req.body || {};
  const user = await auth.register({ email, password, name });
  const full = await db.findUserByEmail(email);
  const token = await auth.signToken(full);
  res.cookie(auth.COOKIE, token, auth.cookieOptions());
  ok(res, { user: auth.publicUser(full), token });
}));

router.post('/auth/login', wrap(async (req, res) => {
  const { email, password } = req.body || {};
  const user = await auth.login({ email, password });
  const token = await auth.signToken(user);
  res.cookie(auth.COOKIE, token, auth.cookieOptions());
  ok(res, { user: auth.publicUser(user), token });
}));

router.post('/auth/logout', (req, res) => {
  res.clearCookie(auth.COOKIE, { path: '/' });
  ok(res, { loggedOut: true });
});

router.get('/auth/me', wrap(async (req, res) => {
  if (!req.user) return ok(res, { user: null });
  const [stats, todayCount] = await Promise.all([
    db.stats(req.user.id),
    db.countTodayVideos(req.user.id),
  ]);
  ok(res, {
    user: auth.publicUser(req.user),
    stats,
    quota: { used: todayCount, limit: req.user.quota_daily, remaining: Math.max(0, req.user.quota_daily - todayCount) },
  });
}));

// Login/register/me are the only public application endpoints. A worker
// token is narrowly allowed for its dedicated render endpoint below.
router.use((req, res, next) => {
  if (req.method === 'POST' && req.path === '/motion/renders' && jetonMotionOk(req)) return next();
  return auth.required(req, res, next);
});

/* ────────────────────────── Vidéos (dashboard) ────────────────────────── */

router.get('/videos', auth.required, wrap(async (req, res) => {
  const videos = await db.listVideos(req.user.id, {
    limit: clamp(Number(req.query.limit) || 50, 1, 100),
    offset: Number(req.query.offset) || 0,
  });
  ok(res, { videos: videos.map(v => shapeVideo(v, false, req)) });
}));

router.get('/videos/:id', auth.required, wrap(async (req, res) => {
  const v = await db.getVideo(req.params.id);
  if (!v || v.user_id !== req.user.id) {
    throw Object.assign(new Error('Vidéo introuvable.'), { status: 404 });
  }
  ok(res, { video: shapeVideo(v, true, req), queue: queue.eta(v.id) });
}));

router.delete('/videos/:id', auth.required, wrap(async (req, res) => {
  queue.cancel(req.params.id);
  const v = await db.getVideo(req.params.id);
  if (v && v.user_id === req.user.id) {
    await db.deleteVideo(req.params.id, req.user.id);
  }
  ok(res, { deleted: true });
}));

router.post('/videos/:id/cancel', auth.required, wrap(async (req, res) => {
  const v = await db.getVideo(req.params.id);
  if (!v || v.user_id !== req.user.id) throw Object.assign(new Error('Introuvable.'), { status: 404 });
  const r = queue.cancel(req.params.id);
  if (r === 'dequeued') await db.updateVideo(v.id, { status: 'cancelled', step: 'Annulé' });
  ok(res, { cancelled: r || false });
}));

/* Régénérer après production à partir du storyboard conservé. Aucun chemin
 * fourni par HTTP n'est accepté : seul le propriétaire peut utiliser les
 * médias du projet. Le module sérialise tous les rendus Chrome. */
const thumbnailsEnCours = new Set();
router.post('/videos/:id/thumbnails', auth.required, wrap(async (req, res) => {
  const v = await db.getVideo(req.params.id);
  if (!v || v.user_id !== req.user.id) throw Object.assign(new Error('Vidéo introuvable.'), { status: 404 });
  const p = pipeline.loadProject(v.id);
  if (!p || !p.result || !p.result.video) throw Object.assign(new Error('Projet ou vidéo locale introuvable.'), { status: 404 });
  if (p.status !== 'done' || pipeline.isRunning(v.id) || thumbnailsEnCours.has(v.id)) {
    throw Object.assign(new Error('La production ou les miniatures sont déjà en cours.'), { status: 409 });
  }
  const body = req.body || {};
  const miniature = require('./thumbnail');
  const titre = body.title === undefined || body.title === '' ? undefined : miniature.titreValide(body.title);
  const formats = body.formats === undefined ? undefined : miniature.formatsValides(body.formats);
  thumbnailsEnCours.add(v.id);
  try {
    const r = await miniature.genererPourProjet(p, { titre, formats });
    // Le sidecar décrit ce rendu : ne pas conserver un ancien format associé
    // à une autre photo ou un autre titre lors d'une régénération partielle.
    p.result.thumbnails = r.fichiers;
    p.result.thumbnailSources = r.sources;
    p.result.thumbnailManifest = r.manifest;
    p.result.thumbnailTitle = r.titre;
    p.result.thumbnailError = null;
    pipeline.saveProject(p);
    const up = await storage.uploadBundle({ thumbnails: r.fichiers, thumbnailSources: r.sources }, req.user.id, v.id);
    let engine = v.engine;
    if (typeof engine === 'string') { try { engine = JSON.parse(engine); } catch (_) { engine = {}; } }
    engine = engine && typeof engine === 'object' ? engine : {};
    engine = { ...engine, thumbnailUrls: up.thumbnail_urls || {},
      thumbnailSourcesUrl: up.thumbnail_sources_url || null, thumbnailError: null };
    await db.updateVideo(v.id, { engine });
    const shaped = shapeVideo({ ...v, engine }, true, req);
    ok(res, { title: r.titre, thumbnailUrls: shaped.thumbnailUrls, thumbnailSourcesUrl: shaped.thumbnailSourcesUrl });
  } finally { thumbnailsEnCours.delete(v.id); }
}));

/**
 * Création d'une vidéo : on répond IMMÉDIATEMENT avec un identifiant,
 * puis le client interroge /videos/:id pour la progression.
 */
router.post('/videos', auth.required, wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.topic || !String(b.topic).trim()) {
    throw Object.assign(new Error('Indiquez un sujet.'), { status: 400 });
  }

  // Quota journalier
  const used = await db.countTodayVideos(req.user.id);
  if (used >= req.user.quota_daily) {
    throw Object.assign(
      new Error(`Quota atteint : ${req.user.quota_daily} vidéos par 24 h.`),
      { status: 429, code: 'QUOTA' });
  }

  // Limite technique explicite (pas de plafond Shorts appliqué aux documentaires).
  const maxMin = Math.max(3, Number(process.env.MAX_MINUTES) || 120);
  const formatInput = String(b.format || 'auto').toLowerCase();
  const validFormats = ['auto', 'landscape', 'vertical'];
  if (!validFormats.includes(formatInput)) {
    throw Object.assign(new Error('Format invalide : choisissez automatique, vertical ou horizontal.'), { status: 400, code: 'INVALID_FORMAT' });
  }
  const durationAuto = b.dureeAuto === true || b.minutes === undefined || b.minutes === null || b.minutes === '' || b.minutes === 'auto';
  const requestedMinutes = durationAuto ? null : Number(b.minutes);
  if (!durationAuto && (!Number.isFinite(requestedMinutes) || requestedMinutes < 0.5 || requestedMinutes > maxMin)) {
    throw Object.assign(new Error(`Durée invalide : indiquez une durée positive jusqu’à ${maxMin} minutes, ou laissez le rédacteur décider.`), { status: 400, code: 'INVALID_DURATION' });
  }
  if (!durationAuto && formatInput === 'vertical' && requestedMinutes > 3) {
    throw Object.assign(new Error('Un Short vertical est limité à 3 minutes. Choisissez le format horizontal pour une vidéo plus longue.'), { status: 400, code: 'SHORTS_DURATION_LIMIT' });
  }
  const brief = {
    topic: String(b.topic).slice(0, 300),
    angle: String(b.angle || '').slice(0, 300),
    format: formatInput,
    formatAuto: formatInput === 'auto',
    style: ['ecofin', 'brut', 'moneyradar', 'doc', 'bankable', 'impact', 'cinema', 'viral'].includes(b.style) ? b.style : 'ecofin',
    minutes: requestedMinutes == null ? undefined : requestedMinutes,
    dureeAuto: durationAuto,
    quality: process.env.FORCE_QUALITY || (['draft', 'high', 'max'].includes(b.quality) ? b.quality : 'draft'),
    captionMode: b.captionMode || '',
    fitMode: ['auto', 'crop', 'blur'].includes(b.fitMode) ? b.fitMode : 'auto',
    creditCorner: b.creditCorner || 'bottom-right',
    creditSize: b.creditSize || 'small',
    creditPrefix: b.creditPrefix !== undefined ? String(b.creditPrefix) : 'Source :',
    music: b.music !== false,
    musicMood: b.musicMood || 'ecodoc',
    watermark: b.watermark !== false,
    kenburns: b.kenburns !== false,
    broll: b.broll !== false,
    progressBar: !!b.progressBar,
    thumbnail: b.thumbnail === true,
    thumbnailTitle: b.thumbnailTitle ? require('./thumbnail').titreValide(b.thumbnailTitle) : '',
    social: !!b.social,
    socialPlatforms: Array.isArray(b.socialPlatforms) && b.socialPlatforms.length
      ? b.socialPlatforms : ['archive', 'mastodon'],
    socialRatio: clamp(Number(b.socialRatio) || 0.3, 0.05, 0.8),
    socialAccounts: Array.isArray(b.socialAccounts) ? b.socialAccounts.slice(0, 5) : [],
    socialBudgetMs: Number(process.env.SOCIAL_BUDGET_MS) || 120000,
    sourceUrls: Array.isArray(b.sourceUrls) ? b.sourceUrls.slice(0, 5) : [],
    sourceItems: Array.isArray(b.sourceItems) ? b.sourceItems.slice(0, 8) : [],
    language: b.language || 'fr',
    visionProvider: String(b.visionProvider || 'auto').slice(0, 40),
    visionModel: String(b.visionModel || 'auto').slice(0, 120),
    /* ── CHAMPS PERDUS EN ROUTE ───────────────────────────────────────
     * Cette route ne recopie PAS `req.body` : elle reconstruit le brief
     * champ par champ, en liste blanche. Tout champ absent de cette liste
     * est donc silencieusement supprimé, même s'il est correctement
     * envoyé par l'interface et correctement lu par le pipeline.
     *
     * C'est ce qui s'est produit pour le choix de voix : le sélecteur
     * envoyait bien 'F', `resolveVoiceLock` savait l'exploiter, mais la
     * valeur n'arrivait jamais — d'où « Voix verrouillée : Rémy » alors
     * que la voix féminine avait été demandée.
     * `consignes` et `scriptFourni` subissaient exactement le même sort
     * sur ce chemin. */
    voiceGender: ['M', 'F'].includes(String(b.voiceGender || '').toUpperCase())
      ? String(b.voiceGender).toUpperCase() : '',
    voiceId: String(b.voiceId || '').slice(0, 80),
    /* Revue des médias : le réglage global (`mediaReview`) décide par
     * défaut. Une demande explicite de la requête doit pouvoir le forcer
     * ou le couper — sans ce champ, la liste blanche la perdait en route
     * et le réglage gagnait toujours. */
    review: typeof b.review === 'boolean' ? b.review : undefined,
    consignes: String(b.consignes || '').slice(0, 2000),
    scriptFourni: String(b.scriptFourni || '').slice(0, 40000),
  };

  // 1) Projet moteur (fichiers) + 2) enregistrement Neon
  const project = productionEngine.createProject(brief);
  await db.createVideo({ id: project.id, userId: req.user.id, topic: brief.topic, brief });
  await db.logUsage(req.user.id, 'video.create', { topic: brief.topic, format: brief.format });

  // 3) mise en file
  const q = queue.enqueue({
    id: project.id,
    userId: req.user.id,
    run: async ({ onCancelable }) => runJob(project.id, req.user.id, onCancelable),
  });

  ok(res, { video: { id: project.id, status: 'queued', topic: brief.topic }, queue: q });
}));

/**
 * Exécution d'un rendu : synchronise la progression du pipeline vers Neon
 * pour que le polling du frontend soit fidèle.
 */
/**
 * Reprise après validation humaine, AVEC le miroir vers la base.
 *
 * Défaut corrigé : la route `/approve` appelait `pipeline.resumeFromReview()`
 * directement, en contournant `runJob`. Or c'est `runJob` qui installe le
 * miroir « fichier projet → base », et c'est la base que lit `/api/videos`.
 * Résultat mesuré en production : le montage tournait réellement (visible
 * dans les logs) mais la base restait figée sur `awaiting_review`. La carte
 * ne bougeait plus, et la vidéo terminée n'apparaissait jamais — elle
 * existait pourtant sur le disque.
 *
 * On réutilise donc exactement le même chemin que la production initiale.
 */
async function reprendreApresRevue(projectId, userId, onCancelable) {
  onCancelable(() => pipeline.cancel(projectId));
  return _executer(projectId, userId, async () => {
    const project = pipeline.loadProject(projectId);
    if (!project || project.status !== 'awaiting_review') throw new Error('projet pas en attente de validation');
    project.mediaReview = { ...(project.mediaReview || {}), pending: false, reviewedAt: new Date().toISOString() };
    pipeline.saveProject(project);
    return productionEngine.run(projectId, { stages: ['render'] });
  });
}

async function runJob(projectId, userId, onCancelable) {
  onCancelable(() => pipeline.cancel(projectId));
  return _executer(projectId, userId, () => productionEngine.run(projectId));
}

/* Corps commun aux deux entrées : miroir vers la base, gestion de la pause
 * de validation, téléversement et écriture du résultat. `lancer` est la
 * seule différence — `pipeline.run` au premier passage,
 * `pipeline.resumeFromReview` après approbation. */
async function _executer(projectId, userId, lancer) {
  // Miroir périodique : pipeline (fichier JSON) -> Neon
  const mirror = setInterval(async () => {
    try {
      const p = pipeline.loadProject(projectId);
      if (!p) return;
      /* `awaiting_review` doit être reporté TEL QUEL : le ramener à
       * `running` ferait disparaître les boutons de validation du
       * tableau de bord pendant que le pipeline attend justement un
       * clic — l'utilisateur n'aurait aucun moyen d'approuver. */
      const etat = ['done', 'error', 'awaiting_review'].includes(p.status)
        ? p.status : 'running';
      await db.updateVideo(projectId, {
        status: etat,
        progress: Number(p.progress) || 0,
        step: String(p.step || '').slice(0, 200),
        title: p.script ? String(p.script.title).slice(0, 300) : null,
      });
    } catch (e) { /* le miroir ne doit jamais interrompre le rendu */ }
  }, 2500);

  try {
    await lancer();
    const p = pipeline.loadProject(projectId);
    clearInterval(mirror);

    /* ── PAUSE DE VALIDATION : CE N'EST PAS UN ÉCHEC ───────────────────
     * Depuis que MEDIA_REVIEW est actif par défaut, `pipeline.run()`
     * rend la main AVANT le montage, avec le statut `awaiting_review`
     * et donc SANS `result`. Ce chemin traitait cette absence comme une
     * erreur : la file affichait « Rendu sans résultat » et le projet
     * basculait en échec, alors que les 25 plans étaient prêts et
     * n'attendaient qu'un clic.
     *
     * On reconnaît donc explicitement cet état d'attente et on le
     * reporte tel quel dans la base : la carte du tableau de bord
     * affiche « Validation requise » et le bouton de revue apparaît. */
    if (p.status === 'awaiting_review') {
      await db.updateVideo(projectId, {
        status: 'awaiting_review',
        progress: Number(p.progress) || 0.6,
        step: String(p.step || 'Validation des médias').slice(0, 200),
        title: p.script ? String(p.script.title).slice(0, 300) : null,
        error: null,
      });
      return p;
    }

    /* ── DIRE LA VRAIE CAUSE ───────────────────────────────────────────
     * `pipeline.run()` ne lève pas : il consigne l'échec dans le projet
     * (`status: 'error'`, `error: ...`) et rend la main. Ici, l'absence de
     * résultat était traduite par « Rendu sans résultat » — un message qui
     * n'apprend rien et qui a masqué un vrai plantage :
     *   TypeError: mediaLib.estCulinaire is not a function  (pipeline.js:2038)
     * L'utilisateur voyait « Rendu sans résultat » après 13 minutes de
     * production, sans la ligne utile. On remonte donc l'erreur du projet. */
    if (!p.result) {
      if (p.status === 'error' || p.status === 'cancelled') {
        const e = new Error(p.error || 'Production interrompue');
        e.code = p.status === 'cancelled' ? 'CANCELLED' : 'PIPELINE';
        throw e;
      }
      throw new Error('Rendu sans résultat');
    }

    // Téléversement vers le stockage objet (le disque est éphémère)
    const up = await storage.uploadBundle(p.result, userId, projectId);

    await db.updateVideo(projectId, {
      status: 'done', progress: 1, step: 'Terminé', error: null,
      title: p.script.title,
      duration: p.result.duration,
      size_bytes: p.result.size,
      video_url: up.video_url || ('/output/' + encodeURIComponent(p.result.videoName)),
      thumb_url: up.thumb_url || null,
      srt_url: up.srt_url || null,
      meta_url: up.meta_url || null,
      storage: up.storage,
      script: {
        title: p.script.title, description: p.script.description,
        tags: p.script.tags, thumbnailText: p.script.thumbnailText,
        stats: p.script.stats,
      },
      credits: p.credits || [],
      engine: p.brief.thumbnail ? {
        ...(p.script.engine && typeof p.script.engine === 'object' ? p.script.engine : {}),
        thumbnailUrls: up.thumbnail_urls || {},
        thumbnailSourcesUrl: up.thumbnail_sources_url || null,
        thumbnailError: p.result.thumbnailError || null,
      } : (p.script.engine || null),
    });
    await db.logUsage(userId, 'video.done', { id: projectId, duration: p.result.duration });

    // Le mode desktop conserve également les fichiers intermédiaires utiles
    // à la reprise; le nettoyage borné ne s'applique qu'au mode hébergé.
    if (process.env.AFROSPEAK_LOCAL_MODE !== '1') {
      storage.pruneWork(p.workDir);
      if (up.storage === 's3') storage.pruneLocal({ keep: 2, maxBytes: 5e8 });
      else storage.pruneLocal({ keep: 6, maxBytes: 1.5e9 });
    }
  } catch (e) {
    clearInterval(mirror);
    throw e;
  }
}

/**
 * Base publique de CE backend.
 * Le frontend vit sur Vercel : une URL relative comme « /output/x.mp4 »
 * y serait résolue sur le domaine Vercel, où le fichier n'existe pas —
 * le rewrite SPA renvoie alors index.html, d'où un « téléchargement »
 * de HTML et un bouton « Voir » qui ramène à l'accueil.
 */
function publicBase(req) {
  const fromEnv = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').trim();
  if (fromEnv) return fromEnv.replace(/\/$/, '');
  if (req) {
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    if (host) return proto + '://' + host;
  }
  return '';
}

/** Rend absolue une URL locale ; laisse intacte une URL déjà complète (R2). */
function absolutize(url, base) {
  if (!url) return url;
  if (/^https?:\/\//i.test(url)) return url;
  if (!base) return url;
  return base + (url.startsWith('/') ? url : '/' + url);
}

function shapeVideo(v, full = false, req = null) {
  const b = publicBase(req);
  let eng = v.engine;
  if (typeof eng === 'string') { try { eng = JSON.parse(eng); } catch (_) { eng = {}; } }
  eng = eng && typeof eng === 'object' ? eng : {};
  const thumbnailUrls = Object.fromEntries(Object.entries(eng.thumbnailUrls || {}).map(([f, u]) => [f, absolutize(u, b)]));
  const project = pipeline.loadProject(v.id);
  const base = {
    id: v.id, topic: v.topic, title: v.title, status: v.status,
    progress: Number(v.progress) || 0, step: v.step, error: v.error,
    format: v.format, style: v.style,
    duration: v.duration ? Number(v.duration) : null,
    size: v.size_bytes ? Number(v.size_bytes) : null,
    videoUrl: absolutize(v.video_url, b),
    thumbUrl: absolutize(v.thumb_url, b),
    thumbnailUrls, thumbnailSourcesUrl: absolutize(eng.thumbnailSourcesUrl, b),
    thumbnailError: eng.thumbnailError || null,
    srtUrl: absolutize(v.srt_url, b),
    metaUrl: absolutize(v.meta_url, b),
    downloadUrl: v.video_url && !/^https?:/i.test(v.video_url)
      ? absolutize(v.video_url, b) + '?download=1'
      : absolutize(v.video_url, b),
    storage: v.storage, ephemeral: v.storage !== 's3',
    engine: v.engine, createdAt: v.created_at, updatedAt: v.updated_at,
    sourceCoverage: project && project.sourceCoverage || null,
    visionPreflight: project && project.visionPreflight || null,
  };
  if (full) { base.script = v.script; base.credits = v.credits; base.brief = v.brief; }
  return base;
}

/* ══════════ §2 · SUJETS TENDANCES — deux flux ══════════ */

const intelligence = require('./intelligence');

/**
 * GET /api/trends   (alias : /api/trending)
 *   ?stream=all|actualite|conscientisation
 *   ?limit=12  ?refresh=1
 */
async function trendsHandler(req, res) {
  const r = await intelligence.inspire({
    stream: ['all', 'actualite', 'conscientisation'].includes(req.query.stream)
      ? req.query.stream : 'all',
    limit: clamp(Number(req.query.limit) || 12, 1, 24),
    refresh: req.query.refresh === '1',
  });
  ok(res, r);
}
router.get('/trends', wrap(trendsHandler));
router.get('/trending', wrap(trendsHandler));   // compatibilité frontend

/**
 * §5 · GET /api/trends/history — sujets déjà vus, conservés sur disque.
 *   ?stream=all|actualite|conscientisation  ?limit=60
 * Permet à l'interface d'afficher l'ancien ET le nouveau après un F5.
 */
router.get('/trends/history', wrap(async (req, res) => {
  ok(res, intelligence.historique({
    stream: ['all', 'actualite', 'conscientisation'].includes(req.query.stream)
      ? req.query.stream : 'all',
    limit: clamp(Number(req.query.limit) || 60, 1, 200),
  }));
}));

/** Corpus de conscientisation seul (histoire, figures, souveraineté). */
router.get('/consciousness', wrap(async (req, res) => {
  ok(res, await intelligence.consciousness({
    limit: clamp(Number(req.query.limit) || 8, 1, 24),
    theme: req.query.theme || null,
    fresh: req.query.fresh === '1',
  }));
}));

/* ══════════ §6 · ALIAS D'API (cahier des charges) ══════════ */

/** POST /api/generate — alias de POST /api/videos */
router.post('/generate', function (req, res, next) {
  req.url = '/videos';
  router.handle(req, res, next);
});

/** GET /api/status/:id — état condensé pour le polling du frontend */
router.get('/status/:id', auth.required, wrap(async (req, res) => {
  const v = await db.getVideo(req.params.id);
  if (!v || v.user_id !== req.user.id) {
    throw Object.assign(new Error('Vidéo introuvable.'), { status: 404 });
  }
  const q = queue.eta(v.id);
  const project = pipeline.loadProject(v.id);
  const stages = project && Array.isArray(project.stageHistory) ? project.stageHistory : [];
  const phase = stages.length ? stages[stages.length - 1].name : String(v.step || 'En file');
  const p = Number(v.progress) || 0;
  ok(res, {
    id: v.id, status: v.status, progress: p, step: v.step, error: v.error,
    phase, phases: stages, phaseIndex: Math.max(0, stages.length - 1), stageEvents: stages,
    logs: project ? (project.logs || []).slice(-80) : [],
    mediaVerification: project && project.mediaVerification || null,
    queue: q,
    result: v.status === 'done' ? (function () {
      const bb = publicBase(req);
      return {
        videoUrl: absolutize(v.video_url, bb),
        downloadUrl: v.video_url && !/^https?:/i.test(v.video_url)
          ? absolutize(v.video_url, bb) + '?download=1'
          : absolutize(v.video_url, bb),
        thumbUrl: absolutize(v.thumb_url, bb),
        srtUrl: absolutize(v.srt_url, bb),
        metaUrl: absolutize(v.meta_url, bb),
        duration: v.duration, size: v.size_bytes ? Number(v.size_bytes) : null,
      };
    })() : null,
  });
}));

/* ────────────────────────── Santé plateforme ────────────────────────── */

router.get('/platform', wrap(async (req, res) => {
  const [l, s] = await Promise.all([
    llm.status().catch(() => ({ ready: false })),
    Promise.resolve(storage.status()),
  ]);
  let socialTools = null;
  try { socialTools = await social.toolStatus(); } catch (e) {}
  let voice = null;
  try { voice = await require('./edgetts').status(); } catch (e) {}
  ok(res, {
    db: db.status(),
    storage: s,
    llm: {
      ready: l.ready, activeSource: l.activeSource, candidateSource: l.candidateSource || null,
      readiness: l.readiness || 'unknown', inferenceVerified: !!l.inferenceVerified,
      cloudReady: l.cloudReady || [],
      ollama: l.ollama ? { available: l.ollama.available, best: l.ollama.best, disabled: l.ollama.disabled } : null,
      install: l.install || null,
    },
    queue: queue.size(),
    voice,
    social: socialTools ? {
      ytdlp: socialTools['yt-dlp'].available,
      gallerydl: socialTools['gallery-dl'].available,
      platforms: socialTools.platforms.map(p => ({ id: p.id, label: p.label, ready: p.ready, needsCookies: p.needsCookies })),
    } : null,
    limits: {
      maxMinutes: Math.max(3, Number(process.env.MAX_MINUTES) || 120),
      quality: process.env.FORCE_QUALITY || null,
      signupOpen: process.env.DISABLE_SIGNUP !== '1',
    },
  });
}));


/* ────────────────────────── Motion Design 2.5D ──────────────────────────
 * Pilote le moteur Remotion auto-hébergé (dossier motion/).
 * - lectures ouvertes à l'UI connectée ;
 * - le POST accepte soit un utilisateur connecté, soit un jeton worker
 *   (x-motion-token) pour le mode délégation entre instances ;
 * - la progression passe par la file et la base existantes : le frontend
 *   n'a aucun nouveau mécanisme de polling à apprendre.
 */
const motion = require('./motion');

function jetonMotionOk(req) {
  const t = process.env.MOTION_WORKER_TOKEN || '';
  return !!t && req.headers['x-motion-token'] === t;
}

router.get('/motion/capacite', wrap(async (req, res) => {
  ok(res, { capacite: motion.capacite() });
}));

router.get('/motion/shots', wrap(async (req, res) => {
  ok(res, { shots: motion.listShots(), capacite: motion.capacite(), styles: motion.listStyles() });
}));

router.get('/motion/renders', auth.required, wrap(async (req, res) => {
  ok(res, { rendus: await motion.listRendus(req.user.id, clamp(Number(req.query.limit) || 30, 1, 100)) });
}));

router.post('/motion/renders', wrap(async (req, res) => {
  if (!req.user && !jetonMotionOk(req)) {
    throw Object.assign(new Error('Authentification requise.'), { status: 401 });
  }
  const b = req.body || {};
  const r = motion.creerRendu({
    style: typeof req.body.style === 'string' && req.body.style ? String(req.body.style) : null,
    logo: req.body.logo === true,
    userId: req.user ? req.user.id : 'worker',
    shotId: String(b.shotId || ''),
    formats: Array.isArray(b.formats) ? b.formats : null,
    voix: b.voix !== false,
  });
  ok(res, { video: { id: r.id, status: 'queued' }, queue: r.queue });
}));

/** Statut brut pour le polling worker↔worker (jeton exigé). */
router.get('/motion/job/:id', wrap(async (req, res) => {
  if (!jetonMotionOk(req)) throw Object.assign(new Error('Jeton worker requis.'), { status: 401 });
  const s = await motion.statut(req.params.id);
  if (!s) throw Object.assign(new Error('Introuvable.'), { status: 404 });
  ok(res, s);
}));

/** Rapatriement binaire des fichiers d'un job worker (jeton exigé). */
router.get('/motion/fichier/:id', wrap(async (req, res) => {
  if (!jetonMotionOk(req)) throw Object.assign(new Error('Jeton worker requis.'), { status: 401 });
  const name = path.basename(String(req.query.name || ''));
  if (!/^motion-.+\.(mp4|srt)$/.test(name)) {
    throw Object.assign(new Error('Nom de fichier refusé.'), { status: 400 });
  }
  res.sendFile(path.join(DIRS.output, name));
}));

module.exports = { router, runJob, reprendreApresRevue, shapeVideo, publicBase, absolutize };
