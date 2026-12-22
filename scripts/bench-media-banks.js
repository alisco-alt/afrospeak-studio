'use strict';

/* Banc individuel des banques média déjà présentes dans AfroSpeak Studio.
 * Aucun appel réseau sans --live. Un seul fournisseur est interrogé à la fois.
 * La pertinence sémantique et les droits sont laissés en revue humaine. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BANKS = [
  'pressPhotos', 'pexels', 'pixabay', 'unsplash', 'openverse', 'wikimedia',
  'wikimediaVideo', 'archive', 'nasa', 'duckduckgo', 'bing', 'gdelt',
  'dailymotion', 'youtube',
];
const KEY_NAMES = { pexels: 'pexels', pixabay: 'pixabay', unsplash: 'unsplash' };

function parseArgs(argv) {
  const out = { live: false, download: 0, format: 'both', query: '', banks: [], out: '' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--live') out.live = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--query') out.query = argv[++i] || '';
    else if (arg === '--bank') out.banks.push(argv[++i] || '');
    else if (arg === '--format') out.format = argv[++i] || '';
    else if (arg === '--download') out.download = Math.max(0, Math.min(3, Number(argv[++i]) || 0));
    else if (arg === '--out') out.out = argv[++i] || '';
    else throw new Error(`Option inconnue : ${arg}`);
  }
  if (!['image', 'video', 'both'].includes(out.format)) throw new Error('--format doit être image, video ou both');
  if (out.banks.some(bank => !BANKS.includes(bank))) throw new Error(`Banque inconnue. Valeurs : ${BANKS.join(', ')}`);
  if (!out.banks.length) out.banks = [...BANKS];
  return out;
}

function redactUrl(value) {
  try {
    const u = new URL(String(value));
    u.username = ''; u.password = '';
    for (const key of [...u.searchParams.keys()]) {
      if (/key|token|auth|signature|sig|secret|credential|jwt|cookie/i.test(key)) u.searchParams.set(key, '[REDACTED]');
    }
    return u.toString();
  } catch (_) { return String(value || '').slice(0, 500); }
}

function candidateRecord(candidate, query, bank, relevance) {
  const score = typeof relevance === 'function' ? relevance(candidate, query) : null;
  return {
    provider: String(candidate.provider || candidate.plateform || bank),
    title: String(candidate.title || candidate.titre || '').slice(0, 500),
    kind: candidate.kind || (['youtube', 'dailymotion'].includes(String(candidate.plateform || '').toLowerCase())
      ? 'archive_video' : candidate.archive ? 'archive' : 'unknown'),
    searchScore: Number.isFinite(Number(candidate._score)) ? Number(candidate._score) : null,
    lexicalRelevance: Number.isFinite(Number(score)) ? Number(score.toFixed(3)) : null,
    semanticReview: 'pending_human_review',
    editorialClassification: 'pending_human_classification',
    author: candidate.author || candidate.chaine || null,
    sourceUrl: redactUrl(candidate.pageUrl || candidate.url),
    mediaUrl: redactUrl(candidate.url),
    license: candidate.license || null,
    licenseUrl: candidate.licenseUrl ? redactUrl(candidate.licenseUrl) : null,
    rightsStatus: candidate.license && candidate.licenseUrl ? 'metadata_present_check_terms' : 'unknown_not_cleared',
    width: Number(candidate.width) || null,
    height: Number(candidate.height) || null,
    durationSeconds: Number(candidate.duration || candidate.duree) || null,
    publishedAt: candidate.publishedAt || candidate.date || null,
    download: { attempted: false, status: 'not_attempted' },
  };
}

function statusFor({ error, candidates = [], httpRequests = [], credentials = 'not_required' }) {
  if (credentials === 'missing') return 'credentials_missing';
  if (error) return 'search_error';
  if (candidates.length) return 'candidates_returned_not_yet_verified';
  const success = httpRequests.some(item => item.status >= 200 && item.status < 300);
  const failure = httpRequests.some(item => item.status != null && (item.status < 200 || item.status >= 300));
  if (success && failure) return 'mixed_http_responses_no_candidates';
  if (success) return 'http_success_no_media_candidates';
  if (failure) return 'http_error_no_candidates';
  return httpRequests.length ? 'transport_error_no_candidates' : 'no_request_or_tool_unavailable';
}

function help() {
  return `Usage : node scripts/bench-media-banks.js --live --query "requête précise" [options]\n\n`
    + `Options : --bank ${BANKS.join('|')} (répétable; défaut toutes)\n`
    + `          --format image|video|both (défaut both)\n`
    + `          --download 0..3 (défaut 0; seulement après revue humaine)\n`
    + `          --out chemin.json (défaut proofs/media-bench/<horodatage>.json)\n`
    + `Sans --live, aucune banque n'est contactée. HTTP 200 seul n'est jamais un succès média.\n`;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) { process.stdout.write(help()); return { dryRun: true, banks: BANKS }; }
  if (!args.live) {
    process.stdout.write(help());
    process.stdout.write(`\nMode aperçu : aucun appel réseau. Banques prévues : ${args.banks.join(', ')}\n`);
    return { dryRun: true, banks: args.banks };
  }
  if (!args.query.trim()) throw new Error('--query est requis avec --live');

  // Installer l'observateur AVANT de charger les modules fournisseurs : il
  // capture le statut HTTP sans stocker les en-têtes (qui peuvent contenir des secrets).
  const util = require('../lib/util');
  const fetchBufOriginal = util.fetchBuf;
  const trace = [];
  util.fetchBuf = async (url, options = {}) => {
    const started = Date.now();
    try {
      const response = await fetchBufOriginal(url, options);
      trace.push({ url: redactUrl(url), host: (() => { try { return new URL(url).hostname; } catch (_) { return ''; } })(),
        status: Number(response.status), ok: !!response.ok, elapsedMs: Date.now() - started,
        responseBytes: response.buffer ? response.buffer.length : null,
        contentType: response.headers && response.headers.get('content-type') || null });
      return response;
    } catch (error) {
      trace.push({ url: redactUrl(url), host: (() => { try { return new URL(url).hostname; } catch (_) { return ''; } })(),
        status: null, ok: false, elapsedMs: Date.now() - started,
        error: String(error && error.message || error).slice(0, 240) });
      throw error;
    }
  };

  const media = require('../lib/media');
  const config = require('../lib/config');
  const pressPhotos = require('../lib/pressePhotos');
  const archives = require('../lib/archivesVideo');
  const keys = config.keys();
  const report = {
    schema: 'afrospeak-media-bank-bench/1',
    createdAt: new Date().toISOString(),
    project: 'AfroSpeak Studio',
    query: args.query,
    requestedFormat: args.format,
    policy: 'Per-bank sequential probes; no cross-bank fallback; human semantic and rights review required; HTTP success alone is not media success.',
    results: [],
  };
  const baseDir = path.resolve(args.out || path.join('proofs', 'media-bench',
    `bench-${new Date().toISOString().replace(/[:.]/g, '-')}.json`));
  const downloadsDir = path.join(path.dirname(baseDir), path.basename(baseDir, '.json') + '-downloads');

  for (const bank of args.banks) {
    const credentials = KEY_NAMES[bank] && !keys[KEY_NAMES[bank]] ? 'missing' : 'not_required';
    const modalities = args.format === 'both' ? ['image', 'video'] : [args.format];
    for (const modality of modalities) {
      if (bank === 'openverse' && modality === 'video') {
        report.results.push({ bank, modality, status: 'unsupported_modality',
          note: 'Le module intégré ne fournit pas de recherche vidéo Openverse.', candidates: [], http: [] });
        continue;
      }
      if (credentials === 'missing') {
        report.results.push({ bank, modality, status: 'credentials_missing', candidates: [], http: [],
          note: `Clé ${KEY_NAMES[bank]} absente; aucune requête envoyée.` });
        continue;
      }
      const start = Date.now();
      const traceStart = trace.length;
      let candidates = [];
      let error = null;
      let note = '';
      try {
        if (bank === 'pressPhotos') {
          if (modality === 'video') { note = 'La source presse photo ne publie pas de fichiers vidéo.'; }
          else candidates = await pressPhotos.chercher(args.query, { max: 8,
            onLog: message => process.stderr.write(`[${bank}] ${String(message).slice(0, 180)}\n`) });
        } else if (bank === 'dailymotion') {
          if (modality === 'image') note = 'Dailymotion est testé comme archive vidéo; aucune image de couverture ne compte comme plan vidéo.';
          else {
            const response = await util.fetchBuf(archives.urlRechercheDM(args.query, { limit: 20, jours: 3650 }),
              { timeout: 12000, retries: 0, safeRedirects: true });
            if (!response.ok) throw new Error(`Dailymotion HTTP ${response.status}`);
            candidates = archives.parserDM(response.json(), { jours: 3650 });
          }
        } else if (bank === 'youtube') {
          if (modality === 'image') note = 'YouTube est testé comme archive vidéo, pas comme banque d’images.';
          else {
            note = 'Recherche via yt-dlp; le statut HTTP amont n’est pas exposé par cet adaptateur.';
            candidates = await archives.chercherYT(args.query, { limit: 8, timeout: 15000 });
          }
        } else {
          const provider = media.PROVIDERS[bank];
          if (typeof provider !== 'function') throw new Error(`Adaptateur intégré absent : ${bank}`);
          if (bank === 'wikimediaVideo' && modality === 'image') {
            note = 'Adaptateur Wikimedia Video, modalité image non applicable.';
          } else {
            candidates = await media.withSourceBudget(bank,
              () => provider(args.query, { type: modality, perPage: 12, wantVideo: modality === 'video', format: 'landscape' }));
          }
        }
      } catch (e) { error = String(e && e.message || e).slice(0, 300); }
      const http = trace.slice(traceStart);
      const safeCandidates = (Array.isArray(candidates) ? candidates : candidates ? [candidates] : [])
        .slice(0, 12).map(candidate => candidateRecord(candidate, args.query, bank, media.relevance));
      const result = { bank, modality, status: statusFor({ error, candidates: safeCandidates, httpRequests: http, credentials }),
        elapsedMs: Date.now() - start, candidates: safeCandidates, http, error, note };

      // Download is explicitly opt-in and limited to direct-media candidates;
      // press/social/archive URLs with unclear redistribution rights remain review-only.
      if (args.download > 0 && safeCandidates.length) {
        const downloadCandidates = (Array.isArray(candidates) ? candidates : [candidates])
          .filter(candidate => candidate && candidate.url && /^(image|video)$/.test(String(candidate.kind || '')))
          .slice(0, args.download);
        fs.mkdirSync(downloadsDir, { recursive: true });
        for (let i = 0; i < downloadCandidates.length; i++) {
          const candidate = downloadCandidates[i];
          const target = report.results.length < 1000
            ? path.join(downloadsDir, `${bank}-${modality}-${i + 1}-${crypto.createHash('sha1').update(String(candidate.url)).digest('hex').slice(0, 10)}.media`)
            : path.join(downloadsDir, `sample-${i + 1}.media`);
          const record = result.candidates[i];
          try {
            const fetched = await util.fetchBuf(candidate.url, { timeout: modality === 'video' ? 35000 : 15000,
              retries: 0, maxBytes: 60 * 1024 * 1024, safeRedirects: true,
              headers: candidate.web ? { referer: candidate.pageUrl || candidate.url } : {} });
            if (!fetched.ok) throw new Error(`HTTP ${fetched.status}`);
            fs.writeFileSync(target, fetched.buffer, { flag: 'wx' });
            const info = await media.mediaInfo(target);
            record.download = { attempted: true, status: info && info.hasVideo ? 'downloaded_decodable' : 'downloaded_not_decodable',
              file: path.relative(process.cwd(), target), bytes: fetched.buffer.length,
              contentType: fetched.headers.get('content-type'), width: info.width || null,
              height: info.height || null, durationSeconds: info.duration || null,
              hasVideo: !!info.hasVideo, hasAudio: !!info.hasAudio };
            if (!info || !info.hasVideo) throw new Error('Fichier téléchargé mais flux visuel non décodable');
          } catch (e) {
            try { if (fs.existsSync(target)) fs.unlinkSync(target); } catch (_) {}
            record.download = { attempted: true, status: 'download_failed_or_undecodable', error: String(e.message || e).slice(0, 240) };
          }
        }
      }
      report.results.push(result);
      process.stdout.write(`${bank}\t${modality}\t${result.status}\t${safeCandidates.length} candidat(s)\t${result.elapsedMs} ms\n`);
    }
  }

  fs.mkdirSync(path.dirname(baseDir), { recursive: true });
  fs.writeFileSync(baseDir, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  process.stdout.write(`Rapport : ${baseDir}\n`);
  return report;
}

if (require.main === module) {
  main().catch(error => { console.error(`Banc médias interrompu : ${error.message}`); process.exitCode = 1; });
}

module.exports = { BANKS, parseArgs, redactUrl, candidateRecord, statusFor, main };
