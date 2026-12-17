'use strict';
/**
 * Recherche + téléchargement de médias (images & vidéos) avec MÉTADONNÉES
 * D'ATTRIBUTION complètes : auteur, source, licence, URL.
 * Sources gratuites sans clé : Openverse (CC), Wikimedia Commons, NASA, Met Museum.
 * Sources avec clé : Pexels, Pixabay, Unsplash.
 * Plus : import direct d'une URL (article, réseau social) avec crédit automatique.
 */
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const config = require('./config');
const entites = require('./entites');   // NER + garde-fou geographique
const identiteGeo = require('./identiteGeo'); // mission 6 : filtre géo strict (pays+continent+lieux)
const masterConformity = require('./masterConformity');
const {
  DIRS, fetchBuf, sha1, extFromContentType, mediaInfo, logger, stripHtml, ffmpeg,
} = require('./util');

const log = logger('media');
const _budgetContext = new AsyncLocalStorage();
const _attemptJournal = [];

/* Sourcing borné pour éviter les attentes cumulées : plafond adaptatif par
 * banque (défaut 15 s, configurable), concurrence maximale et un hard timeout
 * cohérent autour de chaque fournisseur. Les réponses rapides restent
 * immédiates; une seule reprise réseau par défaut absorbe les hoquets brefs. */
const _TMULT = Number(process.env.MEDIA_TIMEOUT_MULT)
  || (process.env.AFROSPEAK_RAPIDE === '1' ? 2 : 3);
const _RETRIES = Number(process.env.MEDIA_RETRIES);
const _BANK_TIMEOUT_MS = Math.min(15000, Math.max(1000,
  Number(process.env.SOURCING_BANK_TIMEOUT_MS) || 15000));
const _MAX_PARALLEL_BANKS = Math.min(16, Math.max(1,
  Number(process.env.SOURCING_MAX_CONCURRENT_BANKS) || 8));
/** Recherche de banque bornée par un plafond court et configurable. */
function _to(ms) {
  const scoped = _budgetContext.getStore();
  return Math.max(1, Math.min(Math.round(ms * _TMULT), _BANK_TIMEOUT_MS,
    scoped && Number.isFinite(scoped.budgetMs) ? scoped.budgetMs : Infinity));
}
/** Une recherche ratée ne doit pas être rejouée en boucle sur chaque plan. */
function _rt() {
  if (Number.isFinite(_RETRIES)) return Math.max(0, Math.min(1, _RETRIES));
  const n = Number(process.env.SOURCING_BANK_RETRIES);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 1;
}

/* Coupe-circuit isolé par provider et par production. Après N échecs
 * consécutifs (défaut 10), on ouvre la banque pour le reste du run afin
 * d'éviter les dizaines de tentatives sur une API en panne. Un succès,
 * même sans candidats, remet le compteur à zéro; les réinitialisations
 * pipeline restaurent tous les circuits au run suivant. Un échec vieux de
 * plus de 5 min est retiré du compteur (incident transitoire). MEDIA_ECHECS_MAX=0
 * désactive ce coupe-circuit. */
const _echecsFournisseur = new Map();
const _sourceRevision = new Map();
const _derniereErreurFournisseur = new Map();
const _dernierEchecMsFournisseur = new Map();
const _FENETRE_ECHECS_MS = 5 * 60 * 1000;
const _pauseFournisseur = new Map();
const _banquesEteintes = new Set();
const _MAX_ECHECS = Number.isFinite(Number(process.env.MEDIA_ECHECS_MAX))
  ? Math.max(0, Math.min(20, Number(process.env.MEDIA_ECHECS_MAX))) : 10;

function _cleFournisseur(p) {
  const n = String(p || 'inconnu').toLowerCase().trim();
  if (/pexels/.test(n)) return 'pexels';
  if (/pixabay/.test(n)) return 'pixabay';
  if (/wikimedia|commons/.test(n)) return 'wikimedia';
  if (/openverse/.test(n)) return 'openverse';
  if (/duckduckgo|ddg/.test(n)) return 'duckduckgo';
  if (/\bbing\b/.test(n)) return 'bing';
  if (/gdelt/.test(n)) return 'gdelt';
  if (/unsplash/.test(n)) return 'unsplash';
  if (/archive/.test(n)) return 'archive';
  return n;
}
function _seuilPour() { return _MAX_ECHECS; }
function _pauseMsPour() { return 0; }
function _purgerEchecsPerimes(k, maintenant = Date.now()) {
  const dernier = _dernierEchecMsFournisseur.get(k);
  if (!Number.isFinite(dernier) || maintenant - dernier <= _FENETRE_ECHECS_MS) return false;
  _echecsFournisseur.set(k, 0);
  _dernierEchecMsFournisseur.delete(k);
  _derniereErreurFournisseur.delete(k);
  _banquesEteintes.delete(k);
  return true;
}
function _noterEchec(provider, message) {
  const m = String(message || '');
  if (_MAX_ECHECS <= 0 || /définition insuffisante|media illisible|média illisible|trop petite/i.test(m)) return;
  /* M21 : une lenteur de banque (« timeout banque Xms » — notre plafond
   * client) ou un AbortError isolé ne sont PAS des pannes de transport :
   * le service est vivant mais lent — ne jamais éteindre la banque pour ça.
   * Seules les VRAIES pannes réseau comptent (ECONN*, fetch failed, DNS/TLS,
   * socket hang up…). */
  if (/^timeout banque \d+ms$/i.test(m.trim())) return;
  if (/\bthis operation was aborted\b/i.test(m)) return;
  /* Une réponse HTTP (401, 404, 429, 501, 5xx…) confirme que le service
   * répond : seul un incident de transport alimente le coupe-circuit.
   * Formes réseau de fetch/Node observées dans les fournisseurs et fetchBuf :
   * AbortError, fetch failed, ECONN*, EAI_*, ENOTFOUND, EPIPE, erreurs socket,
   * DNS, TLS/certificat et délais dépassés. Les erreurs applicatives/HTTP
   * (JSON, statut, contenu illisible) ne correspondent à aucun de ces motifs. */
  const transport = /abort|timeout|timed out|fetch failed|ECONN|EAI_|ENOTFOUND|ETIMEDOUT|socket hang up|network error|connection (?:reset|refused|closed)|EPIPE|ENETUNREACH|EHOSTUNREACH|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT|certificate|TLS|SSL/i.test(m);
  if (!transport) return;
  const k = _cleFournisseur(provider);
  const maintenant = Date.now();
  _purgerEchecsPerimes(k, maintenant);
  if (_banquesEteintes.has(k)) return;
  const n = (_echecsFournisseur.get(k) || 0) + 1;
  _echecsFournisseur.set(k, n);
  _dernierEchecMsFournisseur.set(k, maintenant);
  _derniereErreurFournisseur.set(k, String(message || 'échec de transport'));
  _sourceRevision.set(k, (_sourceRevision.get(k) || 0) + 1);
  if (n >= _seuilPour(provider)) {
    _banquesEteintes.add(k);
    log.warn(`${provider} : ${n} échecs consécutifs — banque désactivée pour ce run`);
  }
}
function _noterSucces(provider) {
  const k = _cleFournisseur(provider);
  if (!_banquesEteintes.has(k)) _echecsFournisseur.set(k, 0);
  _dernierEchecMsFournisseur.delete(k);
  _derniereErreurFournisseur.delete(k);
  _pauseFournisseur.delete(k);
}
function _fournisseurMort(provider) {
  const k = _cleFournisseur(provider);
  _purgerEchecsPerimes(k);
  if (_banquesEteintes.has(k)) return true;
  const jusqua = _pauseFournisseur.get(k) || 0;
  if (!jusqua) return false;
  if (Date.now() >= jusqua) { _pauseFournisseur.delete(k); return false; }
  return true;
}
function _bankKey(provider) { return _cleFournisseur(provider); }
const DEFAULT_SOURCE_BUDGETS = Object.freeze({
  pexels: 3000, pixabay: 3000, unsplash: 3000, shutterstock: 3000,
  openverse: 4000, wikimedia: 5000, wikimediavideo: 5000, nasa: 5000,
  archive: 6000, bing: 6000, duckduckgo: 7000, presse: 5000,
  gdelt: 9000, archivesvideo: 8000,
});
function sourceBudgetMs(provider) {
  const name = String(provider || '').replace(/[^a-z0-9]/gi, '');
  const key = name.toLowerCase();
  const camel = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
  const envName = `MEDIA_BUDGET_${name.toUpperCase()}_MS`;
  const override = Number(process.env[envName] || process.env[`MEDIA_BUDGET_${camel}_MS`]);
  const defaultMs = DEFAULT_SOURCE_BUDGETS[key] || DEFAULT_SOURCE_BUDGETS[name] || _BANK_TIMEOUT_MS;
  return Number.isFinite(override) && override >= 3000 ? Math.floor(override) : defaultMs;
}
async function withSourceBudget(provider, task) {
  const budgetMs = sourceBudgetMs(provider);
  const startedAt = Date.now();
  let timer;
  try {
    const running = _budgetContext.run({ provider, budgetMs }, () => Promise.resolve().then(task));
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout ${provider} ${budgetMs}ms`)), budgetMs);
    });
    const value = await Promise.race([running, timeout]);
    _attemptJournal.push({ source: String(provider), ms: Date.now() - startedAt,
      issue: Array.isArray(value) && value.length === 0 ? 'empty' : 'ok' });
    return value;
  } catch (error) {
    _attemptJournal.push({ source: String(provider), ms: Date.now() - startedAt,
      issue: String(error && error.message || error) });
    throw error;
  } finally { if (timer) clearTimeout(timer); }
}
function budgetJournal({ clear = false } = {}) {
  const copy = _attemptJournal.map(item => ({ ...item }));
  if (clear) _attemptJournal.length = 0;
  return copy;
}
function _providerRequest(provider, request) {
  const key = _bankKey(provider);
  if (_fournisseurMort(provider)) {
    _attemptJournal.push({ source: String(provider), ms: 0, issue: 'circuit ouvert' });
    return Promise.resolve({ provider, items: [], skipped: 'circuit ouvert' });
  }
  const revisionBefore = _sourceRevision.get(key) || 0;
  const startedAt = Date.now();
  const budgetMs = sourceBudgetMs(provider);
  const hardMs = budgetMs;
  let timer;
  const task = _budgetContext.run({ provider, budgetMs }, () => Promise.resolve().then(request));
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout banque ${hardMs}ms`)), hardMs);
  });
  return Promise.race([task, timeout]).then(items => {
    const failedDuring = (_sourceRevision.get(key) || 0) !== revisionBefore;
    if (!failedDuring) _noterSucces(provider);
    const latencyMs = Date.now() - startedAt;
    _attemptJournal.push({ source: String(provider), ms: latencyMs,
      issue: failedDuring ? (_derniereErreurFournisseur.get(key) || 'transport')
        : Array.isArray(items) && items.length === 0 ? 'empty' : 'ok' });
    return { provider, latencyMs,
      failureReason: failedDuring ? _derniereErreurFournisseur.get(key) || 'échec de transport' : '',
      items: Array.isArray(items) ? items : [] };
  }, error => {
    _noterEchec(provider, error && error.message);
    const latencyMs = Date.now() - startedAt;
    _attemptJournal.push({ source: String(provider), ms: latencyMs,
      issue: String(error && error.message || error) });
    log.warn(`${provider} recherche échouée: ${String(error && error.message || error).slice(0, 70)}`);
    return { provider, latencyMs, items: [], error: String(error && error.message || error) };
  }).finally(() => clearTimeout(timer));
}

async function _executerBanquesBornes(jobs, limite = _MAX_PARALLEL_BANKS) {
  const resultats = new Array(jobs.length);
  let prochain = 0;
  const workers = Array.from({ length: Math.min(jobs.length, limite) }, async () => {
    while (true) {
      const i = prochain++;
      if (i >= jobs.length) return;
      resultats[i] = await jobs[i]();
    }
  });
  await Promise.all(workers);
  return resultats;
}

/* Après un budget total de téléchargements échoués, on évite les domaines
 * opportunistes et on garde les banques structurantes joignables. */
let _msGaspilles = 0;
const _MAX_MS_GASPILLES = Math.min(900000,
  Math.max(10000, Number(process.env.MEDIA_MAX_MS_ECHECS) || 240000));
const _SOURCES_FIABLES = new Set(['pexels', 'pixabay', 'unsplash', 'wikimedia', 'openverse']);
function _scrapingEpuise(provider) {
  return _msGaspilles >= _MAX_MS_GASPILLES
    && !_SOURCES_FIABLES.has(_cleFournisseur(provider));
}

function reinitialiserEchecs() {
  _echecsFournisseur.clear();
  _sourceRevision.clear();
  _derniereErreurFournisseur.clear();
  _dernierEchecMsFournisseur.clear();
  _pauseFournisseur.clear();
  _banquesEteintes.clear();
  _msGaspilles = 0;
  _pexelsFails = 0;
  _pexelsPauseJusqua = 0;
  _dlFails.clear();
  _dlDisabled.clear();
  gdeltRefus = 0;
  gdeltCoupeJusqua = 0;
  gdeltDernier = 0;
}

/* ---------------------------- Providers ---------------------------- */

/* ── PEXELS : PAUSE, PLUS JAMAIS DÉSACTIVATION DÉFINITIVE ────────────
 * Ce coupe-circuit désactivait Pexels pour TOUTE la production après 3
 * échecs d'affilée. C'est la cause profonde du « aucune vidéo » : Pexels
 * est la principale source de clips libres, et 3 hoquets réseau en début
 * de production suffisaient à s'en priver pour les 60 plans suivants.
 * Le journal du run « cacao » le montre : Pexels écarté dès le plan 4.
 *
 * L'intention initiale était juste — éviter 40 minutes d'attentes — mais
 * la sanction était disproportionnée. On passe donc à une PAUSE de 45 s,
 * qui laisse retomber un rate-limit sans sacrifier la source. Un succès
 * remet le compteur à zéro. */
let _pexelsFails = 0;
let _pexelsPauseJusqua = 0;
const _PEXELS_PAUSE_MS = Number(process.env.PEXELS_PAUSE_MS) || 45000;
function _pexelsEnPause() {
  if (!_pexelsPauseJusqua) return false;
  if (Date.now() >= _pexelsPauseJusqua) { _pexelsPauseJusqua = 0; _pexelsFails = 0; return false; }
  return true;
}
function _pexelsEchec(motif) {
  _pexelsFails++;
  if (_pexelsFails >= 3) {
    _pexelsPauseJusqua = Date.now() + _PEXELS_PAUSE_MS;
    _pexelsFails = 0;
    log.warn(`Pexels en pause ${Math.round(_PEXELS_PAUSE_MS / 1000)}s (${motif}) — `
      + 'la source reste utilisable ensuite');
  }
}

/* ── CIRCUIT BREAKER TÉLÉCHARGEMENT (par provider) ──
 * Le circuit _pexelsFails ci-dessus protège la RECHERCHE API.
 * Celui-ci protège le TÉLÉCHARGEMENT : si un provider échoue 5 fois
 * en téléchargement (timeout, 403, corruption), on le désactive
 * pour la suite de la production. */
const _dlFails = new Map();   // provider -> count
const _dlDisabled = new Set();
const DL_FAIL_THRESHOLD = 5;
function dlTrackFail(provider) {
  if (!provider) return;
  const c = (_dlFails.get(provider) || 0) + 1;
  _dlFails.set(provider, c);
  if (c >= DL_FAIL_THRESHOLD && !_dlDisabled.has(provider)) {
    _dlDisabled.add(provider);
    log.warn(`téléchargements ${provider} désactivés après ${c} échecs`);
  }
}
function dlTrackOk(provider) {
  if (provider) _dlFails.set(provider, 0);
}
function dlIsDisabled(provider) {
  return provider && _dlDisabled.has(provider);
}

async function searchPexels(q, { type = 'image', perPage = 15, orientation } = {}) {
  if (_pexelsEnPause()) return [];
  const key = config.keys().pexels;
  if (!key) return [];
  const base = type === 'video'
    ? 'https://api.pexels.com/videos/search'
    : 'https://api.pexels.com/v1/search';
  const u = new URL(base);
  u.searchParams.set('query', q);
  u.searchParams.set('per_page', String(perPage));
  if (orientation) u.searchParams.set('orientation', orientation);
  let res;
  try {
    res = await fetchBuf(u.toString(), { headers: { authorization: key }, timeout: _to(20000), retries: _rt() });
  } catch (e) {
    _pexelsEchec('réseau');
    _noterEchec('Pexels', e.message);
    log.warn('skip Pexels', String(e.message || '').slice(0, 40));
    return [];
  }
  if (!res.ok) {
    _pexelsEchec('HTTP ' + res.status);
    _noterEchec('Pexels', `HTTP ${res.status}`);
    log.warn('pexels', res.status);
    return [];
  }
  _pexelsFails = 0; // reset on success
  const d = res.json();
  if (type === 'video') {
    return (d.videos || []).map(v => {
      /* Même raisonnement que pour Pixabay : le tri décroissant plaçait
       * le 3840×2160 60 fps en tête, soit des dizaines de Mo par clip
       * pour un montage qui travaille en 1620 px. On vise la variante
       * juste suffisante — la plus PETITE au-dessus de 1600 px — et on
       * ne retombe sur la plus grande que si rien d'autre n'existe. */
      const files = (v.video_files || []).filter(f => f.file_type === 'video/mp4')
        .sort((a, b) => (a.width || 0) - (b.width || 0));
      const best = files.find(f => (f.width || 0) >= 1600)
        || files[files.length - 1];
      if (!best) return null;
      return {
        kind: 'video', provider: 'Pexels', url: best.link,
        thumb: v.image, width: best.width, height: best.height, duration: v.duration,
        author: v.user && v.user.name, authorUrl: v.user && v.user.url,
        pageUrl: v.url, license: 'Pexels License (libre, sans attribution requise)',
        licenseUrl: 'https://www.pexels.com/license/', requiresAttribution: false,
        title: q, id: 'pexels_v_' + v.id,
      };
    }).filter(Boolean);
  }
  return (d.photos || []).map(p => ({
    kind: 'image', provider: 'Pexels',
    url: (p.src && (p.src.original || p.src.large2x)) || '',
    thumb: p.src && p.src.medium, width: p.width, height: p.height,
    author: p.photographer, authorUrl: p.photographer_url,
    pageUrl: p.url, license: 'Pexels License', licenseUrl: 'https://www.pexels.com/license/',
    requiresAttribution: false, title: p.alt || q, id: 'pexels_i_' + p.id,
  }));
}

async function searchPixabay(q, { type = 'image', perPage = 15 } = {}) {
  const key = config.keys().pixabay;
  if (!key) return [];
  const base = type === 'video' ? 'https://pixabay.com/api/videos/' : 'https://pixabay.com/api/';
  const u = new URL(base);
  u.searchParams.set('key', key);
  u.searchParams.set('q', q);
  u.searchParams.set('per_page', String(perPage));
  u.searchParams.set('safesearch', 'true');
  if (type !== 'video') u.searchParams.set('image_type', 'photo');
  const res = await fetchBuf(u.toString(), { timeout: _to(20000), retries: _rt() });
  if (!res.ok) { _noterEchec('Pixabay', `HTTP ${res.status}`); return []; }
  const d = res.json();
  return (d.hits || []).map(h => {
    if (type === 'video') {
      /* ── PRENDRE LA VARIANTE UTILE, PAS LA PLUS LOURDE ──────────────
       * On demandait `large` en priorité : du 3840×2160 pesant jusqu'à
       * 98 Mo pour UN clip. Résultat mesuré : `fetchBuf` rendait
       * « response too large », l'erreur remontait en « Pixabay média
       * illisible », et AUCUNE vidéo n'était jamais retenue — d'où les
       * « 0 videos » du dernier run.
       * Or le montage travaille en 1620 px de large : le 4K est
       * immédiatement réduit, donc intégralement téléchargé pour rien.
       * Tailles réelles d'un même clip (API Pixabay) :
       *   large  3840×2160  34,3 Mo
       *   small  1920×1080   8,0 Mo   <- suffisant, 4× plus léger
       *   tiny   1280×720    4,4 Mo
       * On privilégie donc `small`, avec `medium` en secours si absent. */
      const v = h.videos && (h.videos.small || h.videos.medium
        || h.videos.tiny || h.videos.large);
      if (!v || !v.url) return null;
      return {
        kind: 'video', provider: 'Pixabay', url: v.url,
        thumb: `https://i.vimeocdn.com/video/${h.picture_id}_640x360.jpg`,
        width: v.width, height: v.height, duration: h.duration,
        author: h.user, authorUrl: `https://pixabay.com/users/${h.user}-${h.user_id}/`,
        pageUrl: h.pageURL, license: 'Pixabay Content License',
        licenseUrl: 'https://pixabay.com/service/license-summary/',
        requiresAttribution: false, title: h.tags || q, id: 'pixabay_v_' + h.id,
      };
    }
    return {
      kind: 'image', provider: 'Pixabay', url: h.largeImageURL || h.webformatURL,
      thumb: h.previewURL, width: h.imageWidth, height: h.imageHeight,
      author: h.user, authorUrl: `https://pixabay.com/users/${h.user}-${h.user_id}/`,
      pageUrl: h.pageURL, license: 'Pixabay Content License',
      licenseUrl: 'https://pixabay.com/service/license-summary/',
      requiresAttribution: false, title: h.tags || q, id: 'pixabay_i_' + h.id,
    };
  }).filter(Boolean);
}

async function searchUnsplash(q, { perPage = 15, orientation } = {}) {
  const key = config.keys().unsplash;
  if (!key) return [];
  const u = new URL('https://api.unsplash.com/search/photos');
  u.searchParams.set('query', q);
  u.searchParams.set('per_page', String(perPage));
  if (orientation) u.searchParams.set('orientation', orientation);
  const res = await fetchBuf(u.toString(), {
    headers: { authorization: 'Client-ID ' + key }, timeout: _to(10000), retries: _rt(),
  });
  if (!res.ok) { _noterEchec('Unsplash', `HTTP ${res.status}`); return []; }
  const d = res.json();
  return (d.results || []).map(p => ({
    kind: 'image', provider: 'Unsplash', url: p.urls && (p.urls.full || p.urls.regular),
    thumb: p.urls && p.urls.small, width: p.width, height: p.height,
    author: p.user && p.user.name, authorUrl: p.user && p.user.links && p.user.links.html,
    pageUrl: p.links && p.links.html, license: 'Unsplash License',
    licenseUrl: 'https://unsplash.com/license', requiresAttribution: true,
    title: p.alt_description || q, id: 'unsplash_' + p.id,
  }));
}



/* ---------------------------- Shutterstock ---------------------------- */
/* Shutterstock : vidéos et images premium. OAuth2 client_credentials.
 * Clés : SHUTTERSTOCK_CONSUMER_KEY, SHUTTERSTOCK_CONSUMER_SECRET (env).
 * Le token est mis en cache (1h) pour éviter un appel OAuth par requête. */
let _sstToken = null;
let _sstTokenExpiry = 0;

async function _sstGetToken() {
  if (_sstToken && Date.now() < _sstTokenExpiry) return _sstToken;
  const cid = process.env.SHUTTERSTOCK_CONSUMER_KEY;
  const csec = process.env.SHUTTERSTOCK_CONSUMER_SECRET;
  if (!cid || !csec) return null;
  try {
    const res = await fetchBuf('https://api.shutterstock.com/v2/oauth/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'client_credentials',
        client_id: cid,
        client_secret: csec,
        scope: 'licenses.view media.view',
      }),
      timeout: _to(15000), retries: _rt(),
    });
    if (!res.ok) return null;
    const d = res.json();
    _sstToken = d.access_token;
    _sstTokenExpiry = Date.now() + (d.expires_in || 3600) * 1000 - 60000; // -1min marge
    log.info('Shutterstock token obtenu (expire dans ' + Math.round((d.expires_in || 3600) / 60) + ' min)');
    return _sstToken;
  } catch (e) {
    log.warn('Shutterstock OAuth échoué: ' + String(e.message || '').slice(0, 60));
    return null;
  }
}

async function searchShutterstock(q, { type = 'image', perPage = 15, orientation } = {}) {
  const token = await _sstGetToken();
  if (!token) return [];
  const isVideo = type === 'video';
  const base = isVideo
    ? 'https://api.shutterstock.com/v2/videos/search'
    : 'https://api.shutterstock.com/v2/images/search';
  const u = new URL(base);
  u.searchParams.set('query', q);
  u.searchParams.set('per_page', String(perPage));
  u.searchParams.set('view', 'full');
  if (orientation === 'portrait') u.searchParams.set('orientation', 'vertical');
  else if (orientation === 'landscape') u.searchParams.set('orientation', 'horizontal');

  try {
    const res = await fetchBuf(u.toString(), {
      headers: { authorization: 'Bearer ' + token },
      timeout: _to(15000), retries: _rt(),
    });
    if (!res.ok) {
      _noterEchec('Shutterstock', `HTTP ${res.status}`);
      log.warn('Shutterstock', res.status);
      return [];
    }
    const d = res.json();
    if (isVideo) {
      return (d.data || []).map(v => {
        const assets = v.assets || {};
        const preview = assets.preview_mp4 || {};
        const thumb = assets.thumb_jpgs || {};
        return {
          kind: 'video', provider: 'Shutterstock',
          url: preview.url || '',
          thumb: (thumb && thumb[0] && thumb[0].url) || null,
          width: preview.width || 1920, height: preview.height || 1080,
          duration: v.duration || 0,
          author: v.contributor && v.contributor.id ? 'Shutterstock/' + v.contributor.id : 'Shutterstock',
          authorUrl: '', pageUrl: '',
          license: 'Shutterstock License (licence éditoriale requise)',
          licenseUrl: 'https://www.shutterstock.com/license',
          requiresAttribution: false,
          title: v.description || q, id: 'sst_v_' + v.id,
        };
      }).filter(x => x.url);
    }
    return (d.data || []).map(p => {
      const assets = p.assets || {};
      const fullPreview = assets.full_jpg || assets.preview || {};
      return {
        kind: 'image', provider: 'Shutterstock',
        url: fullPreview.url || '',
        thumb: (assets.small_thumb || {}).url || '',
        width: p.width || 0, height: p.height || 0,
        author: p.contributor && p.contributor.id ? 'Shutterstock/' + p.contributor.id : 'Shutterstock',
        authorUrl: '', pageUrl: '',
        license: 'Shutterstock License (licence éditoriale requise)',
        licenseUrl: 'https://www.shutterstock.com/license',
        requiresAttribution: false,
        title: p.description || q, id: 'sst_i_' + p.id,
      };
    }).filter(x => x.url);
  } catch (e) {
    _noterEchec('Shutterstock', e.message);
    log.warn('Shutterstock search échoué: ' + String(e.message || '').slice(0, 60));
    return [];
  }
}

/** Openverse : ~700M médias CC, aucune clé requise. */
async function searchOpenverse(q, { type = 'image', perPage = 15 } = {}) {
  const base = type === 'video' ? 'https://api.openverse.org/v1/audio/' : 'https://api.openverse.org/v1/images/';
  if (type === 'video') return []; // openverse n'indexe pas la vidéo
  const u = new URL(base);
  u.searchParams.set('q', q);
  u.searchParams.set('page_size', String(perPage));
  u.searchParams.set('license_type', 'commercial,modification');
  u.searchParams.set('mature', 'false');
  try {
    const res = await fetchBuf(u.toString(), { timeout: _to(20000), retries: _rt() });
    if (!res.ok) { _noterEchec('Openverse', `HTTP ${res.status}`); return []; }
    const d = res.json();
    return (d.results || []).map(r => ({
      kind: 'image', provider: r.source ? `Openverse/${r.source}` : 'Openverse',
      url: r.url, thumb: r.thumbnail, width: r.width, height: r.height,
      author: r.creator, authorUrl: r.creator_url, pageUrl: r.foreign_landing_url,
      license: `${(r.license || 'cc').toUpperCase()} ${r.license_version || ''}`.trim(),
      licenseUrl: r.license_url, requiresAttribution: true,
      title: r.title || q, id: 'ov_' + r.id,
    })).filter(x => x.url);
  } catch (e) { _noterEchec('Openverse', e.message); return []; }
}

/** Wikimedia Commons : images libres, aucune clé requise. */
/**
 * VIDÉOS LIBRES DE WIKIMEDIA COMMONS — le seul fournisseur de B-roll
 * réellement gratuit et SANS CLÉ.
 *
 * Pexels et Pixabay proposent d'excellentes vidéos, mais leurs API exigent
 * une clé : vérifié, `api.pexels.com/videos` répond HTTP 401 sans elle. Sans
 * ce fournisseur, un studio sans clé n'aurait donc AUCUNE séquence animée et
 * resterait bloqué sur des photos fixes.
 *
 * Les fichiers Commons sont en WebM/OGV, souvent longs (5 min) : le
 * téléchargement ne récupère qu'une tranche, et le renderer n'en garde que
 * quelques secondes.
 */
/**
 * INTERNET ARCHIVE — vraies archives historiques et politiques. §3.
 *
 * Complète Wikimedia Commons, dont le catalogue vidéo est étroit. On
 * restreint la recherche aux licences Creative Commons et au domaine public
 * (`licenseurl`) : sans ce filtre, archive.org renvoie aussi des captations
 * télé sous droits, qu'on ne peut pas reprendre librement.
 * Aucune clé requise.
 */
async function searchArchive(q, { perPage = 8, wantVideo = true } = {}) {
  try {
    /* ── LE TYPE « image » SEUL RATE L'ESSENTIEL DES ARCHIVES ──
     * Mesuré : `mediatype:image` renvoie 0 document sur « Thomas
     * Sankara », alors que `movies` en renvoie 5. Sur Internet Archive,
     * les photographies historiques sont massivement rangées sous
     * `texts` (livres et journaux numérisés, dont on extrait les
     * planches) ou `image`, rarement les deux. En n'interrogeant qu'un
     * seul type, on se privait de la source la plus riche en archives
     * africaines — précisément ce que le studio cherche.
     * On élargit donc aux trois types pertinents. */
    const type = wantVideo ? 'movies' : '"image" OR "texts"';
    const requete = `(${q}) AND mediatype:(${type}) AND licenseurl:(*creativecommons*)`;
    const u = new URL('https://archive.org/advancedsearch.php');
    u.searchParams.set('q', requete);
    ['identifier', 'title', 'licenseurl', 'creator', 'year'].forEach(f => u.searchParams.append('fl[]', f));
    u.searchParams.set('rows', String(perPage));
    u.searchParams.set('output', 'json');

    const res = await fetchBuf(u.toString(), {
      headers: { 'user-agent': UA_NAV }, timeout: _to(10000), retries: _rt(),
    });
    if (!res.ok) { _noterEchec('Internet Archive', `HTTP ${res.status}`); return []; }
    const docs = ((res.json().response || {}).docs) || [];

    /* ── LES MÉTADONNÉES SE LISENT EN PARALLÈLE ──
     * Une requête `metadata` PAR résultat, en série : sur 8 documents,
     * cela fait 8 allers-retours enchaînés. Ici la recherche prend 0,4 s,
     * mais chez l'utilisateur (liaison ~20× plus lente) l'ensemble
     * dépassait le budget et Archive.org rendait 0 résultat en 6,2 s —
     * avant même d'atteindre son plafond, donc sans message clair.
     *
     * On interroge désormais les documents de front, et on en limite le
     * nombre : au-delà de 5, le coût dépasse le bénéfice puisqu'un seul
     * visuel sera retenu par plan. */
    const aInterroger = docs.slice(0, Math.min(perPage, 5));
    const metas = await Promise.allSettled(aInterroger.map(doc =>
      fetchBuf('https://archive.org/metadata/' + encodeURIComponent(doc.identifier),
        { headers: { 'user-agent': UA_NAV }, timeout: _to(15000), retries: 0 })));

    const sorties = [];
    for (let i = 0; i < aInterroger.length; i++) {
      const doc = aInterroger[i];
      try {
        const r = metas[i];
        if (r.status !== 'fulfilled' || !r.value.ok) continue;
        const meta = r.value;
        const m = meta.json();
        const fichiers = (m.files || []).filter(f => {
          const n = String(f.name || '').toLowerCase();
          return wantVideo
            ? /\.(mp4|m4v|ogv|webm)$/.test(n)
            : /\.(jpe?g|png)$/.test(n);
        }).sort((a, b) => Number(a.size || 0) - Number(b.size || 0));
        // Le plus petit fichier exploitable : on ne veut pas 2 Go pour 3 s
        const f = fichiers.find(x => Number(x.size || 0) > 200000) || fichiers[0];
        if (!f || !m.server || !m.dir) continue;

        sorties.push({
          kind: wantVideo ? 'video' : 'image',
          provider: 'Internet Archive',
          url: `https://${m.server}${m.dir}/${encodeURIComponent(f.name)}`,
          thumb: `https://archive.org/services/img/${encodeURIComponent(doc.identifier)}`,
          width: Number(f.width) || 0, height: Number(f.height) || 0,
          duration: Number(f.length) || undefined,
          author: doc.creator || 'Internet Archive',
          authorUrl: 'https://archive.org/details/' + doc.identifier,
          pageUrl: 'https://archive.org/details/' + doc.identifier,
          license: /publicdomain/.test(String(doc.licenseurl)) ? 'Domaine public' : 'Creative Commons',
          licenseUrl: doc.licenseurl || '',
          requiresAttribution: true,
          title: doc.title || q,
          id: 'ia_' + sha1(doc.identifier).slice(0, 12),
          archive: true,
          partiel: !!wantVideo,     // fichiers longs : téléchargement partiel
        });
      } catch (e) { /* item illisible : on passe au suivant */ }
    }
    return sorties;
  } catch (e) { _noterEchec('Internet Archive', e.message); log.warn('archive.org', String(e.message).slice(0, 70)); return []; }
}

async function searchWikimediaVideo(q, { perPage = 8, format } = {}) {
  const u = new URL('https://commons.wikimedia.org/w/api.php');
  u.searchParams.set('action', 'query');
  u.searchParams.set('format', 'json');
  u.searchParams.set('generator', 'search');
  u.searchParams.set('gsrsearch', `filetype:video ${q}`);
  u.searchParams.set('gsrnamespace', '6');
  u.searchParams.set('gsrlimit', String(perPage));
  u.searchParams.set('prop', 'imageinfo');
  u.searchParams.set('iiprop', 'url|size|mime|extmetadata|dimensions');
  try {
    const res = await fetchBuf(u.toString(), { timeout: _to(20000), retries: _rt() });
    if (!res.ok) { _noterEchec('Wikimedia video', `HTTP ${res.status}`); return []; }
    const pages = ((res.json().query || {}).pages) || {};
    return Object.values(pages).map(p => {
      const ii = p.imageinfo && p.imageinfo[0];
      if (!ii || !ii.url) return null;
      if (!/^video\//.test(ii.mime || '')) return null;
      const em = ii.extmetadata || {};
      const duree = Number(ii.duration || (em.Duration && em.Duration.value) || 0);
      // Une vidéo de 213×160 ne sert à rien en 1080×1920
      if ((ii.width || 0) < 640) return null;

      /* Commons héberge beaucoup de captations qui ne sont PAS du B-roll :
       * visioconférences, tutoriels Wikipédia, conférences filmées en plan
       * fixe, contenus inadaptés à une chaîne d'information. Un plan de
       * webcam en pleine vidéo journalistique se voit immédiatement. */
      const titre = String(p.title || '').toLowerCase();
      const REJET = /(wikipedia|wikimedia|wikidata|wiki\s|edit-?a-?thon|office hour|webinar|tutorial|training|lecture|conference call|zoom|interview|presentation|screencast|logo|animation test|sex|nude|porn)/;
      if (REJET.test(titre)) return null;
      return {
        kind: 'video', provider: 'Wikimedia Commons',
        url: ii.url, thumb: ii.thumburl || '',
        width: ii.width, height: ii.height, duration: duree || undefined,
        author: stripHtml((em.Artist && em.Artist.value) || '').slice(0, 60) || 'Wikimedia',
        authorUrl: ii.descriptionurl, pageUrl: ii.descriptionurl,
        license: (em.LicenseShortName && em.LicenseShortName.value) || 'CC',
        licenseUrl: (em.LicenseUrl && em.LicenseUrl.value) || ii.descriptionurl,
        requiresAttribution: true,
        title: (p.title || '').replace(/^File:/, '').replace(/\.\w+$/, ''),
        id: 'wmv_' + p.pageid,
        // Ces fichiers sont longs : on limite l'octet téléchargé
        partiel: true,
      };
    }).filter(Boolean);
  } catch (e) { _noterEchec('Wikimedia video', e.message); log.warn('wikimedia-video', e.message.slice(0, 70)); return []; }
}

async function searchWikimedia(q, { perPage = 12 } = {}) {
  const u = new URL('https://commons.wikimedia.org/w/api.php');
  u.searchParams.set('action', 'query');
  u.searchParams.set('format', 'json');
  u.searchParams.set('generator', 'search');
  u.searchParams.set('gsrsearch', `filetype:bitmap ${q}`);
  u.searchParams.set('gsrnamespace', '6');
  u.searchParams.set('gsrlimit', String(perPage));
  u.searchParams.set('prop', 'imageinfo');
  u.searchParams.set('iiprop', 'url|extmetadata|size');
  u.searchParams.set('iiurlwidth', '1920');
  try {
    const res = await fetchBuf(u.toString(), { timeout: _to(20000), retries: _rt() });
    if (!res.ok) { _noterEchec('Wikimedia', `HTTP ${res.status}`); return []; }
    const d = res.json();
    const pages = (d.query && d.query.pages) || {};
    return Object.values(pages).map(p => {
      const ii = p.imageinfo && p.imageinfo[0];
      if (!ii) return null;
      const em = ii.extmetadata || {};
      const artist = stripHtml((em.Artist && em.Artist.value) || '');
      return {
        kind: 'image', provider: 'Wikimedia Commons',
        url: ii.thumburl || ii.url, thumb: ii.thumburl || ii.url,
        width: ii.thumbwidth || ii.width, height: ii.thumbheight || ii.height,
        author: artist.slice(0, 60) || 'Wikimedia',
        authorUrl: ii.descriptionurl, pageUrl: ii.descriptionurl,
        license: (em.LicenseShortName && em.LicenseShortName.value) || 'CC',
        licenseUrl: (em.LicenseUrl && em.LicenseUrl.value) || ii.descriptionurl,
        requiresAttribution: true,
        title: (p.title || '').replace(/^File:/, ''), id: 'wm_' + p.pageid,
      };
    }).filter(Boolean);
  } catch (e) { _noterEchec('Wikimedia', e.message); return []; }
}

/** NASA image library — visuels satellites/espace, sans clé. */
async function searchNasa(q, { perPage = 8 } = {}) {
  try {
    const u = new URL('https://images-api.nasa.gov/search');
    u.searchParams.set('q', q);
    u.searchParams.set('media_type', 'image');
    const res = await fetchBuf(u.toString(), { timeout: _to(8000), retries: _rt() });
    if (!res.ok) { _noterEchec('NASA', `HTTP ${res.status}`); return []; }
    const items = ((res.json().collection || {}).items || []).slice(0, perPage);
    return items.map(it => {
      const d = (it.data && it.data[0]) || {};
      const link = (it.links && it.links[0] && it.links[0].href) || '';
      return {
        kind: 'image', provider: 'NASA', url: link, thumb: link,
        author: d.center || 'NASA', authorUrl: 'https://images.nasa.gov',
        pageUrl: 'https://images.nasa.gov/details-' + d.nasa_id,
        license: 'Domaine public (NASA)', licenseUrl: 'https://www.nasa.gov/multimedia/guidelines/',
        requiresAttribution: false, title: d.title || q, id: 'nasa_' + d.nasa_id,
      };
    }).filter(x => x.url);
  } catch (e) { _noterEchec('NASA', e.message); return []; }
}

/* ═══════════════ RECHERCHE ÉLARGIE — TOUT LE WEB ═══════════════
 *
 * Les banques d'images libres (Pexels, Pixabay…) ne contiennent PAS
 * l'actualité : ni le raffinerie de Dangote, ni un sommet de la CEDEAO, ni
 * un chef d'État. Elles ne proposent que des visuels génériques et intemporels.
 * Pour un média d'actualité panafricain, c'est insuffisant.
 *
 * On ajoute donc trois moteurs qui ratissent le web entier :
 *   · DuckDuckGo Images — index très large, aucune clé (vérifié : 79 résultats
 *     HD sur « dangote refinery », dont du 2560×1438) ;
 *   · Bing Images — second avis, couverture différente ;
 *   · GDELT — photos de UNE des articles de presse du monde entier, avec
 *     filtre temporel : c'est la source de FRAÎCHEUR (articles du jour même).
 *
 * ⚠ Ces visuels sont sous droits : ils relèvent de la courte citation /
 * usage éditorial. C'est pourquoi le domaine d'origine est toujours renseigné
 * et `requiresAttribution` est vrai — le crédit s'incruste à l'écran.
 */

const UA_NAV = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

function hostOf(u) {
  try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return 'web'; }
}

/* ── DOMAINES À BANNIR ──
 * Les banques payantes n'exposent publiquement que des aperçus BARRÉS D'UN
 * FILIGRANE : utilisées telles quelles, elles ruinent la crédibilité de la
 * vidéo (constaté en test : alamy, shutterstock, dreamstime, freepik sortaient
 * en tête sur des sujets d'actualité). S'y ajoutent les agrégateurs qui ne
 * servent que des vignettes recompressées.
 */
const DOMAINES_BANNIS = [
  'alamy.com', 'shutterstock.com', 'dreamstime.com', 'istockphoto.com',
  'gettyimages.com', 'gettyimages.fr', '123rf.com', 'depositphotos.com',
  'freepik.com', 'vecteezy.com', 'canstockphoto.com', 'stockphoto',
  'agefotostock.com', 'photoshelter.com', 'shutterstock.net',
  'pinterest.com', 'pinimg.com', 'lookaside.fbsbx.com',
  'slideshare.net', 'scribd.com', 'researchgate.net',
  /* Vignettes de plateformes vidéo/sociales : ce sont des CAPTURES d'écran
   * (visage de youtubeur, sondage Instagram, bandeau de chaîne), jamais des
   * visuels d'illustration. Constaté en production : une miniature YouTube
   * sans rapport occupait un plan entier. */
  'youtube.com', 'ytimg.com', 'youtu.be', 'tiktok.com', 'tiktokcdn.com',
  'instagram.com', 'cdninstagram.com', 'fbcdn.net', 'twimg.com',
  'dailymotion.com', 'dmcdn.net', 'vimeocdn.com',
];

/* Pays et grandes villes d'Afrique : servent d'ancrage quand une requête
 * trop précise ne ramène aucune vidéo. */
const ANCRAGES = ['nigeria', 'ghana', 'senegal', 'mali', 'togo', 'benin', 'niger',
  'guinea', 'guinee', 'burkina', 'ivory coast', 'cote ivoire', 'ivoire', 'cameroon',
  'cameroun', 'gabon', 'congo', 'kenya', 'ethiopia', 'ethiopie', 'tanzania',
  'uganda', 'rwanda', 'zambia', 'zimbabwe', 'morocco', 'maroc', 'algeria',
  'algerie', 'tunisia', 'tunisie', 'egypt', 'egypte', 'sudan', 'angola',
  'mozambique', 'botswana', 'namibia', 'namibie', 'south africa', 'afrique',
  'africa', 'lagos', 'abuja', 'accra', 'abidjan', 'dakar', 'nairobi', 'kinshasa',
  'lome', 'cotonou', 'bamako', 'niamey', 'douala', 'casablanca', 'tunis', 'cairo'];

/**
 * Extrait l'ancrage géographique d'une requête (« Zamfara state Nigeria
 * village » → « Nigeria »). Sert de requête de repli pour la vidéo.
 */
function ancrageGeographique(q) {
  const s = String(q || '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  // Les libellés composés d'abord (« south africa » avant « africa »)
  const trouve = ANCRAGES.slice().sort((a, b) => b.length - a.length)
    .find(a => s.includes(a));
  return trouve || '';
}

/** Vrai si l'URL provient d'une banque à filigrane ou d'un agrégateur inutile. */
function domaineBanni(u) {
  const h = String(u || '').toLowerCase();
  return DOMAINES_BANNIS.some(d => h.includes(d));
}

/** Jeton anti-robot de DuckDuckGo, requis avant toute recherche d'images. */
async function ddgToken(q) {
  const res = await fetchBuf('https://duckduckgo.com/?q=' + encodeURIComponent(q) + '&iax=images&ia=images',
    { headers: { 'user-agent': UA_NAV }, timeout: _to(8000), retries: _rt() });
  if (!res.ok) { _noterEchec('DuckDuckGo', `HTTP ${res.status}`); return null; }
  const m = /vqd=["']?(4-[0-9]+)/.exec(res.text());
  return m ? m[1] : null;
}

/** DuckDuckGo Images — le web entier, sans clé d'API. */
async function searchDuckDuckGo(q, { perPage = 20, format } = {}) {
  try {
    const vqd = await ddgToken(q);
    if (!vqd) return [];
    // filtre de taille : on ne veut que du grand format, exploitable en 1080p+
    const u = 'https://duckduckgo.com/i.js?l=fr-fr&o=json&q=' + encodeURIComponent(q)
      + '&vqd=' + vqd + '&f=' + encodeURIComponent(',,,size:Large,,') + '&p=1';
    const res = await fetchBuf(u, {
      headers: { 'user-agent': UA_NAV, referer: 'https://duckduckgo.com/', accept: 'application/json' },
      timeout: _to(10000), retries: _rt(),
    });
    if (!res.ok) return [];
    const d = res.json();
    return (d.results || [])
      .filter(r => !domaineBanni(r.url) && !domaineBanni(r.image))
      .slice(0, perPage).map(r => ({
      kind: 'image', provider: hostOf(r.url || r.image),
      url: r.image, thumb: r.thumbnail,
      width: Number(r.width) || 0, height: Number(r.height) || 0,
      // r.source vaut « Bing » (moteur relais) : on crédite le SITE d'origine
      author: hostOf(r.url || r.image),
      authorUrl: r.url, pageUrl: r.url,
      license: 'Usage éditorial — crédit affiché',
      licenseUrl: r.url, requiresAttribution: true,
      title: r.title || q, id: 'ddg_' + sha1(String(r.image)).slice(0, 12),
      web: true,
    })).filter(x => x.url);
  } catch (e) { _noterEchec('DuckDuckGo', e.message); log.warn('duckduckgo', e.message.slice(0, 80)); return []; }
}

/** Bing Images — second moteur généraliste, couverture complémentaire. */
async function searchBing(q, { perPage = 20 } = {}) {
  try {
    const u = 'https://www.bing.com/images/async?q=' + encodeURIComponent(q)
      + '&first=0&count=' + Math.max(20, perPage)
      + '&adlt=moderate&qft=' + encodeURIComponent('+filterui:imagesize-large');
    const res = await fetchBuf(u, {
      headers: { 'user-agent': UA_NAV, 'accept-language': 'fr-FR,fr;q=0.9,en;q=0.8' },
      timeout: _to(10000), retries: _rt(),
    });
    if (!res.ok) { _noterEchec('Bing', `HTTP ${res.status}`); return []; }
    const html = res.text();
    const out = [];
    // Les métadonnées sont sérialisées en JSON HTML-échappé dans l'attribut m=""
    const re = /m="(\{&quot;[^"]*?\})"/g;
    let m;
    while ((m = re.exec(html)) && out.length < perPage) {
      try {
        const json = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
        if (!json.murl) continue;
        if (domaineBanni(json.purl) || domaineBanni(json.murl)) continue;
        out.push({
          kind: 'image', provider: hostOf(json.purl || json.murl),
          url: json.murl, thumb: json.turl,
          width: 0, height: 0,
          author: hostOf(json.purl || json.murl),
          authorUrl: json.purl, pageUrl: json.purl,
          license: 'Usage éditorial — crédit affiché',
          licenseUrl: json.purl, requiresAttribution: true,
          title: json.t || json.desc || q,
          id: 'bing_' + sha1(String(json.murl)).slice(0, 12),
          web: true,
        });
      } catch (e) { /* entrée illisible : on passe */ }
    }
    return out;
  } catch (e) { _noterEchec('Bing', e.message); log.warn('bing', e.message.slice(0, 80)); return []; }
}

/**
 * GDELT — images de UNE de la presse mondiale. C'est LA source de fraîcheur :
 * on peut exiger des articles des dernières 24 h à 3 mois.
 * GDELT impose une requête toutes les ~5 s : on sérialise les appels.
 */
let gdeltDernier = 0;
/* ── DISJONCTEUR GDELT ───────────────────────────────────────────────
 * Relevé sur un run complet de l'utilisateur : 20 messages
 * « gdelt saturé (429), nouvelle tentative dans 7s / 14s », soit 203 s
 * d'attente pure pour ZÉRO résultat. Le budget média (792 s) a explosé
 * et 13 plans sur 25 ont basculé d'un coup en illustration IA.
 *
 * Le rythme de 6 s entre appels et les 2 réessais étaient conçus pour
 * un GDELT ponctuellement saturé. Quand il l'est DURABLEMENT, chaque
 * plan repaie l'addition. On coupe donc la source pour le reste de la
 * production après quelques refus consécutifs : une source qui ne rend
 * rien ne doit pas consommer le temps des autres. */
let gdeltRefus = 0;
let gdeltCoupeJusqua = 0;
const GDELT_MAX_REFUS = Number(process.env.GDELT_MAX_REFUS) || 3;
let gdeltFile = Promise.resolve();     // sérialise les appels concurrents
async function searchGdelt(q, { perPage = 12, timespan = '3months' } = {}) {
  /* Disjoncteur : si GDELT a refusé plusieurs fois de suite, on ne le
   * sollicite plus pendant un moment. Rendre la main immédiatement laisse
   * le budget aux sources qui répondent. */
  if (Date.now() < gdeltCoupeJusqua) return [];

  /* Le quota est appliqué par IP, pas par appel : deux recherches lancées en
   * parallèle par le pipeline se faisaient toutes deux rejeter. On met les
   * requêtes à la queue leu leu et on respecte 6 s d'écart (mesuré : 5 s
   * exactement n'est pas toujours suffisant). */
  const monTour = gdeltFile.then(async () => {
    const attente = 6000 - (Date.now() - gdeltDernier);
    if (attente > 0) await new Promise(r => setTimeout(r, attente));
    gdeltDernier = Date.now();
  });
  gdeltFile = monTour.catch(() => {});
  await monTour;
  try {
    const u = new URL('https://api.gdeltproject.org/api/v2/doc/doc');
    u.searchParams.set('query', q);
    u.searchParams.set('mode', 'artlist');
    u.searchParams.set('maxrecords', String(Math.min(75, perPage * 3)));
    u.searchParams.set('format', 'json');
    u.searchParams.set('sort', 'datedesc');       // le plus récent d'abord
    u.searchParams.set('timespan', timespan);
    /* GDELT répond 429 quand l'IP a déjà interrogé l'API récemment — ce qui
     * arrive vite derrière une IP partagée. On patiente et on réessaie
     * plutôt que d'abandonner la seule source vraiment fraîche. */
    /* ── GDELT COUTE PLUS QU'IL NE RAPPORTE ────────────────────────
     * Observé sur TOUS les journaux de production : « gdelt saturé (429),
     * nouvelle tentative dans 7s » puis « dans 14s » puis « écarté pour
     * 20 min ». Soit 21 s perdues par run, à chaque run, sans qu'aucun
     * visuel n'en soit jamais issu.
     * Mesuré ici : une recherche vidéo Pexels a mis 83 s, dont l'essentiel
     * passé à attendre GDELT.
     * On passe donc à UN SEUL essai et une coupure immédiate au premier
     * 429 : la source reste disponible quand elle fonctionne, mais elle
     * ne retarde plus la cascade quand elle est saturée.
     * GDELT_ESSAIS=3 rétablit l'ancien comportement. */
    const _gdeltEssais = Number(process.env.GDELT_ESSAIS) || 1;
    let res = null;
    for (let essai = 0; essai < _gdeltEssais; essai++) {
      res = await fetchBuf(u.toString(), {
        headers: { 'user-agent': UA_NAV }, timeout: _to(10000), retries: _rt(),
      }).catch(() => null);
      if (res && res.ok) break;
      if (res && res.status === 429) {
        _noterEchec('GDELT', 'HTTP 429');
        gdeltRefus++;
        if (gdeltRefus >= GDELT_MAX_REFUS || _gdeltEssais === 1) {
          /* Saturation durable : on écarte la source pour 20 minutes.
           * Sans cela, chaque plan repayait jusqu'à 21 s d'attente pour
           * rien — 203 s perdues sur un seul run, mesuré. */
          gdeltCoupeJusqua = Date.now() + (Number(process.env.GDELT_PAUSE_MS) || 1200000);
          log.warn('gdelt saturé durablement — source écartée pour 20 min');
          return [];
        }
        if (essai < 2) {
          const pause = 7000 * (essai + 1);
          log.warn(`gdelt saturé (429), nouvelle tentative dans ${pause / 1000}s`);
          await new Promise(r => setTimeout(r, pause));
          gdeltDernier = Date.now();
          continue;
        }
      }
      if (res && res.ok) gdeltRefus = 0;   // la source est revenue
      break;
    }
    if (!res || !res.ok) { _noterEchec('GDELT', `HTTP ${res && res.status || 'réseau'}`); return []; }
    _noterSucces('GDELT');
    const txt = res.text();
    if (!txt.trim().startsWith('{')) return [];   // message de quota
    const arts = (JSON.parse(txt).articles || []).filter(a => a.socialimage);
    const vus = new Set();
    const out = [];
    for (const a of arts) {
      if (vus.has(a.socialimage)) continue;
      if (domaineBanni(a.url) || domaineBanni(a.socialimage)) continue;
      vus.add(a.socialimage);
      out.push({
        kind: 'image', provider: a.domain || hostOf(a.url),
        url: a.socialimage, thumb: a.socialimage,
        width: 0, height: 0,
        author: a.domain || hostOf(a.url), authorUrl: a.url, pageUrl: a.url,
        license: 'Usage éditorial — crédit affiché', licenseUrl: a.url,
        requiresAttribution: true,
        title: a.title || q, id: 'gdelt_' + sha1(String(a.socialimage)).slice(0, 12),
        web: true, news: true,
        publishedAt: a.seendate || '', country: a.sourcecountry || '',
      });
      if (out.length >= perPage) break;
    }
    return out;
  } catch (e) { _noterEchec('GDELT', e.message); log.warn('gdelt', e.message.slice(0, 80)); return []; }
}

/* --------------------------- Orchestration --------------------------- */

const PROVIDERS = {
  pexels: searchPexels, pixabay: searchPixabay, unsplash: searchUnsplash,
  shutterstock: searchShutterstock,
  openverse: searchOpenverse, wikimedia: searchWikimedia, nasa: searchNasa,
  wikimediaVideo: searchWikimediaVideo, archive: searchArchive,
  // moteurs « tout le web » : actualité, personnalités, lieux précis
  duckduckgo: searchDuckDuckGo, bing: searchBing, gdelt: searchGdelt,
};

/**
 * Fournisseurs par défaut. Modifiable par WEB_SEARCH=0 pour revenir aux
 * seules banques libres de droits (mode « juridiquement prudent »).
 */
function defaultProviders() {
  // §3 · « archive » ajoute de vraies archives historiques et politiques,
  // que les banques de stock ne contiennent pas.
  // Le chemin par défaut reste limité aux sources gratuites/licences ouvertes;
  // Shutterstock n’est accessible que par une sélection explicite hors CLI.
  const banques = ['pexels', 'pixabay', 'unsplash', 'openverse', 'wikimedia', 'archive'];
  if (process.env.WEB_SEARCH === '0') return banques;
  return [...banques, 'duckduckgo', 'bing', 'gdelt'];
}

/* ---- Pertinence : le titre/description doit vraiment parler du sujet ---- */

const STOP = new Set(['the', 'a', 'an', 'of', 'in', 'on', 'at', 'and', 'or', 'for', 'with',
  'de', 'la', 'le', 'les', 'des', 'du', 'un', 'une', 'et', 'aux', 'sur', 'dans',
  'mais', 'donc', 'car', 'ni', 'que', 'qui', 'quoi', 'dont', 'ce', 'cet', 'cette', 'ces',
  'son', 'sa', 'ses', 'leur', 'leurs', 'is', 'are', 'was', 'were', 'be', 'been', 'to', 'by',
  'as', 'it', 'its', 'this', 'that', 'these', 'those', 'from', 'into', 'about', 'after',
  'before', 'than', 'then', 'not', 'no', 'yes', 'do', 'does', 'did', 'have', 'has', 'had']);

function terms(q) {
  return String(q || '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9]+/).filter(w => w.length > 2 && !STOP.has(w));
}

/** 0 → hors sujet, 1 → tous les mots-clés présents. */
function relevance(asset, query) {
  const qs = terms(query);
  if (!qs.length) return 0.5;
  const hay = terms([asset.title, asset.tags, asset.provider === 'Wikimedia Commons' ? '' : asset.author]
    .filter(Boolean).join(' ')).join(' ');
  if (!hay) return 0.15;
  let hit = 0;
  for (const w of qs) {
    if (hay.includes(w)) hit++;
    else if (w.length > 5 && hay.includes(w.slice(0, Math.max(4, w.length - 2)))) hit += 0.6;
  }
  return hit / qs.length;
}

function scoreAsset(a, { format, wantVideo, query, contexte: ctx } = {}) {
  let s = 0;
  const w = a.width || 0, h = a.height || 0;
  const px = w * h;
  /* Bing et GDELT ne publient pas les dimensions : les noter « 1 point »
   * comme une vignette reviendrait à éliminer d'office toute l'actualité.
   * On leur accorde une note neutre ; la taille réelle est de toute façon
   * vérifiée au téléchargement, et les trop petites images sont rejetées. */
  if (!px) s += 14;
  else if (px >= 1920 * 1080) s += 26;
  else if (px >= 1280 * 720) s += 16;
  else if (px >= 800 * 600) s += 7;
  else s += 1;
  if (px) {
    const ar = h ? w / h : 1.5;
    if (format === 'vertical') s += ar < 1 ? 20 : ar < 1.2 ? 10 : 0;
    else s += ar > 1.4 ? 20 : ar > 1.1 ? 10 : 0;
  } else s += 8;
  if (a.kind === 'video') s += wantVideo ? 24 : -8;
  /* Vidéo obtenue via l'ancrage géographique : elle montre le bon pays mais
   * pas l'événement précis. Elle reste préférable à une photo hors sujet,
   * jamais à une photo de presse qui colle exactement à la phrase. */
  if (a._repli) s -= 30;

  /* ── PRIME DE FRAÎCHEUR ──
   * Une photo de presse parue cette semaine vaut mieux qu'un visuel de
   * banque intemporel quand le sujet est d'actualité. */
  if (a.news) {
    s += 18;
    const d = String(a.publishedAt || '');
    const m = /^(\d{4})(\d{2})(\d{2})/.exec(d);
    if (m) {
      const jours = (Date.now() - Date.parse(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`)) / 86400000;
      if (jours <= 2) s += 26; else if (jours <= 7) s += 20;
      else if (jours <= 30) s += 12; else if (jours <= 90) s += 5;
    }
  }

  // ★ la pertinence pèse le plus lourd : un beau visuel hors sujet est inutile
  const rel = query != null ? relevance(a, query) : 0.5;
  a._rel = rel;
  s += rel * 70;
  if (rel < 0.34) s -= 55;   // quasi éliminé

  // qualité éditoriale par fournisseur (banques stock = visuels "propres")
  /* ── LE CLASSEMENT DES SOURCES DÉPEND DU SUJET ──
   * Auparavant fixe : Pexels +26, Wikimedia -4. Sur un sujet historique,
   * cela plaçait mécaniquement les photos de stock devant les archives —
   * c'est la cause structurelle du contresens « étudiants modernes pour
   * Tombouctou ». Sur un sujet patrimonial, la hiérarchie s'inverse. */
  const archivistique = ctx && (ctx.epoque === 'historique'
    || (ctx.natures || []).includes('patrimoine'));
  const rank = archivistique
    ? { 'Wikimedia Commons': 30, 'Internet Archive': 28, Pexels: -6, Pixabay: -6, Unsplash: -4, NASA: 4 }
    : { Pexels: 26, Pixabay: 24, Unsplash: 20, NASA: 6, 'Wikimedia Commons': -4 };
  const prov = String(a.provider || '');
  s += rank[a.provider] != null ? rank[a.provider]
    : prov.startsWith('Openverse') ? 6
      // Presse et web : très pertinents sur l'actualité, notés comme les
      // bonnes banques, la pertinence textuelle faisant le tri final.
      : a.news ? 22
        : a.web ? 16
          : 0;

  /* ── TEST DU BON SENS (§3) ──
   * Un visuel anachronique ou dépaysé est écarté quelle que soit sa
   * qualité technique : une photo 4K d'étudiants sur un campus moderne ne
   * documente pas une université du XVe siècle. */
  if (ctx) {
    try {
      const verdict = require('./contexte').coherenceVisuelle(a, ctx);
      s -= verdict.penalite;
      if (!verdict.ok) a._incoherent = verdict.raison;
    } catch (e) { /* module absent : on garde le score nominal */ }
  }

  /* Rejet des sources qui ne fournissent jamais un visuel exploitable :
   * pictogrammes, logos de site, pixels de suivi, vignettes de CDN social. */
  const u = String(a.url || '').toLowerCase();
  if (/\b(logo|favicon|sprite|placeholder|avatar|1x1|pixel)\b/.test(u)) s -= 60;
  if (/\.(svg|ico|gif)(\?|$)/.test(u)) s -= 50;
  // Aperçus filigranés : le mot apparaît souvent dans le chemin du fichier
  if (/(watermark|comp\/|preview|sample|-wm[-.]|stock-photo|stock-vector)/.test(u)) s -= 55;
  if (domaineBanni(u)) s -= 500;   // ceinture et bretelles

  // pénalise les scans/documents/cartes postales qui polluent Wikimedia
  const t = String(a.title || '').toLowerCase();
  if (/\b(diary|diaries|manuscript|letter|page \d|portrait of|engraving|coat of arms|logo|map of|stamp|banknote scan|title page|book|newspaper|drawing|sketch|painting)\b/.test(t)) s -= 45;
  if (/\.(svg|pdf|tif)$/i.test(t)) s -= 30;
  if (a.duration && a.duration > 3 && a.duration < 45) s += 6;
  return s;
}

/**
 * Recherche multi-source, dédupliquée et classée.
 */
async function search(query, opts = {}) {
  const {
    format = 'landscape', wantVideo = false, limit = 24,
    providers = defaultProviders(),
    timespan, contexte: ctx = null,
  } = opts;
  const orientation = format === 'vertical' ? 'portrait' : format === 'square' ? 'square' : 'landscape';
  const jobs = [];
  const bankOutcomes = [];
  const addBankJob = (provider, fn, args, mediaType) => {
    if (!fn) return;
    if (_fournisseurMort(provider)) {
      bankOutcomes.push({ provider, mediaType, candidates: 0, rejected: 'circuit ouvert' });
      return;
    }
    jobs.push(() => _providerRequest(provider, () => fn(query, args)).then(outcome => {
      bankOutcomes.push({ provider, mediaType, candidates: outcome.items.length,
        latencyMs: outcome.latencyMs || 0,
        rejected: outcome.error || outcome.failureReason || outcome.skipped || '' });
      return outcome.items.map(item => ({ ...item, _providerLatencyMs: outcome.latencyMs || 0 }));
    }));
  };
  for (const p of providers) {
    const fn = PROVIDERS[p];
    if (!fn) continue;
    addBankJob(p, fn, { type: 'image', perPage: 12, orientation, format, timespan }, 'image');
    if (wantVideo && (p === 'pexels' || p === 'pixabay' || p === 'shutterstock')) {
      addBankJob(p, fn, { type: 'video', perPage: 8, orientation }, 'video');
    }
  }
  /* B-ROLL SANS CLÉ : Pexels/Pixabay exigent une clé (401 sans elle).
   * Wikimedia Commons est la seule source de vidéo libre interrogeable
   * sans inscription : sans elle, un studio non configuré n'aurait que des
   * photos fixes — exactement le défaut signalé. */
  if (wantVideo) {
    addBankJob('wikimediaVideo', searchWikimediaVideo, { perPage: 8, format }, 'video');
    /* Le catalogue vidéo de Commons est bien plus étroit que son catalogue
     * photo : « Zamfara state Nigeria village » ne renvoie rien alors que
     * « Nigeria » renvoie quatre séquences. On relance donc avec les seuls
     * ANCRAGES de la requête (pays, ville, institution) pour obtenir malgré
     * tout une image animée du bon endroit, plutôt qu'aucune. */
    const ancre = ancrageGeographique(query);
    if (ancre && ancre !== query.trim().toLowerCase()) {
      /* On ajoute un mot de DÉCOR au repli : « Nigeria » seul ramène des
       * visioconférences Wikipédia, « Nigeria city street » ramène de vraies
       * scènes de rue exploitables en B-roll. */
      for (const decor of ['city street', 'aerial view']) {
        addBankJob('wikimediaVideo', async (_unused, args) =>
          (await searchWikimediaVideo(`${ancre} ${decor}`, args)).map(x => ({ ...x, _repli: true })),
          { perPage: 5, format }, 'video-repli');
      }
    }
  }
  const results = (await _executerBanquesBornes(jobs)).flat();
  const seen = new Set();
  const uniq = [];
  for (const r of results) {
    if (!r || !r.url) continue;
    const k = sha1(r.url);
    if (seen.has(k)) continue;
    seen.add(k);
    uniq.push(r);
  }
  const opt = { format, wantVideo, query, contexte: ctx };
  for (const r of uniq) r._score = scoreAsset(r, opt);
  uniq.sort((a, b) => {
    const score = b._score - a._score;
    if (Math.abs(score) > 0.03) return score;
    // À pertinence comparable, les banques réactives passent d'abord.
    const latA = Number.isFinite(a._providerLatencyMs) ? a._providerLatencyMs : Infinity;
    const latB = Number.isFinite(b._providerLatencyMs) ? b._providerLatencyMs : Infinity;
    return latA - latB;
  });
  // Si des résultats vraiment pertinents existent, on jette le hors-sujet.
  const good = uniq.filter(r => (r._rel || 0) >= 0.5);
  const list = good.length >= 3 ? good : uniq.filter(r => (r._rel || 0) >= 0.3);
  const retained = (list.length ? list : uniq).slice(0, limit);
  if (typeof opts.onAudit === 'function') {
    try { opts.onAudit({ query, candidates: uniq.length, retained: retained.length,
      rejectedByRelevance: Math.max(0, uniq.length - retained.length), providers: bankOutcomes }); }
    catch (e) { /* telemetry must never break sourcing */ }
  }
  if (Number.isInteger(opts.planIndex)) {
    const counts = bankOutcomes.map(x => `${x.provider}:${x.candidates}@${x.latencyMs || 0}ms`
      + `${x.rejected ? `(${x.rejected})` : ''}`).join(', ');
    log.info(`plan ${opts.planIndex + 1} candidates « ${String(query).slice(0, 50)} » → ${uniq.length} / ${retained.length} retenu(s) [${counts}]`);
  }
  return retained;
}

/* ── M23 · familles de sourcing, dans un ordre fixe ─────────────────── */
const FAMILLES = Object.freeze({
  presse: Object.freeze(['gdelt']),
  archive: Object.freeze(['archive', 'wikimedia', 'wikimediaVideo', 'nasa']),
  web: Object.freeze(['bing', 'duckduckgo']),
  stock: Object.freeze(['pexels', 'pixabay', 'unsplash', 'shutterstock']),
});
function ordreFamilles(shot = {}, index = 0, count = 1, previous = null) {
  const text = [shot.narration, shot.text, shot.visual, shot.query, shot.queryPlan,
    shot.visualSearchScene, ...(shot.queries || [])].filter(Boolean).join(' ');
  let role = '';
  let data = false;
  try {
    const monteur = require('./agentMonteur');
    role = typeof monteur.roleForShot === 'function'
      ? monteur.roleForShot(shot, index, count, previous) : '';
    data = typeof monteur.isDataShot === 'function' && monteur.isDataShot(shot);
  } catch (error) { /* helper non obligatoire pour le classement pur */ }
  const transition = shot.kind === 'transition' || shot.transition === true
    || shot.visualRole === 'transition' || role === 'transition';
  const abstract = shot.kind === 'abstract' || shot.abstract === true
    || /\b(?:abstrait|abstraite|conceptuel|conceptuelle|transition|fond neutre)\b/i.test(text);
  // Un pays détecté après normalisation géographique reste prioritaire, même
  // si la direction visuelle du plan est abstraite.
  let hasCountry = false;
  try { hasCountry = identiteGeo.detecterPays(text).length > 0; } catch (error) {}
  if (hasCountry) return ['presse', 'archive', 'web', 'stock'];
  if (transition && !data) return ['stock', 'web'];
  if (abstract && !data) return ['stock', 'web'];
  return ['presse', 'archive', 'web', 'stock'];
}
function _raisonFamilles(shot = {}) {
  const text = [shot.narration, shot.text, shot.visual, shot.query, shot.queryPlan,
    ...(shot.queries || [])].filter(Boolean).join(' ');
  let data = false, role = '';
  try {
    const a = require('./agentMonteur');
    data = a.isDataShot(shot);
    role = a.roleForShot(shot, Number(shot.index) || 0, 1, null);
  } catch (error) {}
  let hasCountry = false;
  try { hasCountry = identiteGeo.detecterPays(text).length > 0; } catch (error) {}
  if (hasCountry) return 'pays nommé après identité géographique — priorité presse';
  if (shot.kind === 'transition' || shot.transition === true || role === 'transition') return 'transition — stock/web en priorité';
  if (shot.kind === 'abstract' || shot.abstract === true || /\b(?:abstrait|conceptuel|fond neutre)\b/i.test(text)) return 'plan abstrait — stock/web';
  const ent = entites.extraire(text);
  if (ent.pays || ent.personnes.length || ent.lieux.length
      || data || /\b(?:\d{1,4}(?:[.,]\d+)?\s*(?:%|pour cent|milliards?|millions?|dollars?|euros?|ans?|habitants?)|(?:18|19|20)\d{2})\b/i.test(text)) {
    return 'entité/chiffre/fait daté — priorité éditoriale';
  }
  return 'fait de narration — priorité éditoriale';
}
function _paliersCourts(query, shot, opts) {
  const subject = String(opts.qualitySubject || shot.visual || query);
  const geoTopic = String(opts.qualityGeoTopic || opts.topic || subject);
  const all = masterConformity.geoQueryPaliers({ subject, geoTopic,
    contexte: opts.contexte || null, queries: [query] });
  const local = all.find(p => p.nom === 'local') || { nom: 'local', queries: [query] };
  const anchor = all.find(p => p.nom === 'ancre');
  const paliers = [{ ...local, queries: [query] }];
  if (anchor && anchor.queries && anchor.queries.length) {
    const fallback = anchor.queries.find(q => String(q).trim().toLowerCase() !== query.trim().toLowerCase());
    if (fallback) paliers.push({ nom: 'ancre', queries: [fallback] });
  }
  return paliers;
}
async function _chercherDansFamille(family, query, shot, opts) {
  if (family === 'presse' && opts.pressePhotos !== false) {
    try {
      const pressePhotos = require('./pressePhotos');
      const pays = (() => {
        try { const p = identiteGeo.detecterPays([shot.narration, shot.visual, shot.query].filter(Boolean).join(' ')); return p[0] && p[0].cle || ''; }
        catch (error) { return ''; }
      })();
      const ent = entites.extraire([shot.narration, shot.visual, shot.query].filter(Boolean).join(' '));
      const assets = await withSourceBudget('presse', () => pressePhotos.chercher(query, {
        max: 4, pays, entites: ent, onLog: (message, level) => {
          if (opts.onLog) opts.onLog(message, level || 'info');
        },
      }));
      for (const asset of assets || []) {
        if (!asset || !asset.file || !fs.existsSync(asset.file)) continue;
        if (opts.exclude instanceof Set && (opts.exclude.has(asset.file) || opts.exclude.has(asset.url))) continue;
        const verdict = masterConformity.admitAsset({ ...shot,
          subject: opts.qualitySubject || shot.visual || query,
          geoTopic: opts.qualityGeoTopic || opts.topic || '' }, asset,
        opts.qualityGeoTopic || opts.topic || '');
        if (!verdict.ok) continue;
        if (opts.exclude instanceof Set) {
          if (asset.file) opts.exclude.add(asset.file);
          if (asset.url) opts.exclude.add(asset.url);
          if (asset.id) opts.exclude.add(asset.id);
        }
        return { asset, reason: 'premier candidat presse admissible' };
      }
    } catch (error) {
      if (opts.onLog) opts.onLog(`presse indisponible : ${String(error.message || error).slice(0, 90)}`, 'warn');
    }
  }
  if (family === 'presse' && opts.archivesVideo !== false) {
    try {
      const archives = require('./archivesVideo');
      const shotForArchive = { ...shot, queries: [query], query };
      const queries = archives.requetesPlan(shotForArchive);
      if (queries.length) {
        const liste = await withSourceBudget('archivesVideo', () => archives.chercherTop(queries, {
          jours: shot.currentNewsOnly ? (Number(shot.currentNewsWindowDays) || 90)
            : shot.historicalArchiveRequired ? 36500 : 30,
          strictFreshness: !!shot.currentNewsOnly,
          topic: [shot.narration, shot.visual, shot.sectionHeading].filter(Boolean).join(' ')
            || opts.topic || query,
          onLog: (message, level) => { if (opts.onLog) opts.onLog(message, level || 'info'); },
        }));
        if (liste && liste.length) {
          const got = await withSourceBudget('archivesVideo', () => archives.telechargerMeilleur(liste, {
            essaisMax: 2, onLog: (message, level) => { if (opts.onLog) opts.onLog(message, level || 'info'); },
          }));
          if (got && got.file) {
            const cand = got.candidat || liste[0];
            const asset = { ...got, file: got.file, info: got.info || null,
              provider: `Presse — ${cand.chaine || cand.plateform || 'archive vidéo'}`,
              author: cand.chaine || '', pageUrl: cand.url || '', url: cand.url || '',
              title: cand.titre || query, citation: got.citation || null,
              archive: true, news: true, press: true, _sourceFamily: 'presse',
              kind: 'video', isVideo: true, genereParIA: false };
            const verdict = masterConformity.admitAsset({ ...shot,
              subject: opts.qualitySubject || shot.visual || query,
              geoTopic: opts.qualityGeoTopic || opts.topic || '' }, asset,
            opts.qualityGeoTopic || opts.topic || '');
            if (verdict.ok) {
              if (opts.exclude instanceof Set) {
                if (asset.file) opts.exclude.add(asset.file);
                if (asset.url) opts.exclude.add(asset.url);
                if (asset.id) opts.exclude.add(asset.id);
              }
              return { asset, reason: 'extrait de reportage admissible' };
            }
          }
        }
      }
    } catch (error) {
      if (opts.onLog) opts.onLog(`archives vidéo presse indisponibles : ${String(error.message || error).slice(0, 90)}`, 'warn');
    }
  }
  const providers = FAMILLES[family] || [];
  if (!providers.length) return { asset: null, reason: 'aucune source définie dans la famille' };
  try {
    const asset = await acquire([query], { ...opts, providers,
      geoPaliers: _paliersCourts(query, shot, opts), tries: 1,
      searchFamily: undefined, requireQcAdmission: true, qualitySubject: opts.qualitySubject || shot.visual || query,
    });
    return asset ? { asset, reason: 'premier candidat admissible de la famille' }
      : { asset: null, reason: 'aucun candidat admissible' };
  } catch (error) {
    return { asset: null, reason: `échec isolé : ${String(error.message || error).slice(0, 90)}` };
  }
}
async function acquireLadder(shot = {}, opts = {}) {
  const fetcher = require('./mediaFetcher');
  const query = String(opts.queryOverride || fetcher.requeteCourte(shot) || '').trim();
  if (!query) return null;
  const computedOrder = ordreFamilles(shot, Number(shot.index) || 0,
    Number(opts.shotCount) || 1, opts.previous || null);
  const order = Array.isArray(opts.families) ? opts.families.filter(f => FAMILLES[f]) : computedOrder;
  const tried = [];
  const targeted = order[0] || '';
  const announce = message => {
    try { if (typeof opts.onLadderLog === 'function') opts.onLadderLog(message); else log.info(message); } catch (error) {}
  };
  announce(`[LADDER] plan ${(Number(shot.index) || 0) + 1} cible=${targeted}; requête="${query}"; raison=${_raisonFamilles(shot)}`);
  for (const family of order) {
    if (opts.deadlineAt != null && Number.isFinite(Number(opts.deadlineAt))
        && Date.now() >= Number(opts.deadlineAt)) {
      announce(`[LADDER] budget expiré avant ${family}; recherches restantes ignorées`);
      break;
    }
    let result;
    if (typeof opts.familyRunner === 'function') {
      try { result = await opts.familyRunner(family, query, shot, opts); }
      catch (error) { result = { asset: null, reason: `échec isolé : ${String(error.message || error)}` }; }
    } else result = await _chercherDansFamille(family, query, shot, opts);
    const asset = result && Object.prototype.hasOwnProperty.call(result, 'asset') ? result.asset : result;
    const reason = result && result.reason || (asset ? 'candidat admissible' : 'aucun candidat admissible');
    tried.push({ family, reason });
    if (asset) {
      const trace = { cible: targeted, essayees: tried.map(x => x.family), gagnante: family, raison: reason, query };
      asset.ladder = trace;
      asset._sourceFamily = family;
      announce(`[LADDER] plan ${(Number(shot.index) || 0) + 1} essayées=${trace.essayees.join(' → ')}; gagnante=${family}; raison=${reason}`);
      return asset;
    }
  }
  announce(`[LADDER] plan ${(Number(shot.index) || 0) + 1} essayées=${tried.map(x => x.family).join(' → ') || 'aucune'}; gagnante=aucune; raison=${tried.map(x => `${x.family}:${x.reason}`).join(' | ') || 'aucun candidat'}`);
  return null;
}

/** Métadonnées d'attribution normalisées + ligne de crédit affichable. */
function creditLine(asset, mode = 'short') {
  const src = asset.provider || asset.site || 'source';
  const author = asset.author ? String(asset.author).replace(/\s+/g, ' ').trim() : '';
  const lic = asset.license || '';

  /* Presse et web : le crédit doit nommer le MÉDIA, pas le moteur qui a
   * servi d'intermédiaire. « Source : reuters.com » est exact et lisible ;
   * « Bing / Web · reuters.com » ne l'était pas. */
  if (asset.web || asset.news) {
    const site = String(src).replace(/^www\./, '');
    return mode === 'full' ? `Source : ${site}` : site.slice(0, 58);
  }

  if (mode === 'full') {
    return [author ? `© ${author}` : null, src, lic].filter(Boolean).join(' · ');
  }
  if (author && author.toLowerCase() !== src.toLowerCase()) {
    return `${author} / ${src}`.slice(0, 58);
  }
  return String(src).slice(0, 58);
}

/* --------------------------- Téléchargement --------------------------- */

async function download(asset, opts = {}) {
  if (dlIsDisabled(asset.provider)) throw new Error(`provider ${asset.provider} désactivé (circuit breaker)`);
  const { dir = DIRS.media } = opts;
  fs.mkdirSync(dir, { recursive: true });
  const key = sha1(asset.url);
  const existing = fs.readdirSync(dir).find(f => f.startsWith(key + '.'));
  if (existing) {
    const p = path.join(dir, existing);
    try {
      const info = await mediaInfo(p);
      return { ...asset, file: p, info };
    } catch (e) { try { fs.unlinkSync(p); } catch (e2) {} }
  }
  /* Les CDN de presse refusent souvent une requête sans navigateur ni
   * référent (protection anti-hotlink → 403). On se présente comme un
   * navigateur venant de la page de l'article. */
  const enTetes = asset.web
    ? {
      'user-agent': UA_NAV,
      accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      referer: asset.pageUrl || asset.url,
    }
    : {};
  /* Les vidéos de Commons durent souvent plusieurs minutes pour des centaines
   * de Mo, alors qu'on n'en utilisera que 3 à 6 secondes. On ne télécharge
   * donc que le début du fichier (requête HTTP Range) : le conteneur WebM
   * place ses en-têtes en tête, ce qui suffit à décoder les premières
   * secondes. Mesuré : 6 Mo suffisent pour extraire un clip exploitable. */
  if (asset.partiel) {
    enTetes.range = 'bytes=0-' + (Number(process.env.VIDEO_PART_BYTES) || 12 * 1024 * 1024);
  }
  /* ── TIMEOUT ADAPTATIF PAR TYPE DE MÉDIA ──
   * Avant : 8 s fixes pour TOUT (image 200 Ko comme vidéo 40 Mo).
   * Les vidéos Pexels faisaient timeout systématiquement → dizaines de
   * 'operation aborted' en boucle, budget média dépassé, visuels réemployés.
   * Maintenant : image = 12 s, vidéo = 35 s, avec 1 retry sur timeout.
   * Le range request (partiel) limite déjà les gros fichiers à ~12 Mo. */
  const isVideo = asset.kind === 'video' || asset.partiel;
  const dlTimeout = isVideo
    ? Number(process.env.DOWNLOAD_VIDEO_TIMEOUT) || 35000
    : Number(process.env.DOWNLOAD_IMAGE_TIMEOUT) || 8000;
  /* ── UN SITE LENT NE MÉRITE PAS DEUX CHANCES ──────────────────────
   * `retries: 1` DOUBLAIT chaque attente : un site injoignable coûtait
   * 24 s au lieu de 12. Mesuré sur le run « cacao » : une trentaine de
   * « This operation was aborted », soit ~15 minutes de pure attente,
   * sur une phase visuelle de 42 minutes qui a fini court-circuitée.
   * Ces sites sont des résultats de recherche opportunistes : s'ils ne
   * répondent pas du premier coup, la source suivante est toujours
   * meilleure que d'insister. On ne réessaie donc que les VIDÉOS, plus
   * rares et plus précieuses. */
  const res = await fetchBuf(asset.url, {
    timeout: dlTimeout, retries: isVideo ? 1 : 0,
    maxBytes: 120 * 1024 * 1024, headers: enTetes, safeRedirects: true,
  });
  // 206 = contenu partiel : c'est le cas normal d'un téléchargement Range
  if (!res.ok && res.status !== 206) {
    dlTrackFail(asset.provider);
    throw new Error(`download ${res.status}`);
  }
  dlTrackOk(asset.provider);
  const ext = extFromContentType(res.headers.get('content-type'), asset.url);
  if (['.svg', '.bin', '.exe', '.dll', '.gz', '.zip', '.tar', '.dat'].includes(ext)) throw new Error('format non supporté: ' + ext);
  const file = path.join(dir, key + ext);
  fs.writeFileSync(file, res.buffer);
  let info;
  try { info = await mediaInfo(file); }
  catch (e) { fs.unlinkSync(file); throw new Error('média illisible'); }
  if (!info.hasVideo) { fs.unlinkSync(file); throw new Error('pas de flux visuel'); }

  /* Contrôle de définition RÉELLE : le web renvoie beaucoup de vignettes
   * (300×200) qui, agrandies en 1080×1920, donnent une bouillie de pixels.
   * C'est ici, et non au score, que se joue la qualité finale. */
  /* Plancher de définition. 640 px était un compromis de conteneur : une
   * image de 640 px agrandie en 1080×1920 perd forcément en netteté, même
   * avec lanczos. Sur une station de travail on peut se permettre d'être
   * exigeant et de laisser le sélecteur chercher une meilleure source.
   * On ne monte PAS jusqu'à 1080 : sur les sujets très localisés ou
   * historiques, le catalogue est étroit et un plancher trop haut
   * viderait les résultats — le fond prime sur la définition. */
  const os = require('os');
  const station = os.totalmem() / 1e9 >= 8;
  const minCote = Number(process.env.MIN_IMAGE_EDGE) || (station ? 900 : 640);
  const plusGrand = Math.max(info.width || 0, info.height || 0);
  if (info.isImage && plusGrand && plusGrand < minCote) {
    fs.unlinkSync(file);
    throw new Error(`définition insuffisante (${info.width}×${info.height})`);
  }

  /* ── VIDÉO TÉLÉCHARGÉE PARTIELLEMENT : REMESURER LA VRAIE DURÉE ──
   * Le conteneur WebM annonce dans son en-tête la durée du fichier COMPLET
   * (15,8 s) alors que la tranche récupérée n'en contient que 4,36 s de
   * frames. Le renderer, en confiance, calait un point de départ au-delà des
   * images disponibles et le plan sortait tronqué. On mesure donc ce qui est
   * réellement décodable et on corrige l'info avant de la transmettre.
   */
  if (asset.partiel && info.hasVideo && !info.isImage) {
    const reelle = await dureeDecodable(file);
    if (reelle > 0.3 && reelle < (info.duration || 0) - 0.5) {
      info.duration = reelle;
    }
    // Trop court pour un plan : inutilisable comme B-roll
    if ((info.duration || 0) < 1.2) {
      try { fs.unlinkSync(file); } catch (e) {}
      throw new Error(`séquence trop courte (${(info.duration || 0).toFixed(1)}s)`);
    }
  }

  // ★ Normalisation mémoire : voir normalize()
  const norm = await normalize(file, info, opts);

  /* ── BIBLIOTHÈQUE LOCALE : LE MÉDIA RESTE ─────────────────────────
   * Tout visuel réellement téléchargé et VALIDÉ (définition, flux
   * visuel, durée) entre dans l'index local. La recherche suivante
   * (`lib/biblio.js`, appelée par mediaFetcher avant le réseau) peut
   * alors le réutiliser sans nouvelle requête. On n'indexe pas les
   * fichiers rejetés plus haut : ils n'existent plus. */
  try { require('./biblio').enregistrer({ ...asset, file: norm.file }, { info: norm.info }); } catch (e) { /* index optionnel */ }

  return { ...asset, file: norm.file, info: norm.info };
}

/**
 * Durée réellement décodable d'un fichier, indépendamment de ce que déclare
 * son en-tête. On décode sans produire de sortie et on lit le dernier
 * horodatage atteint par FFmpeg.
 */
async function dureeDecodable(fichier) {
  try {
    const { run, FFMPEG } = require('./util');
    const r = await run(FFMPEG, ['-i', fichier, '-f', 'null', '-'], { timeout: 60000 })
      .catch(e => e);
    const txt = (r && r.stderr) || '';
    let dernier = null, m;
    const re = /time=(\d+):(\d+):([\d.]+)/g;
    while ((m = re.exec(txt)) !== null) dernier = m;
    if (!dernier) return 0;
    return (+dernier[1]) * 3600 + (+dernier[2]) * 60 + parseFloat(dernier[3]);
  } catch (e) { return 0; }
}

/**
 * NORMALISATION MÉMOIRE DES MÉDIAS
 *
 * Les banques d'images servent volontiers du 4K, voire du 6000×4000.
 * FFmpeg alloue ses tampons de filtrage en fonction de la résolution
 * d'ENTRÉE : redimensionner une image 4K coûte jusqu'à 1,3 Go, bien plus
 * que les 512 Mo d'un conteneur gratuit — d'où les plantages OOM.
 *
 * On réduit donc chaque média UNE FOIS, dans un processus isolé et court,
 * juste au-dessus de la résolution de sortie. Le rendu travaille ensuite
 * sur une source légère : mesuré à 46 Mo au lieu de 1325.
 *
 * Le fichier réduit remplace l'original en cache : le coût n'est payé
 * qu'une seule fois, même si le média sert plusieurs plans.
 */
async function normalize(file, info, { maxEdge = 0, format = 'landscape' } = {}) {
  // Marge de 25 % au-dessus de la sortie : assez pour le Ken Burns et le
  // blur pad, sans gaspiller de mémoire.
  const target = maxEdge || (format === 'vertical' ? 2400 : 1620);
  const w = info.width || 0, h = info.height || 0;
  const longest = Math.max(w, h);

  if (!longest || longest <= target * 1.05) return { file, info };

  const out = file.replace(/(\.\w+)$/, '_n$1');
  try {
    if (fs.existsSync(out)) {
      const cached = await mediaInfo(out);
      if (cached.hasVideo) return { file: out, info: cached };
    }

    const scale = w >= h
      ? `scale=${target}:-2:flags=fast_bilinear`
      : `scale=-2:${target}:flags=fast_bilinear`;

    if (info.isImage) {
      await ffmpeg(['-i', file, '-vf', scale, '-frames:v', '1', out],
        { label: 'normalisation-image', threads: 1 });
    } else {
      // Vidéo : on borne aussi le débit, un bitrate élevé gonfle les tampons
      await ffmpeg([
        '-i', file, '-vf', scale,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
        '-maxrate', '6M', '-bufsize', '3M',
        '-pix_fmt', 'yuv420p', '-an', out,
      ], { label: 'normalisation-video', threads: 1 });
    }

    const ninfo = await mediaInfo(out);
    if (!ninfo.hasVideo) throw new Error('sortie illisible');

    // L'original ne sert plus : on libère le disque du conteneur
    try { fs.unlinkSync(file); } catch (e) {}
    log.info(`normalisé ${w}×${h} → ${ninfo.width}×${ninfo.height}`);
    return { file: out, info: ninfo };
  } catch (e) {
    log.warn(`normalisation impossible (${String(e.message).slice(0, 70)}) — original conservé`);
    try { if (fs.existsSync(out)) fs.unlinkSync(out); } catch (e2) {}
    return { file, info };
  }
}

const _MIN_BUDGET_REQUETE_MS = 3000;
const _MAX_REQUETES_PAR_PLAN = 12;
const _MAX_BUDGET_PLAN_MS = 36000;
function _budgetParRequete(total, count) {
  const distinctCount = Math.max(0, Math.floor(Number(count) || 0));
  const tentees = Math.min(_MAX_REQUETES_PAR_PLAN, distinctCount);
  if (!tentees) return { perQuery: 0, tentees: 0 };
  const requested = Number(total);
  const budgetDemande = Number.isFinite(requested) && requested > 0 ? requested : 12000;
  const totalEffectif = Math.min(_MAX_BUDGET_PLAN_MS,
    Math.max(budgetDemande, _MIN_BUDGET_REQUETE_MS * tentees));
  const perQuery = Math.max(_MIN_BUDGET_REQUETE_MS, Math.floor(totalEffectif / tentees));
  return { perQuery, tentees };
}

/**
 * Récupère le meilleur média utilisable pour un plan : essaie les candidats
 * jusqu'à en télécharger un valide.
 */
async function acquire(queries, opts = {}) {
  const { tries = 6, contexte: ctx = null } = opts;
  /* ── UNE SEULE FORME POUR LA LISTE DES EXCLUSIONS ────────────────────
   * `exclude` est lu comme un Set (`exclude.has`) et MUTÉ pendant le
   * parcours des candidats. Un appelant qui passait un tableau levait
   * « exclude.has is not a function » et le remplacement du plan était
   * perdu — sans que rien ne le signale autrement qu'en log.
   * On accepte donc les deux formes, sans casser l'appelant. */
  const exclude = opts.exclude instanceof Set
    ? opts.exclude
    : new Set(Array.isArray(opts.exclude) ? opts.exclude : []);
  opts = { ...opts, exclude };
  const audit = { plan: Number.isInteger(opts.planIndex) ? opts.planIndex + 1 : null,
    queries: 0, candidates: 0, relevanceRejected: 0, duplicate: 0, circuit: 0, geo: 0,
    editorial: 0, downloadFailed: 0, accepted: null, reasons: {}, paliers: {} };
  const auditPlan = () => {
    if (typeof opts.onPlanAudit !== 'function') return;
    try { opts.onPlanAudit({ ...audit, reasons: { ...audit.reasons }, paliers: { ...audit.paliers } }); } catch (e) {}
  };
  const all = [];
  const qualityAdmission = !!(opts.requireQcAdmission || opts.qualitySubject);
  const qualityTopic = String(opts.qualityGeoTopic || opts.topic || '');
  const qualityShot = { subject: String(opts.qualitySubject || opts.topic || ''),
    visual: String(opts.qualitySubject || ''), geoTopic: qualityTopic };
  const qcVerdict = candidate => qualityAdmission
    ? masterConformity.admitAsset(qualityShot, candidate, qualityTopic)
    : { ok: true, reason: '' };
  const isQcAdmissible = candidate => !!qcVerdict(candidate).ok;
  const reportQcReject = (candidate, reason, category) => {
    if (typeof opts.onQcReject !== 'function') return;
    try { opts.onQcReject({ candidate, reason: String(reason || 'candidate refusé'), category }); } catch (e) {}
  };
  const uniqueUrls = new Set();
  const searchMedia = typeof opts.searchFn === 'function' ? opts.searchFn : search;
  const attemptedQueries = new Set();
  let activePalier = null;
  const collect = async (q, limit, budgetMs) => {
    const normalizedQuery = String(q || '').trim().replace(/\s+/g, ' ').toLowerCase();
    if (!normalizedQuery || attemptedQueries.has(normalizedQuery)) return;
    const deadlineAt = Number(opts.deadlineAt);
    if (opts.deadlineAt != null && Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) return;
    const boundedBudgetMs = opts.deadlineAt != null && Number.isFinite(deadlineAt)
      ? Math.min(Number(budgetMs) || Infinity, deadlineAt - Date.now()) : budgetMs;
    if (Number.isFinite(boundedBudgetMs) && boundedBudgetMs <= 0) return;
    attemptedQueries.add(normalizedQuery);
    if (activePalier) activePalier.queries++;
    const request = searchMedia(q, { ...opts, searchFn: undefined, limit,
      ...(Number.isFinite(boundedBudgetMs) ? { segmentBudgetMs: Math.max(1, Math.floor(boundedBudgetMs)) } : {}), onAudit: result => {
      audit.queries++;
      audit.candidates += result.candidates || 0;
      audit.relevanceRejected += result.rejectedByRelevance || 0;
      if (typeof opts.onQueryAudit === 'function') {
        try { opts.onQueryAudit(result); } catch (e) {}
      }
    } });
    let budgetTimer = null;
    let found;
    try {
      found = qualityAdmission && Number.isFinite(boundedBudgetMs)
        ? await Promise.race([request, new Promise(resolve => {
          const timeoutMs = Math.max(1, Math.floor(boundedBudgetMs));
          budgetTimer = setTimeout(() => {
            audit.reasons['budget requête coupé'] = (audit.reasons['budget requête coupé'] || 0) + 1;
            log.warn(`budget requête coupé « ${String(q).slice(0, 100)} » (${timeoutMs}ms)`);
            resolve([]);
          }, timeoutMs);
        })])
        : await request;
    } finally {
      if (budgetTimer) clearTimeout(budgetTimer);
    }
    if (activePalier) activePalier.candidates += Array.isArray(found) ? found.length : 0;
    for (const candidate of (Array.isArray(found) ? found : [])) {
      const key = String(candidate && candidate.url || '');
      if (key && !uniqueUrls.has(key)) { uniqueUrls.add(key); all.push(candidate); }
    }
  };
  const readyCount = () => qualityAdmission
    ? all.filter(candidate => isQcAdmissible(candidate)).length
    : all.filter(candidate => (candidate._rel || 0) >= 0.5).length;
  if (qualityAdmission) {
    const paliers = Array.isArray(opts.geoPaliers) ? opts.geoPaliers
      : masterConformity.geoQueryPaliers({ subject: qualityShot.subject, geoTopic: qualityTopic,
        contexte: ctx, queries: (queries || []).filter(Boolean) });
    const prioritePalier = { local: 0, ancre: 1, identitaire: 2 };
    const orderedPaliers = paliers.map((palier, index) => ({ palier, index }))
      .sort((a, b) => (prioritePalier[a.palier.nom] ?? 3) - (prioritePalier[b.palier.nom] ?? 3)
        || a.index - b.index).map(x => x.palier);
    const queryRefs = [];
    const budgetSeen = new Set();
    for (const palier of orderedPaliers) for (const q of (palier.queries || [])) {
      const key = String(q || '').trim().replace(/\s+/g, ' ').toLowerCase();
      if (!key || budgetSeen.has(key)) continue;
      budgetSeen.add(key);
      queryRefs.push({ key, q, palier: palier.nom });
    }
    const budget = _budgetParRequete(opts.segmentBudgetMs, queryRefs.length);
    const tentees = new Set(queryRefs.slice(0, budget.tentees).map(ref => ref.key));
    for (const ref of queryRefs.slice(budget.tentees)) {
      audit.reasons['budget plan: requête non tentée'] = (audit.reasons['budget plan: requête non tentée'] || 0) + 1;
      log.warn(`budget plan — requête non tentée (${ref.palier}, ${budget.tentees}/${queryRefs.length}, `
        + `${budget.perQuery * budget.tentees}ms) « ${String(ref.q).slice(0, 100)} »`);
    }
    const target = Math.min(6, Math.max(1, tries));
    for (const palier of orderedPaliers) {
      if (readyCount() >= target) break;
      const beforeReady = readyCount();
      const stats = { queries: 0, candidates: 0, admitted: 0, budgetMs: 0 };
      audit.paliers[palier.nom] = stats;
      activePalier = stats;
      for (const q of (palier.queries || [])) {
        if (readyCount() >= target) break;
        const key = String(q || '').trim().replace(/\s+/g, ' ').toLowerCase();
        if (!tentees.has(key) || attemptedQueries.has(key)) continue;
        stats.budgetMs += budget.perQuery;
        await collect(q, Math.max(24, Number(opts.limit) || 24), budget.perQuery);
      }
      stats.admitted = Math.max(0, readyCount() - beforeReady);
      activePalier = null;
    }
  } else {
    for (const q of (queries || []).filter(Boolean)) {
      await collect(q, Number(opts.limit) || 24, Number(opts.segmentBudgetMs) || undefined);
      if (readyCount() >= 6) break;
      if (all.length >= 24) break;
    }
  }
  if (qualityAdmission) {
    const admitted = [];
    for (const candidate of all) {
      const verdict = qcVerdict(candidate);
      if (verdict.ok) admitted.push(candidate);
      else {
        audit.relevanceRejected++;
        const reason = `QC: ${verdict.reason || 'preuve insuffisante'}`;
        audit.reasons[reason] = (audit.reasons[reason] || 0) + 1;
        reportQcReject(candidate, verdict.reason || 'preuve insuffisante', 'relevance');
      }
    }
    all.splice(0, all.length, ...admitted);
  }
  all.sort((a, b) => {
    const score = (b._score || 0) - (a._score || 0);
    if (Math.abs(score) > 0.03) return score;
    const latA = Number.isFinite(a._providerLatencyMs) ? a._providerLatencyMs : Infinity;
    const latB = Number.isFinite(b._providerLatencyMs) ? b._providerLatencyMs : Infinity;
    return latA - latB;
  });
  /* Les visuels jugés incohérents avec le contexte (anachronisme,
   * dépaysement) ne sont téléchargés qu'en tout dernier ressort : mieux vaut
   * un plan sans image qu'un contresens historique à l'écran. */
  const coherents = all.filter(x => !x._incoherent);
  const liste = coherents.length ? coherents : all;
  /* ── GARDE-FOU GÉOGRAPHIQUE (avant téléchargement) ──────────────────
   * Run « procès Bella Bah en Guinée » : le sujet a été illustré par un
   * magasin Vodacom à Johannesburg et un palais de justice de l'Ontario.
   * Le filtre existant portait sur les REQUÊTES ; rien ne contrôlait les
   * RÉSULTATS, or les banques répondent par similarité approximative.
   *
   * On écarte ici tout candidat dont le titre, la légende ou l'URL trahit
   * un pays autre que celui du sujet. Placé AVANT `download`, le contrôle
   * évite en plus de télécharger un fichier qui sera jeté.
   * Ne s'applique que si le sujet désigne un pays identifiable. */
  let _entSujet = null;
  try {
    if (opts.topic) _entSujet = entites.extraire(String(opts.topic));
  } catch (e) { _entSujet = null; }

  let attempts = 0;
  let _rejetsGeo = 0;
  for (const cand of liste) {
    if (exclude.has(cand.url) || (cand.file && exclude.has(cand.file))
      || (cand.id && exclude.has(cand.id))) {
      audit.duplicate++;
      reportQcReject(cand, 'asset déjà réservé à un autre plan', 'duplicate');
      continue;
    }
    /* ── DISJONCTEUR PAR FOURNISSEUR ──────────────────────────────────
     * Mesuré sur le run « dette africaine » : « skip Pexels fetch
     * failed » revient jusqu'à SIX fois par plan, sur presque tous les
     * plans. Avec MEDIA_TIMEOUT_MULT=3, chaque tentative pouvait coûter
     * 60 s : un seul plan brûlait donc jusqu'à 360 s, et le budget de
     * 2 100 s s'épuisait en deux plans lents.
     * Conséquence en bout de chaîne : phase visuelle court-circuitée
     * après 2 984 s, et 39 illustrations IA sur 60 plans — soit 65 % de
     * visuels inventés, exactement ce qui est reproché.
     * Un fournisseur qui vient d'échouer trois fois d'affilée est en
     * panne ou inatteignable : insister ne le réparera pas. On l'écarte
     * pour le reste de la production, et on laisse la place aux sources
     * qui répondent. */
    if (_fournisseurMort(cand.provider) || _scrapingEpuise(cand.provider)) {
      audit.circuit++;
      audit.reasons['circuit ouvert'] = (audit.reasons['circuit ouvert'] || 0) + 1;
      exclude.add(cand.url); continue;
    }
    /* Mission 6 (CEO) : filtre géo STRICT sur TOUTES les sources — pays
     * ET continent, contenu du candidat (pays nommé ou lieu emblématique
     * : Parthénon, Taj Mahal, podium UE…), pas seulement la requête. */
    {
      const txt = [cand.title, cand.description, cand.alt, cand.pageUrl, cand.url]
        .filter(Boolean).join(' ');
      const geoSujet = identiteGeo.filtrerGeoCandidat(txt, String(opts.topic || ''));
      if (!geoSujet.ok) {
        if (_rejetsGeo++ < 3) log.warn(`ecarte (GEO_MISMATCH) — ${geoSujet.raison}`);
        audit.geo++;
        audit.reasons.GEO_MISMATCH = (audit.reasons.GEO_MISMATCH || 0) + 1;
        reportQcReject(cand, geoSujet.raison || 'GEO_MISMATCH', 'geo');
        exclude.add(cand.url);
        continue;
      }
      /* Mission 6 : cartes-articles = presse crédible d'abord ; sources
       * douteuses ou hors sujet géographique jamais. */
      if (cand.web) {
        const presse = require('./pressePhotos').sourceAcceptable(
          cand.pageUrl || cand.url, cand.title, String(opts.topic || ''));
        if (!presse.ok) {
          if (_rejetsGeo++ < 3) log.warn(`ecarte (presse) — ${presse.raison}`);
          audit.editorial++;
          audit.reasons.presse = (audit.reasons.presse || 0) + 1;
          exclude.add(cand.url);
          continue;
        }
      }
      if (_entSujet && _entSujet.pays) {
        const geo = entites.lieuCompatible(txt, _entSujet);
        if (!geo.ok) {
          if (_rejetsGeo++ < 3) log.warn(`ecarte — ${geo.raison}`);
          audit.geo++;
          audit.reasons.GEO_MISMATCH = (audit.reasons.GEO_MISMATCH || 0) + 1;
          reportQcReject(cand, geo.raison || 'GEO_MISMATCH', 'geo');
          exclude.add(cand.url);
          continue;
        }
      }
    }
    if (attempts++ >= tries) break;
    const _t0 = Date.now();
    try {
      const got = await download(cand, opts);   // transmet format -> normalisation
      /* Deux URLs (ou un cache de conversion) peuvent livrer le même fichier
       * local. Le Set d'exclusion est partagé entre les plans : on vérifie et
       * réserve aussi le chemin normalisé, pas seulement l'URL distante. */
      if (got && got.file && exclude.has(got.file)) {
        reportQcReject(cand, 'chemin normalisé déjà réservé à un autre plan', 'duplicate');
        exclude.add(cand.url);
        log.warn(`média déjà affecté à un autre plan, candidat ignoré : ${String(cand.title || cand.url).slice(0, 70)}`);
        continue;
      }
      if (!got || !got.file || !fs.existsSync(got.file)) {
        const noFile = 'DL: fichier média absent après téléchargement';
        reportQcReject(cand, noFile, 'file absent');
        audit.downloadFailed++;
        audit.reasons[noFile] = (audit.reasons[noFile] || 0) + 1;
        exclude.add(cand.url);
        continue;
      }
      const finalCandidate = {
        ...cand, ...got,
        title: got.title || cand.title || '',
        description: got.description || cand.description || '',
        alt: got.alt || cand.alt || '',
        pageUrl: got.pageUrl || cand.pageUrl || '',
      };
      if (qualityAdmission && finalCandidate) {
        const qcFinal = masterConformity.admitAsset(qualityShot, finalCandidate, qualityTopic);
        if (!qcFinal.ok) {
          audit.relevanceRejected++;
          const reason = `QC téléchargement: ${qcFinal.reason || 'preuve insuffisante'}`;
          audit.reasons[reason] = (audit.reasons[reason] || 0) + 1;
          if (typeof opts.onQcReject === 'function') {
            try { opts.onQcReject({ candidate: finalCandidate, reason: qcFinal.reason || 'preuve insuffisante', category: 'download' }); } catch (e) {}
          }
          exclude.add(cand.url);
          continue;
        }
      }
      exclude.add(cand.url);
      if (got && got.file) exclude.add(got.file);
      if (got && got.id) exclude.add(got.id);
      _noterSucces(cand.provider);
      audit.accepted = { provider: got.provider || cand.provider,
        title: String(cand.title || '').slice(0, 80), file: got.file || null };
      auditPlan();
      // On propage la note de pertinence : le pipeline s'en sert pour
      // décider si le visuel est assez proche du sujet, ou s'il vaut mieux
      // une illustration générée et signalée.
      return { ...(finalCandidate || { ...cand, ...got }), _rel: cand._rel, _score: cand._score };
    } catch (e) {
      /* ── UN CANDIDAT QUI ÉCHOUE NE DOIT PLUS ÊTRE REPROPOSÉ ──────────
       * `exclude` n'était alimenté qu'en cas de SUCCÈS (ou de rejet
       * géographique). Une URL qui échoue au téléchargement restait donc
       * éligible pour tous les plans suivants, et le pipeline la
       * retentait indéfiniment.
       * Mesuré en production (run « 28 février ») : les quatre mêmes URL
       * — jesuisfrancais.blog, mon-diplome.fr, albin-michel-imaginaire.fr,
       * fr.linkedin.com — ont été réessayées SEIZE fois chacune, soit une
       * soixantaine de téléchargements perdus. Pendant ce temps le budget
       * média s'épuisait, et huit plans ont fini en illustration IA faute
       * d'avoir eu le temps de chercher ailleurs.
       * Une définition insuffisante ou un 403 ne se répare pas en
       * réessayant : on écarte définitivement pour cette production. */
      exclude.add(cand.url);
      _msGaspilles += (Date.now() - _t0);
      _noterEchec(cand.provider, e.message);
      audit.downloadFailed++;
      const reason = `DL: ${String(e.message || 'échec download').slice(0, 60)}`;
      audit.reasons[reason] = (audit.reasons[reason] || 0) + 1;
      reportQcReject(cand, `fichier absent/non téléchargé: ${reason}`, 'file absent');
      log.warn('skip', cand.provider, e.message);
    }
  }
  auditPlan();
  return null;
}

/** Import direct d'une URL fournie par l'utilisateur (article, post, image). */
async function importUrl(url, meta = {}) {
  const { validatePublicHttpUrl } = require('./urlSecurity');
  const safeUrl = await validatePublicHttpUrl(url);
  url = safeUrl.toString();
  const host = safeUrl.hostname.replace(/^www\./, '');
  const asset = {
    kind: 'image', provider: meta.provider || host, url,
    author: meta.author || '', authorUrl: meta.authorUrl || '',
    pageUrl: meta.pageUrl || url,
    license: meta.license || 'Usage éditorial — crédit affiché',
    licenseUrl: meta.licenseUrl || '', requiresAttribution: true,
    title: meta.title || host, id: 'url_' + sha1(url).slice(0, 10),
  };
  return download(asset);
}

/* ══════════════════════════════════════════════════════════════════════
 * CONTRÔLES DE CONTENU VISUEL
 *
 * Ces cinq fonctions étaient APPELÉES par `mediaFetcher.js` et
 * `pipeline.js` sans avoir jamais été livrées ici — même famille de bug que
 * les modules fantômes du 24/10. Deux étaient rattrapées par un `catch`
 * (simples avertissements : « Segmentation sémantique indisponible »,
 * « Contexte complet indisponible ») ; la troisième, elle, n'était pas
 * protégée et tuait la production à la 13ᵉ minute :
 *
 *   TypeError: mediaLib.estCulinaire is not a function   (pipeline.js:2038)
 *
 * Elles répondent à un vrai besoin éditorial : un sujet pétrolier illustré
 * par un gâteau, une licence minière illustrée par une liasse de PDF
 * scannés, une conférence de presse illustrée par une capture de code.
 * ══════════════════════════════════════════════════════════════════════ */

/** Minuscules sans accents, ponctuation ramenée à des espaces. */
function _texteNu(t) {
  return String(t == null ? '' : t)
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[’']/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/* ── 1. REQUÊTE « PAPIER » → REQUÊTE DE SCÈNE ─────────────────────────
 * « Burkina Faso mining license document » faisait répondre Bing par des
 * diapositives scannées : le mot « document » décrit un OBJET DE PAPIER,
 * pas une scène filmable. On le retire, et on garde le reste tel quel —
 * jamais de requête vide (une requête vide ramènerait n'importe quoi). */
const MOTS_PAPIER = /\b(documents?|pdfs?|scans?|scannes?|scanned|slides?|diapos?(itives?)?|presentations?|powerpoint|paperwork|formulaires?|depliants?|brochures?)\b/gi;

function epureRequete(q) {
  const original = String(q == null ? '' : q).trim();
  if (!original) return original;
  const epure = original
    .replace(MOTS_PAPIER, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,;:])/g, '$1')
    .trim();
  return epure || original;
}

/* ── 2. UNIVERS CULINAIRE ──────────────────────────────────────────────
 * Utilisé pour rejeter un b-roll de gâteau sur un sujet pétrolier, SAUF si
 * la requête ou le sujet parlent eux-mêmes de cuisine. On ne met donc que
 * des mots sans ambiguïté : ni « cacao », ni « café », ni « poisson », qui
 * sont d'abord des filières économiques dans ce studio. */
const MOTS_CULINAIRES = [
  'cake', 'cakes', 'cupcake', 'dessert', 'desserts', 'gateau', 'gateaux',
  'patisserie', 'patisseries', 'pastry', 'recipe', 'recipes', 'recette', 'recettes',
  'cuisine', 'cuisiner', 'cuisinier', 'cuisiniere', 'culinary', 'culinaire',
  'food', 'foodie', 'foodporn', 'meal', 'meals', 'repas', 'plat', 'plats',
  'restaurant', 'restaurants', 'chef', 'chefs', 'gastronomie', 'gourmet',
  'burger', 'burgers', 'pizza', 'pizzas', 'sushi', 'sandwich', 'sandwiches',
  'boulangerie', 'bakery', 'bread', 'pain', 'viennoiserie', 'croissant',
  'barbecue', 'grillades', 'brochette', 'brochettes', 'sauce', 'epices', 'epice',
  'biere', 'bieres', 'beer', 'cocktail', 'cocktails', 'soda', 'jus de fruits',
  'manger', 'mange', 'degustation', 'deguster', 'appetit', 'bonbon', 'bonbons',
  'chocolat', 'chocolate', 'glace', 'glaces', 'desserts', 'sucrerie', 'sucreries',
  'yummy', 'tasty', 'delicious', 'cooking', 'baking', 'kitchen', 'kitchenware',
];
const _RE_CULINAIRE = new RegExp(
  '(^|\\s)(' + MOTS_CULINAIRES.map(m => m.replace(/ /g, '\\s')).join('|') + ')(\\s|$)', 'i');

function estCulinaire(texte) {
  return _RE_CULINAIRE.test(' ' + _texteNu(texte) + ' ');
}

/* ── 3. SUJETS MINIERS / FINANCIERS ────────────────────────────────────
 * Sur ces sujets, les moteurs d'images proposent volontiers des gâteaux
 * (« mine d'or » → pépites en chocolat), des tenues de mode et des liasses
 * de PDF. On borne la REQUÊTE (mots interdits), pas le résultat.
 * Attention : « or » est aussi une conjonction française — on n'accepte
 * que les formes qui désignent le métal. */
const MOTS_MINIER_FINANCIER = [
  'mine', 'mines', 'minier', 'miniers', 'miniere', 'minieres', 'mining',
  'diamant', 'diamants', 'diamond', 'diamonds', 'cobalt', 'lithium', 'bauxite',
  'manganese', 'uranium', 'cuivre', 'copper', 'fer', 'phosphate', 'potasse',
  'petrole', 'petrolier', 'petroliere', 'petrolieres', 'oil', 'gaz', 'gas',
  'raffinage', 'raffinerie', 'raffineries', 'refinery', 'baril', 'barils',
  'barrel', 'barrels', 'bourse', 'boursier', 'actionnaire', 'actionnaires',
  'cotation', 'finance', 'financier', 'financiere', 'financieres', 'banque',
  'banques', 'banquier', 'dette', 'obligation', 'obligations', 'budget',
  'budgetaire', 'fiscal', 'fiscale', 'fmi', 'inflation', 'pib', 'croissance',
  'investissement', 'investissements', 'investisseur', 'investisseurs',
  'cfa', 'devise', 'devises', 'change', 'exportation', 'exportations',
  'importation', 'importations', 'carburant', 'carburants', 'essence', 'gasoil',
  'energie', 'energetique', 'electricite',
];
const _RE_MINIER = new RegExp(
  '(^|\\s)(' + MOTS_MINIER_FINANCIER.join('|') + ')(\\s|$)', 'i');
const _RE_OR_METAL = /(^|\s)(l or|d or|or noir|or brut|mine d or|mines d or|gold)(\s|$)/i;

function estSujetMinierFinancier(texte) {
  const t = ' ' + _texteNu(texte) + ' ';
  return _RE_MINIER.test(t) || _RE_OR_METAL.test(t);
}

/* ── 4. DÉTECTION DE DOCUMENT SCANNÉ ───────────────────────────────────
 * Audit CEO : des diapositives de formation et des pages de PDF se
 * retrouvaient en b-roll. Une page numérisée a une signature visuelle
 * stable et mesurable : fond très clair, faible chroma, forte proportion
 * de pixels extrêmes (encre noire sur papier blanc). On mesure au lieu de
 * deviner, sur une vignette 48×48 (aucun coût perceptible), et on retient
 * les images ET les vidéos (une capture d'écran filmée reste un document).
 *
 * Un `catch` renvoie `false` : dans le doute, on garde le média. Ce filtre
 * ne doit jamais priver une vidéo de ses visuels.
 */
const _scanMemoire = new Map();     // fichier -> { cle, verdict }
const SCAN_TAILLE = 64;             // 64×64 = 4096 pixels : marge suffisante

async function _statsVignette(fichier) {
  const st = fs.statSync(fichier);
  const cle = `${st.mtimeMs}|${st.size}`;
  const memo = _scanMemoire.get(fichier);
  if (memo && memo.cle === cle) return memo.stats;

  fs.mkdirSync(DIRS.cache, { recursive: true });
  const tmp = path.join(DIRS.cache, 'scan_' + sha1(fichier + cle).slice(0, 12) + '.rgb');
  try {
    await ffmpeg([
      '-i', fichier,
      '-vf', `scale=${SCAN_TAILLE}:${SCAN_TAILLE}`,
      '-frames:v', '1',
      '-f', 'rawvideo', '-pix_fmt', 'rgb24',
      tmp,
    ], { label: 'scan-document' });
    const buf = fs.readFileSync(tmp);
    const n = Math.floor(buf.length / 3);
    if (!n) return null;
    let sommeL = 0, sommeSat = 0, blancs = 0, noirs = 0;
    const lums = [];
    for (let i = 0; i < n; i++) {
      const r = buf[i * 3], g = buf[i * 3 + 1], b = buf[i * 3 + 2];
      const L = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      sommeL += L; sommeSat += sat; lums.push(L);
      if (L >= 225 && sat <= 40) blancs++;
      if (L <= 45) noirs++;
    }
    const moyL = sommeL / n;
    const ecart = Math.sqrt(lums.reduce((a, L) => a + (L - moyL) ** 2, 0) / n);
    const stats = {
      partBlanc: blancs / n,
      partNoir: noirs / n,
      satMoy: sommeSat / n,
      moyL,
      ecartL: ecart,
    };
    _scanMemoire.set(fichier, { cle, stats });
    return stats;
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) { /* déjà absent */ }
  }
}

async function ressembleDocumentScan(fichier) {
  try {
    if (!fichier || !fs.existsSync(fichier)) return false;
    const info = await mediaInfo(fichier).catch(() => null);
    if (info && info.hasVideo && !info.isImage) {
      /* Une vidéo peut être une capture d'écran, mais l'échantillonner
       * coûte un décodage : on ne le fait que si elle est muette et
       * très courte (< 12 s), le profil d'une capture de diapositives. */
      if (info.hasAudio || (info.duration || 0) > 12) return false;
    }
    const s = await _statsVignette(fichier);
    if (!s) return false;

    /* Page de texte : fond blanc dominant, encre noire, presque pas de
     * couleur, et un écart-type élevé (le texte crée du contraste). */
    if (s.partBlanc >= 0.55 && s.satMoy <= 30 && s.partNoir >= 0.015 && s.ecartL >= 25) return true;
    /* Diapositive : fond clair + aplats de couleur, beaucoup de texte. */
    if (s.partBlanc >= 0.32 && (s.partBlanc + s.partNoir) >= 0.55
        && s.satMoy <= 60 && s.ecartL >= 45) return true;
    /* Capture d'écran sombre (éditeur de code, terminal). */
    if (s.partNoir >= 0.70 && s.satMoy <= 26 && s.ecartL >= 40) return true;
    return false;
  } catch (e) {
    return false;   // jamais de rejet sur un doute technique
  }
}

module.exports = {
  search, download, acquire, reinitialiserEchecs, importUrl, creditLine, scoreAsset, relevance, normalize,
  /* Contrôles de contenu (appelés par mediaFetcher / pipeline) */
  epureRequete, estCulinaire, estSujetMinierFinancier, ressembleDocumentScan,
  /* `mediaFetcher` lit les dimensions d'un fichier via `mediaLib.mediaInfo` */
  mediaInfo,
  searchPexels, searchPixabay, searchUnsplash, searchShutterstock, searchOpenverse, searchWikimedia, searchNasa,
  searchDuckDuckGo, searchBing, searchGdelt, searchWikimediaVideo, searchArchive,
  defaultProviders, PROVIDERS, _budgetParRequete, DEFAULT_SOURCE_BUDGETS, sourceBudgetMs,
  withSourceBudget, budgetJournal, _rt, ordreFamilles, acquireLadder, FAMILLES, _paliersCourts,
};
