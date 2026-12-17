'use strict';
/**
 * AfroSpeak Studio — serveur.
 * API REST + SSE de progression + interface web.
 */
// Le .env doit être lu AVANT tout autre module : config.js lit process.env
// dès son chargement, et lirait sinon un environnement encore vide.
require('./lib/env').chargerEnv();

const express = require('express');
const fs = require('fs');
const path = require('path');
const os = require('os');

const util = require('./lib/util');
const { DIRS, ensureDirs, logger } = util;
ensureDirs();

const config = require('./lib/config');
// Réglages de production (interface) → variables d'environnement, dès le
// démarrage. Le .env reste prioritaire : on ne comble que le non-défini.
config.appliquerProduction();

/* ── DNS : cache global puis préchauffage ────────────────────────────
 * Sous WSL2, le proxy DNS de l'hôte perd sa première requête : mesuré,
 * chaque résolution coûte ~1 s même après réglage de /etc/resolv.conf.
 *
 * `installerCacheGlobal()` est posé EN PREMIER et de façon SYNCHRONE :
 * il intercepte `dns.lookup`, donc toute résolution du process — y
 * compris celles de `fetch()`, qui ignorait complètement notre cache.
 * Il doit être en place avant la moindre requête réseau, sinon les
 * premières la repaient.
 *
 * Mesuré avec un résolveur simulé à 1 s : 3 requêtes coûtaient 2289 ms,
 * elles coûtent 49 ms une fois le cache installé et préchauffé. */
if (require.main === module) {
  require('./lib/reseau').installerCacheGlobal();
  (async () => {
    const reseau = require('./lib/reseau');
    const dire = m => console.log('[reseau] ' + m);
    await reseau.verifierResolveur(dire).catch(() => {});
    await reseau.prechauffer(dire).catch(() => {});
  })();
}
const presets = require('./lib/presets');
const sources = require('./lib/sources');
const scriptwriter = require('./lib/scriptwriter');
const mediaLib = require('./lib/media');
const tts = require('./lib/tts');
const pipeline = require('./lib/pipeline');
const productionEngine = require('./lib/productionEngine');
const autopilot = require('./lib/autopilot');
const social = require('./lib/social');
const llm = require('./lib/llm');
const db = require('./lib/db');
const auth = require('./lib/auth');
const storage = require('./lib/storage');
const queue = require('./lib/queue');
const webapp = require('./lib/webapp');
const music = require('./lib/music');

const log = logger('server');
const app = express();
const PORT = process.env.PORT || 7860;
// Desktop/local-first installs must not expose the studio to the LAN by
// accident. Hosted deployments can bind publicly via NODE_ENV=production or
// an explicit AFROSPEAK_HOST setting.
const HOST = process.env.AFROSPEAK_HOST || (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');

app.use(express.json({ limit: '25mb' }));

/* ══════════ CORS — le frontend Vercel appelle ce backend Render ══════════
 * ALLOWED_ORIGINS : liste blanche séparée par des virgules.
 * Vide = tout autorisé (pratique en développement, à restreindre en prod).
 */
const ALLOWED = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    let parsedOrigin = null;
    try { parsedOrigin = new URL(origin); } catch (_) { /* reject malformed browser origins */ }
    const localMode = process.env.AFROSPEAK_LOCAL_MODE === '1';
    const requestHost = String(req.headers.host || '').toLowerCase();
    const loopbackOrigin = !!parsedOrigin && parsedOrigin.protocol === 'http:'
      && ['localhost', '127.0.0.1', '[::1]', '::1'].includes(parsedOrigin.hostname.toLowerCase())
      && parsedOrigin.host.toLowerCase() === requestHost;
    const allow = localMode ? loopbackOrigin : (!!parsedOrigin && (!ALLOWED.length
      || ALLOWED.includes(origin)
      || ALLOWED.some(a => a.startsWith('*.') && origin.endsWith(a.slice(1)))
      || /\.vercel\.app$/.test(parsedOrigin.hostname)));
    if (localMode && !allow && !['GET', 'HEAD'].includes(req.method)) {
      return res.status(403).json({ ok: false, error: 'Origine interdite en mode studio local.' });
    }
    if (allow) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    }
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  res.setHeader('Access-Control-Expose-Headers', 'X-AfroSpeak-Token');
  res.setHeader('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

/* Cookies (implémentation minimale : pas de dépendance supplémentaire) */
app.use((req, res, next) => {
  res.cookie = (name, value, opts = {}) => {
    const parts = [`${name}=${encodeURIComponent(value)}`];
    if (opts.maxAge) parts.push(`Max-Age=${Math.floor(opts.maxAge / 1000)}`);
    parts.push(`Path=${opts.path || '/'}`);
    if (opts.httpOnly) parts.push('HttpOnly');
    if (opts.secure) parts.push('Secure');
    if (opts.sameSite) parts.push(`SameSite=${opts.sameSite}`);
    const prev = res.getHeader('Set-Cookie');
    const val = parts.join('; ');
    res.setHeader('Set-Cookie', prev ? [].concat(prev, val) : val);
    return res;
  };
  res.clearCookie = (name, opts = {}) => {
    res.setHeader('Set-Cookie', `${name}=; Max-Age=0; Path=${opts.path || '/'}`);
    return res;
  };
  next();
});

/* Session : attache req.user si un JWT valide est présent */
app.use(auth.attach);

/* Authentification fermée par défaut. Le mode mono-utilisateur est une
   option explicite d'installation locale (SINGLE_USER=1), jamais implicite. */
app.use(async (req, res, next) => {
  if (!req.user && process.env.SINGLE_USER === '1') {
    try { req.user = await auth.ensureSingleUser(); } catch (e) { return next(e); }
  }
  next();
});

/* En mode mono-utilisateur explicite + cross-origin, le cookie peut ne pas
   suivre (Safari, ITP…). On pose alors un jeton en en-tête. */
app.use(async (req, res, next) => {
  if (req.user && process.env.SINGLE_USER === '1' && !auth.readToken(req)) {
    try {
      const t = await auth.signToken(req.user);
      res.setHeader('X-AfroSpeak-Token', t);
      res.cookie(auth.COOKIE, t, auth.cookieOptions());
    } catch (e) {}
  }
  next();
});

/* Routes SaaS : /api/auth/*, /api/videos/*, /api/platform */
app.use('/api', webapp.router);
// Any legacy API route not handled by the authenticated SaaS router is
// protected as well; there is no anonymous fall-through into old endpoints.
app.use('/api', auth.required);
app.use('/api/projects/:id', (req, res, next) => {
  Promise.resolve(db.getVideo(req.params.id)).then(record => {
    if (!record || !req.user || record.user_id !== req.user.id) return res.status(404).json({ ok: false, error: 'Projet introuvable.' });
    req.projectRecord = record;
    next();
  }).catch(next);
});

app.use(express.static(path.join(__dirname, 'public')));
// Artifacts may contain private projects and are not public static files.
app.use('/output', auth.required);
app.use('/cache', auth.required);

// Authentication alone is not project authorization: every local artifact
// must be linked to a project owned by the requesting account.
async function userOwnsArtifact(userId, file) {
  const target = path.resolve(file);
  const projects = await db.listVideos(userId, { limit: 1000, offset: 0 });
  const ids = new Set((projects || []).filter(row => row.user_id === userId).map(row => String(row.id)));
  const relativeWork = path.relative(path.resolve(DIRS.work), target);
  if (relativeWork && !relativeWork.startsWith('..') && !path.isAbsolute(relativeWork)) {
    const projectId = relativeWork.split(path.sep)[0];
    if (ids.has(projectId)) return true;
  }
  if (target === path.resolve(DIRS.output) || target.startsWith(path.resolve(DIRS.output) + path.sep)) {
    const name = path.basename(target);
    return (projects || []).some(row => row.user_id === userId
      && ['video_url', 'thumb_url', 'srt_url', 'meta_url'].some(key => {
        const value = row[key];
        if (!value) return false;
        try { return path.basename(new URL(value, 'http://local.invalid').pathname) === name; }
        catch (_) { return false; }
      }));
  }
  if (target === path.resolve(DIRS.cache) || target.startsWith(path.resolve(DIRS.cache) + path.sep)) {
    const wanted = target;
    const containsPath = (value, seen = new Set()) => {
      if (!value || typeof value !== 'object') return false;
      if (seen.has(value)) return false;
      seen.add(value);
      for (const child of Object.values(value)) {
        if (typeof child === 'string' && path.isAbsolute(child) && path.resolve(child) === wanted) return true;
        if (child && typeof child === 'object' && containsPath(child, seen)) return true;
      }
      return false;
    };
    for (const row of projects || []) {
      if (row.user_id !== userId) continue;
      const project = pipeline.loadProject(row.id);
      if (project && containsPath(project)) return true;
    }
  }
  return false;
}
app.use('/output', async (req, res, next) => {
  try {
    const file = path.resolve(DIRS.output, req.path.split('/').filter(Boolean).join(path.sep));
    if (await userOwnsArtifact(req.user.id, file)) return next();
    res.status(404).end();
  } catch (_) { res.status(404).end(); }
});
app.use('/cache', async (req, res, next) => {
  try {
    const file = path.resolve(DIRS.cache, req.path.split('/').filter(Boolean).join(path.sep));
    if (await userOwnsArtifact(req.user.id, file)) return next();
    res.status(404).end();
  } catch (_) { res.status(404).end(); }
});
/* Téléchargement explicite : ?download=1 force l'enregistrement du fichier
   sous son vrai nom, plutôt que son ouverture dans un onglet. */
app.get('/output/:name', (req, res, next) => {
  if (req.query.download !== '1') return next();
  const name = path.basename(req.params.name);
  const file = path.join(DIRS.output, name);
  if (!file.startsWith(DIRS.output) || !fs.existsSync(file)) {
    return res.status(404).json({ ok: false, error: 'Fichier introuvable' });
  }
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.download(file, name, err => { if (err && !res.headersSent) next(err); });
});

/* ══════════ SERVICE DES FICHIERS PRODUITS ══════════
 * Deux modes de consultation pour un même fichier :
 *   /output/nom.mp4           -> lecture en ligne (streaming, seek)
 *   /output/nom.mp4?download=1-> téléchargement forcé
 *
 * Les en-têtes comptent : sans Content-Type explicite, un navigateur peut
 * interpréter le flux de travers ; sans Content-Disposition, le clic sur
 * « Télécharger » ouvre un lecteur au lieu d'enregistrer.
 */
app.use('/output', express.static(DIRS.output, {
  setHeaders: (res, filePath) => {
    const ext = path.extname(filePath).toLowerCase();
    const types = {
      '.mp4': 'video/mp4',
      '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
      '.srt': 'application/x-subrip; charset=utf-8',
      '.vtt': 'text/vtt; charset=utf-8',
      '.txt': 'text/plain; charset=utf-8',
    };
    if (types[ext]) res.setHeader('Content-Type', types[ext]);
    // Indispensable pour que le lecteur puisse se déplacer dans la vidéo
    res.setHeader('Accept-Ranges', 'bytes');
    // La vitrine vit sur un autre domaine : sans cela, <video> reste muet
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', /_thumb_(?:16x9|9x16|sources)\.(?:png|txt|json)$/i.test(path.basename(filePath))
      ? 'no-cache' : 'public, max-age=31536000, immutable');
  },
}));

app.use('/cache', express.static(DIRS.cache));

const ok = (res, data) => res.json({ ok: true, ...data });
const fail = (res, e, code = 500) => {
  log.error(e && e.message ? e.message : e);
  res.status(code).json({ ok: false, error: (e && e.message) || String(e) });
};
const wrap = fn => (req, res) => Promise.resolve(fn(req, res)).catch(e => fail(res, e, e.status || 500));

/* ----------------------------- Config ----------------------------- */

app.get('/api/config', (req, res) => ok(res, {
  config: config.publicConfig(),
  presets: {
    formats: presets.FORMATS, styles: presets.STYLES,
    quality: Object.keys(presets.QUALITY), moods: music.MOODS,
  },
  feeds: sources.FEEDS,
  capabilities: {
    llm: require('./lib/ai').hasLLM(),
    social: Object.keys(social.PLATFORMS),
    tts: tts.availableProviders(),
    mediaProviders: {
      pexels: !!config.keys().pexels, pixabay: !!config.keys().pixabay,
      unsplash: !!config.keys().unsplash, openverse: true, wikimedia: true, nasa: true,
    },
  },
}));

app.post('/api/config', auth.adminOnly, wrap(async (req, res) => {
  const patch = req.body || {};
  if (patch.keys) {
    for (const [k, v] of Object.entries(patch.keys)) {
      if (typeof v === 'string' && v.startsWith('••••')) delete patch.keys[k];
    }
  }
  config.save(patch);
  // Les réglages de production prennent effet sans redémarrage.
  if (patch.production) config.appliquerProduction();
  ok(res, { config: config.publicConfig() });
}));

app.get('/api/voices', wrap(async (req, res) => ok(res, { voices: await tts.listVoices() })));

/* ------------------------------ Veille ------------------------------ */

app.get('/api/news', wrap(async (req, res) => {
  const items = await sources.news({
    sources: req.query.sources ? String(req.query.sources).split(',') : [],
    query: req.query.q || '',
    limit: Number(req.query.limit) || 40,
    maxAgeHours: Number(req.query.maxAge) || 0,
  });
  ok(res, { items });
}));

app.post('/api/ideas', wrap(async (req, res) => {
  const items = req.body.items && req.body.items.length
    ? req.body.items
    : await sources.news({ sources: req.body.sources || [], limit: 25 });
  ok(res, { ideas: await scriptwriter.ideas(items, req.body.n || 8), items });
}));

app.post('/api/article', wrap(async (req, res) => ok(res, { article: await sources.article(req.body.url) })));
app.get('/api/trends', wrap(async (req, res) => ok(res, await sources.trends(req.query.q || 'afrique'))));

/* ------------------------------ Médias ------------------------------ */

app.get('/api/media/search', wrap(async (req, res) => {
  const results = await mediaLib.search(req.query.q || 'africa', {
    format: req.query.format || 'landscape',
    wantVideo: req.query.video === '1',
    limit: Number(req.query.limit) || 24,
  });
  ok(res, { results: results.map(r => ({ ...r, credit: mediaLib.creditLine(r) })) });
}));

/* ── SERVEUR DE MÉDIAS : LA PORTE NE DONNE PAS LES CLEFS ──────────────
 * L'ancienne garde vérifiait seulement `f.startsWith(DIRS.root)` — soit TOUT
 * le dépôt. Constaté par requête réelle sur le serveur lancé :
 *   GET /api/media/file?p=<racine>/data/config.json   → 200, clés API en clair
 *   GET /api/media/file?p=<racine>/data/auth-secret.json → 200, secret de
 *   signature des JWT (de quoi forger un jeton d'administrateur).
 * Le dépôt est PUBLIC sur GitHub ; ces deux fichiers ne le sont pas, mais
 * n'importe qui disposant de l'URL du studio pouvait les lire.
 *
 * Le projet écrit tout son média dans data/cache (médias recherchés, TTS),
 * data/work (dossiers de rendu) et output (exports) : ce sont les trois
 * seules racines autorisées. Trois durcissements allant avec :
 *   1. `path.resolve` AVANT la comparaison — sinon `data/cache/../../config.json`
 *      commence bien par la racine autorisée et en sort ;
 *   2. extensions limitées aux médias (une requête ne peut plus lire un .json
 *      ni un .env, même bien nommé) ;
 *   3. callback sur `sendFile` — sans lui, un envoi interrompu remonte en
 *      exception et la réponse contient la pile d'appels.
 * Échappatoire assumée pour ne jamais bloquer un usage légitime :
 * `MEDIA_OPEN_ROOT=1` rétablit la lecture sous la racine du dépôt (déconseillé,
 * journalisé à chaque requête). */
const MEDIA_RACINES = [DIRS.cache, DIRS.work, DIRS.output]
  .map(d => path.resolve(d));
const MEDIA_EXT = new Set([
  '.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi',
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.avif',
  '.mp3', '.m4a', '.aac', '.wav', '.ogg', '.opus', '.flac',
  '.ass', '.srt', '.vtt',
]);
app.get('/api/media/file', async (req, res) => {
  const brut = String(req.query.p || '');
  if (!brut) return res.status(400).end();
  const f = path.resolve(brut);
  const autorise = MEDIA_RACINES.some(d => f === d || f.startsWith(d + path.sep));
  if (autorise && !(await userOwnsArtifact(req.user.id, f))) return res.status(404).end();
  if (!autorise && process.env.MEDIA_OPEN_ROOT === '1') {
    log.warn('MEDIA_OPEN_ROOT=1 : lecture hors dossiers de médias — ' + f);
    if (f.startsWith(path.resolve(DIRS.root)) && fs.existsSync(f)
        && await userOwnsArtifact(req.user.id, f)) return res.sendFile(f, () => {});
  }
  if (!autorise) return res.status(403).end();
  if (!MEDIA_EXT.has(path.extname(f).toLowerCase())) return res.status(415).end();
  if (!fs.existsSync(f) || !fs.statSync(f).isFile()) return res.status(404).end();
  // Erreur d'envoi avalée : express enverrait un 500 avec la pile.
  res.sendFile(f, (e) => { if (e && !res.headersSent) res.status(404).end(); });
});

/* ────────────────── LLM local (Ollama / DeepSeek) ────────────────── */

app.get('/api/llm/status', wrap(async (req, res) => ok(res, { llm: await llm.status() })));

app.post('/api/llm/pull', auth.adminOnly, wrap(async (req, res) => {
  const name = String((req.body && req.body.model) || 'deepseek-r1:7b');
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders && res.flushHeaders();
  try {
    await llm.pullModel(name, p => {
      const pct = p.total ? Math.round((p.completed || 0) / p.total * 100) : null;
      res.write(`data: ${JSON.stringify({ status: p.status, pct })}\n\n`);
    });
    res.write(`event: end\ndata: ${JSON.stringify({ ok: true, model: name })}\n\n`);
  } catch (e) {
    res.write(`event: end\ndata: ${JSON.stringify({ ok: false, error: e.message })}\n\n`);
  }
  res.end();
}));

/* ──────────── Réseaux sociaux : cookies & collecte ──────────── */

app.get('/api/social/status', wrap(async (req, res) => ok(res, { social: await social.toolStatus() })));

app.get('/api/social/cookies', (req, res) => ok(res, { cookies: social.listCookies() }));

app.post('/api/social/cookies', auth.adminOnly, wrap(async (req, res) => {
  const { platform, content } = req.body || {};
  if (!platform || !content) throw new Error('platform et content requis');
  const r = social.saveCookies(platform, content);
  ok(res, { saved: r, status: social.cookieStatus(platform) });
}));

app.delete('/api/social/cookies/:platform', auth.adminOnly, (req, res) =>
  ok(res, { deleted: social.deleteCookies(req.params.platform) }));

app.post('/api/social/search', wrap(async (req, res) => {
  const b = req.body || {};
  const r = await social.searchAll(b.keywords || b.q || 'africa', {
    platforms: b.platforms || ['archive', 'mastodon', 'reddit'],
    perPlatform: Number(b.perPlatform) || 8,
    scroll: Number(b.scroll) || 30,
    browser: b.browser || undefined,
    wantVideo: b.wantVideo !== false,
  });
  ok(res, {
    items: r.items.map(i => ({ ...i, credit: social.creditLine(i) })),
    errors: r.errors,
  });
}));

app.post('/api/social/accounts', wrap(async (req, res) => {
  const b = req.body || {};
  const r = await social.collectAccounts(b.accounts || [], {
    limit: Number(b.limit) || 10, browser: b.browser || undefined,
  });
  ok(res, { items: r.items.map(i => ({ ...i, credit: social.creditLine(i) })), errors: r.errors });
}));

/* ------------------------------ Script ------------------------------ */

app.post('/api/script', wrap(async (req, res) => {
  const b = req.body || {};
  let docs = b.sourceItems || [];
  for (const u of (b.sourceUrls || []).slice(0, 5)) {
    try {
      const a = await sources.article(u);
      docs.push({ title: a.title, summary: a.text.slice(0, 3000), source: a.site, link: u });
    } catch (e) {}
  }
  const script = await scriptwriter.generate({
    topic: b.topic, angle: b.angle, style: b.style || 'ecofin',
    format: b.format || 'landscape', minutes: Number(b.minutes) || 5,
    sources: docs, audience: b.audience, language: b.language || 'fr',
  });
  ok(res, { script });
}));

app.post('/api/tts/preview', wrap(async (req, res) => {
  const v = await tts.speak(String(req.body.text || 'Bonjour, ici AfroSpeak.').slice(0, 600), {
    provider: req.body.provider || 'auto', lang: req.body.lang || 'fr', voiceId: req.body.voiceId,
  });
  ok(res, { duration: v.duration, provider: v.provider, exact: v.exact, url: '/api/media/file?p=' + encodeURIComponent(v.file), words: v.words.slice(0, 40) });
}));

/* ------------------------------ Projets ------------------------------ */

app.get('/api/projects', wrap(async (req, res) => {
  const videos = await db.listVideos(req.user.id, { limit: 100, offset: 0 });
  const projects = videos.map(video => pipeline.loadProject(video.id)).filter(Boolean);
  ok(res, { projects });
}));

app.post('/api/projects', wrap(async (req, res) => {
  const brief = { ...(req.body || {}), requireVerifiedMedia: true };
  const p = productionEngine.createProject(brief);
  await db.createVideo({ id: p.id, userId: req.user.id, topic: p.brief.topic, brief: p.brief });
  if (req.body && req.body.start !== false) {
    queue.enqueue({ id: p.id, userId: req.user.id,
      run: async ({ onCancelable }) => { onCancelable(() => pipeline.cancel(p.id)); return productionEngine.run(p.id); } });
  }
  ok(res, { project: p });
}));

app.get('/api/projects/:id', (req, res) => {
  const p = pipeline.loadProject(req.params.id);
  if (!p) return fail(res, new Error('introuvable'), 404);
  ok(res, { project: publicProject(p), running: pipeline.isRunning(p.id) });
});

app.post('/api/projects/:id/run', wrap(async (req, res) => {
  const stages = req.body && req.body.stages;
  const job = queue.enqueue({ id: req.params.id, userId: req.user.id,
    run: async ({ onCancelable }) => { onCancelable(() => pipeline.cancel(req.params.id)); return productionEngine.run(req.params.id, stages ? { stages } : undefined); } });
  ok(res, { started: true, queue: job });
}));

app.post('/api/projects/:id/cancel', wrap(async (req, res) => {
  const id = req.params.id;
  const state = queue.cancel(id);
  if (state === 'dequeued') {
    const project = pipeline.markCancelled(id);
    await db.updateVideo(id, { status: 'cancelled', step: 'Annulé', error: 'Annulé avant le démarrage du rendu' });
    return ok(res, { cancelled: true, state: 'cancelled', project });
  }
  if (state === 'cancelling') return ok(res, { cancelled: true, state: 'cancelling' });
  const project = pipeline.loadProject(id);
  return fail(res, Object.assign(new Error(`Aucune tâche annulable (état: ${project?.status || 'introuvable'}).`), { status: 409 }), 409);
}));

/* Reprend le rendu d'un projet interrompu (skip script/media/voice). */
app.post('/api/projects/:id/resume', wrap(async (req, res) => {
  const job = queue.enqueue({ id: req.params.id, userId: req.user.id,
    run: async ({ onCancelable }) => { onCancelable(() => pipeline.cancel(req.params.id)); return productionEngine.run(req.params.id, { stages: ['render'] }); } });
  ok(res, { started: true, queue: job });
}));
app.delete('/api/projects/:id', wrap(async (req, res) => {
  if (pipeline.isRunning(req.params.id)) throw Object.assign(new Error('Arrêtez le rendu avant suppression.'), { status: 409 });
  queue.cancel(req.params.id);
  await db.deleteVideo(req.params.id, req.user.id);
  ok(res, { deleted: pipeline.deleteProject(req.params.id) });
}));

/** Édition manuelle du script/storyboard. */
app.patch('/api/projects/:id', wrap(async (req, res) => {
  const p = pipeline.loadProject(req.params.id);
  if (!p) return fail(res, new Error('introuvable'), 404);
  const b = req.body || {};
  const scriptChanged = !!b.script;
  if (b.script) p.script = { ...p.script, ...b.script };
  if (b.brief) p.brief = { ...p.brief, ...b.brief, requireVerifiedMedia: true };
  p.brief.requireVerifiedMedia = true;
  let mediaChanged = scriptChanged;
  if (b.storyboard) { p.storyboard = b.storyboard; mediaChanged = true; }
  if (b.shot) {
    const s = (p.storyboard || []).find(x => x.index === b.shot.index);
    if (s) { Object.assign(s, b.shot); delete s.visualVerification; delete s.mediaCredit; mediaChanged = true; }
  }
  if (mediaChanged) {
    p.mediaVerification = null;
    for (const shot of p.storyboard || []) { delete shot.visualVerification; delete shot.mediaCredit; if (shot.asset) delete shot.asset.visualVerification; }
  }
  pipeline.saveProject(p);
  ok(res, { project: publicProject(p) });
}));

/** Remplace le média d'un plan par un autre (URL ou résultat de recherche). */
app.post('/api/projects/:id/shot/:index/media', wrap(async (req, res) => {
  const p = pipeline.loadProject(req.params.id);
  if (!p) return fail(res, new Error('introuvable'), 404);
  const s = (p.storyboard || [])[Number(req.params.index)];
  if (!s) return fail(res, new Error('plan introuvable'), 404);
  const got = req.body.asset
    ? await mediaLib.download(req.body.asset)
    : await mediaLib.importUrl(req.body.url, req.body.meta || {});
  const updated = pipeline.replaceStoryAsset(req.params.id, Number(req.params.index), {
    file: got.file, provider: got.provider, author: got.author, pageUrl: got.pageUrl,
    license: got.license, licenseUrl: got.licenseUrl, title: got.title, url: got.url, info: got.info,
  });
  updated.credit = (p.brief.creditPrefix ? p.brief.creditPrefix + ' ' : '') + mediaLib.creditLine(got, 'short');
  pipeline.saveProject(pipeline.loadProject(req.params.id));
  ok(res, { shot: updated });
}));

/* ── Validation des médias (checkpoint avant rendu) ── */

/** Récupère le storyboard complet pour prévisualisation. */
app.get('/api/projects/:id/storyboard', (req, res) => {
  try {
    ok(res, { storyboard: pipeline.getStoryboard(req.params.id) });
  } catch (e) { fail(res, e, 404); }
});

/** Remplace le visuel d'un plan via la nouvelle API de validation. */
app.post('/api/projects/:id/storyboard/:shotIdx/replace', wrap(async (req, res) => {
  const b = req.body || {};
  // Si une URL est fournie, on télécharge/importe le média
  if (b.url) {
    const got = await mediaLib.importUrl(b.url, b.meta || {});
    const shot = pipeline.replaceStoryAsset(req.params.id, Number(req.params.shotIdx), {
      file: got.file, provider: got.provider, author: got.author,
      pageUrl: got.pageUrl, license: got.license, licenseUrl: got.licenseUrl,
      title: got.title, url: got.url, info: got.info,
    });
    ok(res, { shot });
  } else if (b.asset) {
    // Asset déjà téléchargé (Pexels/Pixabay)
    const got = await mediaLib.download(b.asset);
    const shot = pipeline.replaceStoryAsset(req.params.id, Number(req.params.shotIdx), {
      file: got.file, provider: got.provider, author: got.author,
      pageUrl: got.pageUrl, license: got.license, licenseUrl: got.licenseUrl,
      title: got.title, url: got.url, info: got.info,
    });
    ok(res, { shot });
  } else if (b.file) {
    // Fichier local déjà dans le workspace
    const shot = pipeline.replaceStoryAsset(req.params.id, Number(req.params.shotIdx), {
      file: b.file, provider: b.provider || 'manual',
      genereParIA: false, info: b.info || null,
    });
    ok(res, { shot });
  } else {
    fail(res, new Error('url, asset ou file requis'), 400);
  }
}));

/** Vérification ciblée d’un plan remplacé; l’état reste en revue. */
app.post('/api/projects/:id/storyboard/:shotIdx/verify', wrap(async (req, res) => {
  const p = pipeline.loadProject(req.params.id);
  if (!p) return fail(res, new Error('projet introuvable'), 404);
  if (p.status !== 'awaiting_review') return fail(res, Object.assign(new Error('projet pas en attente de revue'), { status: 409 }), 409);
  const index = Number(req.params.shotIdx);
  const shot = (p.storyboard || [])[index];
  if (!shot) return fail(res, new Error('plan introuvable'), 404);
  const strictMedia = require('./lib/verifiedMedia');
  const audit = await strictMedia.verifyStoryboard([shot], {
    topic: p.brief.topic || '', model: p.brief.visionModel || 'auto', provider: p.brief.visionProvider || 'auto',
    acquireMissing: false, evidenceDir: path.join(p.workDir, 'vision-frames'),
  });
  const plan = index + 1;
  const prior = p.mediaVerification || {};
  const failures = (prior.failures || []).filter(row => Number(row.plan) !== plan).concat(audit.failures || []);
  const plans = (prior.plans || []).filter(row => Number(row.plan) !== plan).concat(audit.plans || []);
  p.mediaVerification = { ...prior, checkedAt: new Date().toISOString(), lastTargetedPlan: plan,
    checked: Math.max(Number(prior.checked) || 0, p.storyboard.length),
    accepted: plans.length, ok: failures.length === 0, failures, plans,
    reportPath: prior.reportPath || path.join(p.workDir, 'media-verification.json') };
  fs.writeFileSync(p.mediaVerification.reportPath, JSON.stringify(p.mediaVerification, null, 2));
  pipeline.saveProject(p);
  ok(res, { plan, matched: audit.ok, failures: audit.failures, framesExamined: audit.plans?.[0]?.framesExamined
    || audit.failures?.[0]?.framesExamined || [] });
}));

/** Rouvre une vidéo terminée pour rééditer ses visuels (script + voix conservés). */
app.post('/api/projects/:id/reopen', wrap(async (req, res) => {
  const r = pipeline.reopenForReedit(req.params.id);
  try {
    await db.updateVideo(req.params.id, {
      status: 'awaiting_review', progress: 0.62,
      step: 'Réédition des visuels — remplacez puis approuvez',
    });
  } catch (e) { /* le miroir base ne bloque jamais la réédition */ }
  ok(res, { project: r.project, missing: r.missing });
}));

/** Approuve le storyboard et relance le rendu. */
app.post('/api/projects/:id/approve', wrap(async (req, res) => {
  const id = req.params.id;
  const p0 = pipeline.loadProject(id);
  if (!p0) return fail(res, new Error('projet introuvable'), 404);
  if (p0.status !== 'awaiting_review') {
    /* Double-clic ou page rechargée : le montage est déjà lancé. Ce n'est
     * pas une erreur, on le dit calmement plutôt que d'afficher un échec
     * alors que tout va bien. */
    return ok(res, { project: p0, resumed: false, deja: true });
  }
  const strictMedia = require('./lib/verifiedMedia');
  const verified = Array.isArray(p0.storyboard) && p0.storyboard.length > 0
    && p0.storyboard.every(shot => shot && shot.asset && shot.asset.file
      && strictMedia.proofIsCurrent(shot.visualVerification || shot.asset.visualVerification,
        shot.narration, shot.asset.file, p0.brief.visionModel || 'auto', p0.brief.visionProvider || 'auto',
        strictMedia.visualSearchPlan(shot.narration, p0.brief.topic || ''),
        Number(shot.asset.sourceIn) || 0, Number(shot.asset.sourceOut) || 0));
  if (!verified) return fail(res, Object.assign(new Error('Vérification MATCH manquante ou périmée : remplacez puis revérifiez les plans signalés avant approbation.'), { status: 409 }), 409);

  /* ── PASSER PAR LA FILE, COMME LA PRODUCTION INITIALE ────────────────
   * Appeler `pipeline.resumeFromReview()` directement contournait
   * `runJob`, donc le miroir « projet → base ». Le montage tournait
   * réellement mais la base restait bloquée sur `awaiting_review` :
   * carte figée, et vidéo terminée jamais affichée bien que présente sur
   * le disque. On réutilise le même circuit que le premier lancement. */
  const q = queue.enqueue({
    id,
    userId: (req.user && req.user.id) || 'local',
    run: async ({ onCancelable }) =>
      webapp.reprendreApresRevue(id, (req.user && req.user.id) || 'local', onCancelable),
  });
  ok(res, { project: p0, resumed: true, queue: q });
}));

/* ------------------------------ SSE ------------------------------ */

app.get('/api/projects/:id/stream', (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders && res.flushHeaders();
  let last = '';
  const tick = () => {
    const p = pipeline.loadProject(req.params.id);
    if (!p) { res.write(`event: gone\ndata: {}\n\n`); return clearInterval(iv); }
    const payload = JSON.stringify({
      status: p.status, progress: p.progress, step: p.step,
      logs: p.logs.slice(-12), error: p.error,
      result: p.result, running: pipeline.isRunning(p.id),
      shots: p.storyboard ? p.storyboard.length : 0,
      title: p.script && p.script.title,
    });
    if (payload !== last) { res.write(`data: ${payload}\n\n`); last = payload; }
    if (p.status === 'done' || p.status === 'error' || p.status === 'cancelled') {
      res.write(`event: end\ndata: ${payload}\n\n`);
      clearInterval(iv);
      setTimeout(() => res.end(), 200);
    }
  };
  const iv = setInterval(tick, 700);
  tick();
  req.on('close', () => clearInterval(iv));
});

/* ---------------------------- Autopilot ---------------------------- */

app.get('/api/autopilot', (req, res) => ok(res, { autopilot: autopilot.status() }));
app.post('/api/autopilot/start', auth.adminOnly, wrap(async (req, res) => {
  if (req.body && Object.keys(req.body).length) config.save({ autopilot: req.body });
  ok(res, { autopilot: autopilot.start() });
}));
app.post('/api/autopilot/stop', auth.adminOnly, (req, res) => ok(res, { autopilot: autopilot.stop() }));
app.post('/api/autopilot/run-now', auth.adminOnly, wrap(async (req, res) => {
  autopilot.cycle({ force: true }).catch(() => {});
  ok(res, { started: true });
}));

/* ---------------------------- Bibliothèque ---------------------------- */

app.get('/api/library', async (req, res) => {
  const files = fs.existsSync(DIRS.output) ? fs.readdirSync(DIRS.output) : [];
  const ownedRows = await db.listVideos(req.user.id, { limit: 1000, offset: 0 });
  const ownedFiles = new Set((ownedRows || []).filter(row => row.user_id === req.user.id)
    .map(row => { try { return path.basename(new URL(row.video_url, 'http://local.invalid').pathname); } catch (_) { return ''; } }));
  const vids = files.filter(f => f.endsWith('.mp4') && ownedFiles.has(f)).map(f => {
    const st = fs.statSync(path.join(DIRS.output, f));
    const base = f.replace(/\.mp4$/, '');
    return {
      name: f, url: '/output/' + encodeURIComponent(f),
      thumb: files.includes(base + '_thumb.jpg') ? '/output/' + encodeURIComponent(base + '_thumb.jpg') : null,
      srt: files.includes(base + '.srt') ? '/output/' + encodeURIComponent(base + '.srt') : null,
      meta: files.includes(base + '_youtube.txt') ? '/output/' + encodeURIComponent(base + '_youtube.txt') : null,
      size: st.size, at: st.mtime,
    };
  }).sort((a, b) => new Date(b.at) - new Date(a.at));
  ok(res, { videos: vids });
});

app.delete('/api/library/:name', auth.adminOnly, (req, res) => {
  const f = path.join(DIRS.output, path.basename(req.params.name));
  if (fs.existsSync(f)) fs.unlinkSync(f);
  ok(res, { deleted: true });
});

app.get('/api/health', (req, res) => ok(res, {
  version: '1.0.0',
  ffmpeg: util.FFMPEG,
  node: process.version,
  uptime: process.uptime(),
  mem: Math.round(os.totalmem() / 1e9) + ' Go',
  cpus: os.cpus().length,
  output: DIRS.output,
}));

/* Les routes API inconnues renvoient du JSON, pas la page HTML */
app.use('/api', (req, res) => res.status(404).json({ ok: false, error: 'Route API inconnue' }));

/* SPA : /auth.html est servi par express.static ; tout le reste -> index.html */
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

function publicProject(p) {
  return {
    ...p,
    storyboard: (p.storyboard || []).map(s => ({
      index: s.index, narration: s.narration, visual: s.visual, query: s.query,
      queryAlt: s.queryAlt, kind: s.kind, onscreen: s.onscreen, figure: s.figure,
      lowerThird: s.lowerThird, duration: s.duration, audioStart: s.audioStart,
      credit: s.credit, sectionHeading: s.sectionHeading, sectionKind: s.sectionKind,
      visualSearchPlan: s.visualSearchPlan || null, visualVerification: s.visualVerification || null,
      mediaCredit: s.mediaCredit || null, assetLocked: s.assetLocked,
      asset: s.asset ? {
        provider: s.asset.provider, author: s.asset.author, license: s.asset.license,
        pageUrl: s.asset.pageUrl, title: s.asset.title,
        preview: '/api/media/file?p=' + encodeURIComponent(s.asset.file),
        isVideo: s.asset.info ? !s.asset.info.isImage : false,
      } : null,
      voice: s.voice ? { duration: s.voice.duration, provider: s.voice.provider, exact: s.voice.exact, wordCount: (s.voice.words || []).length } : null,
    })),
  };
}

async function bootstrap() {
  const dbState = await db.init();
  const stState = storage.init();
  const reaped = await db.reapStaleJobs();
  if (reaped) log.info(`${reaped} rendu(s) interrompu(s) marqué(s) en échec après redémarrage`);
  const staleProjects = pipeline.reapStaleProjects();
  if (staleProjects) log.info(`${staleProjects} projet(s) pipeline interrompu(s) — reprise possible`);
  if (auth.singleUserEnabled()) await auth.ensureSingleUser().catch(() => {});

  /* ── MOTEUR DE RÉDACTION : afficher lequel est RÉELLEMENT actif ──
   * Auparavant rien n'indiquait au démarrage si les scripts allaient être
   * écrits par un LLM ou par le moteur de repli local « AfroWriter ». On
   * interroge donc l'état réel avant d'afficher la bannière. */
  let ligneLLM = '  ║   Moteur  : AfroWriter (repli local, aucun LLM)';
  try {
    const st = await llm.status();
    /* Ollama n'est « le moteur » que s'il a RÉELLEMENT un modèle chargé.
     * Un serveur Ollama démarré mais vide (aucun `ollama pull`) donnait
     * `available: true` avec zéro modèle : la bannière annonçait
     * « Moteur : Ollama (local) » alors que chaque rédaction basculait en
     * silence sur le cloud, après avoir perdu le temps de la tentative.
     * Le message affiché doit correspondre à ce qui se passe vraiment. */
    if (st.ollama && st.ollama.available && st.ollama.best) {
      ligneLLM = `  ║   Moteur  : Ollama ${st.ollama.best} (local)`;
    } else if (st.ollama && st.ollama.available && !st.ollama.best) {
      const actif = st.cloud.find(c => c.id === (st.cloudReady || [])[0]);
      ligneLLM = `  ║   Moteur  : ${actif ? actif.label : 'AfroWriter'} `
        + `(Ollama actif mais VIDE — faites : ollama pull deepseek-r1:7b)`;
    } else if (st.cloudReady && st.cloudReady.length) {
      const actif = st.cloud.find(c => c.id === st.cloudReady[0]);
      const modele = actif && actif.models ? actif.models[0] : '';
      ligneLLM = `  ║   Moteur  : ${actif ? actif.label : st.cloudReady[0]}`
        + (modele ? ` · ${modele}` : '');
    } else if (st.openaiCompat) {
      ligneLLM = '  ║   Moteur  : serveur local compatible OpenAI';
    }
  } catch (e) {
    ligneLLM = '  ║   Moteur  : indéterminé (' + String(e.message).slice(0, 24) + ')';
  }

  // Diagnostic matériel : combien de threads FFmpeg va réellement utiliser.
  // Sur une station de travail (32 Go, plusieurs cœurs), un mauvais réglage
  // AFROSPEAK_THREADS=1 hérité du .env.example (pensé pour un hébergeur
  // gratuit à 512 Mo) divise la vitesse d'encodage par le nombre de cœurs
  // disponibles — la cause n°1 des exports qui expirent sur du bon matériel.
  const os = require('os');
  const ffThreads = require('./lib/util').FF_THREADS;
  const nCores = os.cpus().length;
  const memGo = (os.totalmem() / 1e9).toFixed(1);
  const threadsWarn = (ffThreads <= 2 && nCores > 4)
    ? '  ║   ⚠ AFROSPEAK_THREADS bride FFmpeg à ' + ffThreads + '/' + nCores + ' cœurs — retire cette variable du .env'
    : null;

  /* ── UN PORT DÉJÀ PRIS N'EST PAS UNE PANNE, C'EST UNE ADRESSE ───────
   * Constaté chez l'utilisateur : une instance précédente tournait encore
   * sur 7860, `npm start` a rendu
   *   « [FATAL] uncaughtException: listen EADDRINUSE … 0.0.0.0:7860 »
   * suivi d'une pile d'appels, PUIS le préchauffage DNS a continué. Le
   * serveur n'écoutait nulle part et le processus faisait semblant de
   * vivre : impossible de savoir s'il fallait ouvrir le navigateur.
   *
   * `listen` n'avait aucun gestionnaire d'erreur : EADDRINUSE remontait
   * donc jusqu'au `uncaughtException` global, dont le rôle est justement
   * de ne jamais arrêter le studio.
   * Désormais : on essaie le port suivant (jusqu'à +10) en le DISANT, et
   * si aucun n'est libre, on explique quoi faire et on sort en erreur. */
  let _port = Number(PORT) || 7860;
  let _essais = 0;
  const demarrer = () => {
    const serveur = app.listen(_port, HOST, () => afficherBanniere(_port));
    serveur.on('error', (e) => {
      if (e.code !== 'EADDRINUSE') {
        console.error('Démarrage impossible :', e.message);
        process.exit(1);
      }
      if (_essais === 0) {
        console.log(`\n  Le port ${_port} est déjà utilisé — une instance du studio tourne `
          + 'peut-être encore. On essaie le port suivant…');
      }
      _essais++;
      if (_essais > 10) {
        console.error(`\n  Aucun port libre entre ${PORT} et ${Number(PORT) + 10}.`
          + '\n  Arrêtez l’instance existante  : fuser -k ' + PORT + '/tcp'
          + '\n  ou choisissez un port       : node index.js --serve --port 8000\n');
        process.exit(1);
      }
      _port++;
      demarrer();
    });
  };

  const afficherBanniere = (port) => {
    const l = [
      `  ║   AfroSpeak Studio  ▸  http://localhost:${port}`,
      `  ║   Base    : ${dbState.mode === 'neon' ? 'Neon Postgres' : 'locale (JSON)'}`,
      `  ║   Stockage: ${stState.mode === 's3' ? 'objet S3/R2' : 'disque local (éphémère)'}`,
      ligneLLM,
      `  ║   Rendu   : ${queue.CONCURRENCY} tâche(s) en parallèle`,
      `  ║   Matériel: ${nCores} cœurs · ${memGo} Go RAM · FFmpeg threads=${ffThreads}`,
      ...(threadsWarn ? [threadsWarn] : []),
    ];
    console.log('\n  ╔' + '═'.repeat(52) + '╗');
    l.forEach(x => console.log(x));
    console.log('  ╚' + '═'.repeat(52) + '╝\n');
    autopilot.bootIfEnabled();
  };

  await queue.restore(async record => {
    const [video, project] = await Promise.all([db.getVideo(record.id), Promise.resolve(pipeline.loadProject(record.id))]);
    if (!video || !project || (record.userId && video.user_id !== record.userId)) return;
    if (record.cancelRequested || record.status === 'cancelling') {
      pipeline.markCancelled(record.id);
      await db.updateVideo(record.id, { status: 'cancelled', step: 'Annulé', error: 'Annulé avant le redémarrage' });
      return;
    }
    if (['done', 'cancelled'].includes(project.status) || project.status === 'awaiting_review') return;
    const voicesReady = Array.isArray(project.storyboard) && project.storyboard.length > 0
      && project.storyboard.every(shot => shot.voice && shot.voice.file && fs.existsSync(shot.voice.file));
    await db.updateVideo(record.id, { status: 'queued', progress: Number(project.progress) || 0,
      step: 'Reprise après redémarrage', error: null });
    queue.enqueue({ id: record.id, userId: video.user_id,
      run: async ({ onCancelable }) => {
        onCancelable(() => pipeline.cancel(record.id));
        return productionEngine.run(record.id, voicesReady ? { stages: ['render'] } : undefined);
      } });
  });
  demarrer();
}

if (require.main === module) {
  bootstrap().catch(e => {
    console.error('Démarrage impossible :', e);
    process.exit(1);
  });
}

module.exports = { app, userOwnsArtifact };
