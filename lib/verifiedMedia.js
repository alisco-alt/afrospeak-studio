'use strict';
/**
 * Strict, narration-led media contract.
 * The provider and vision model are injected; production defaults are free
 * Wikimedia/Pexels/Pixabay/Internet Archive + a local Ollama vision model.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { run, FFMPEG, mediaInfo } = require('./util');
const qc = require('./qualityGate');

const sha = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const VERDICTS = new Set(['MATCH', 'NO_MATCH']);

function normalizeVerdict(value) {
  const raw = typeof value === 'string' ? value
    : value && typeof value.verdict === 'string' ? value.verdict
      : value && typeof value.content === 'string' ? value.content : '';
  const verdict = raw.trim();
  if (!VERDICTS.has(verdict)) return { verdict: null, reason: `verdict non strict: ${JSON.stringify(verdict).slice(0, 100)}` };
  return { verdict, reason: '' };
}

function validProvenance(asset = {}) {
  if (!asset.file || !fs.existsSync(asset.file)) return 'fichier média local absent';
  const category = classifyMedia(asset, asset.info || {});
  if (asset.genereParIA || asset.generated || asset.fondLocal || asset.fixtureOnly || category === 'generated_illustration') {
    return 'média non réel (IA/fond/fixture)';
  }
  if (['map', 'graphic', 'infographic', 'explanatory_animation'].includes(category)) {
    if (!asset.illustrativeOnly) return 'carte/graphique/animation doit être étiqueté illustrativeOnly';
    if (!String(asset.factSource || asset.sourceData || '').trim()) return 'source des données absente pour le visuel explicatif';
    return '';
  }
  if (!/^https?:\/\//i.test(String(asset.url || ''))) return 'URL média source absente/invalide';
  if (!/^https?:\/\//i.test(String(asset.pageUrl || asset.sourcePage || ''))) return 'URL de page source absente/invalide';
  if (!String(asset.author || '').trim()) return 'auteur absent';
  if (!String(asset.license || '').trim()) return 'licence absente';
  if (!String(asset.provider || '').trim()) return 'fournisseur absent';
  return '';
}

async function extractFrame(file, seconds = 0, outputPath) {
  const info = await mediaInfo(file);
  if (!info || !info.hasVideo) throw new Error('média non décodable ou sans image');
  const position = info.isImage ? 0 : Math.max(0, Math.min(Number(seconds) || (info.duration || 0) / 2, Math.max(0, (info.duration || 0) - 0.05)));
  const out = outputPath || path.join(path.dirname(file), `.vision-${path.basename(file)}-${process.pid}.jpg`);
  await run(FFMPEG, ['-v', 'error', '-y', '-ss', String(position), '-i', file,
    '-frames:v', '1', '-q:v', '2', out], { timeout: 30000 });
  if (!fs.existsSync(out) || fs.statSync(out).size < 128) throw new Error('frame vide après extraction');
  return { file: out, seconds: position, info };
}

async function verifyWithOllama({ narration, framePath, model = 'qwen2.5vl:7b', timeout = 120000 }) {
  const llm = require('./llm');
  const host = await llm.detectHost();
  if (!host) throw new Error('Ollama local absent : installer/démarrer Ollama et un modèle vision');
  const image = fs.readFileSync(framePath).toString('base64');
  const response = await llm.chatOllama([{
    role: 'user',
    content: `Compare strictement l’image au sens visuel de cette narration. Réponds par un seul token exact : MATCH si l’image montre directement ce que la narration décrit, sinon NO_MATCH. N’infère pas un sujet à partir du nom du fichier ou de la source. Narration: ${narration}`,
    images: [image],
  }], { model, temperature: 0, maxTokens: 8, timeout });
  return response && response.content;
}

function loadOfflineFixtures(file) {
  const fixtureFile = path.resolve(file);
  const data = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));
  if (!data || !Array.isArray(data.plans)) throw new Error('Fixture offline attendue: { plans: [...] }');
  return data.plans.map((item, index) => {
    if (!item || typeof item.narration !== 'string' || !item.asset || !item.asset.file) {
      throw new Error(`Fixture offline plan ${index + 1}: narration et asset.file requis`);
    }
    const asset = { ...item.asset, file: path.resolve(path.dirname(fixtureFile), item.asset.file), fixtureOnly: true };
    const frameFile = item.frameFile ? path.resolve(path.dirname(fixtureFile), item.frameFile) : '';
    if (!VERDICTS.has(item.verdict)) throw new Error(`Fixture offline plan ${index + 1}: verdict MATCH ou NO_MATCH requis`);
    if (frameFile && !fs.existsSync(frameFile)) throw new Error(`Fixture offline plan ${index + 1}: frameFile absent`);
    return { ...item, asset, frameFile };
  });
}

function findOfflineFixture(fixtures, narration, asset) {
  return (fixtures || []).find(item => item.narration === narration
    && path.resolve(item.asset.file) === path.resolve(asset.file)) || null;
}
function offlineVerdict(fixtures, narration, asset) {
  const fixture = findOfflineFixture(fixtures, narration, asset);
  return fixture ? fixture.verdict : 'NO_MATCH';
}

async function verifyAsset({ narration, asset, seconds = 0, model, verifier = verifyWithOllama,
  extract = extractFrame, offline = false, fixtures = [], planIndex = 0, minimumConfidence = 1, evidenceDir = '' } = {}) {
  const text = String(narration || '').trim();
  if (!text) return { ok: false, reason: 'narration absente', planIndex };
  const provenanceError = validProvenance(asset);
  if (provenanceError && !(offline && asset && asset.fixtureOnly && asset.file && fs.existsSync(asset.file))) {
    return { ok: false, reason: provenanceError, planIndex };
  }
  const extracted = [];
  const framesExamined = [];
  try {
    const fixture = offline ? findOfflineFixture(fixtures, text, asset) : null;
    let points = [Math.max(0, Number(seconds) || 0) / 2];
    if (evidenceDir) fs.mkdirSync(evidenceDir, { recursive: true });
    const framePath = index => path.join(evidenceDir || path.dirname(asset.file), `.afrospeak-vision-${process.pid}-${planIndex}-${qc.hash(asset.file).slice(0, 10)}-${index}.jpg`);
    if (offline && fixture && fixture.frameFile) {
      extracted.push({ file: fixture.frameFile, seconds: 0, info: { hasVideo: true, isImage: true, duration: 0 }, fixture: true });
      points = [0];
    } else {
      // Inspect a representative opening frame first, then sample the body
      // and ending of a video. A still image is one visual sample by design.
      const initial = await extract(asset.file, points[0] || 0.1,
        framePath(0));
      if (!initial || !initial.file || !fs.existsSync(initial.file)) throw new Error('extracteur sans frame existante');
      extracted.push(initial);
      const info = initial.info || {};
      const duration = Number(info.duration) || 0;
      if (!info.isImage && duration >= 4) {
        points = [0.1, duration * 0.25, duration * 0.5, Math.max(0.1, duration * 0.85)]
          .map(t => Math.max(0, Math.min(t, Math.max(0, duration - 0.1))))
          .filter((t, i, all) => all.findIndex(x => Math.abs(x - t) < 0.5) === i);
        for (const [i, point] of points.slice(1).entries()) {
          const frame = await extract(asset.file, point,
            framePath(i + 1));
          if (!frame || !frame.file || !fs.existsSync(frame.file)) throw new Error(`frame ${i + 2} absente`);
          extracted.push(frame);
        }
      }
    }

    const info = extracted[0].info || await mediaInfo(asset.file);
    if (!info || !info.hasVideo) throw new Error('média sans flux visuel décodable');
    if (!info.isImage && Number(info.duration) > 0 && Number(info.duration) < 1.2) throw new Error('séquence trop courte (< 1,2 s)');
    const width = Number(info.width) || 0, height = Number(info.height) || 0;
    if (!info.isImage && width && height && Math.min(width, height) < 240) throw new Error(`résolution trop faible (${width}×${height})`);
    for (const [i, frame] of extracted.entries()) {
      let raw;
      if (offline) raw = offlineVerdict(fixtures, text, asset);
      else raw = await verifier({ narration: text, framePath: frame.file, model, asset, frameIndex: i + 1, frameCount: extracted.length });
      const normalized = normalizeVerdict(raw);
      const row = {
        index: i + 1, seconds: Number(frame.seconds) || 0,
        frameSha256: qc.hash(frame.file), verdict: normalized.verdict || 'INVALID',
        model: offline ? 'offline-fixture' : (model || 'qwen2.5vl:7b'),
        imageFile: evidenceDir ? frame.file : '',
        reason: normalized.reason || (normalized.verdict === 'MATCH' ? '' : 'NO_MATCH'),
      };
      framesExamined.push(row);
      if (normalized.verdict !== 'MATCH') {
        const confidence = framesExamined.filter(x => x.verdict === 'MATCH').length / framesExamined.length;
        return { ok: false, reason: row.reason, verdict: normalized.verdict || 'INVALID', planIndex,
          confidence, needsHumanReview: normalized.verdict === null || (confidence > 0 && confidence < 1), framesExamined };
      }
    }
    const confidence = framesExamined.length ? framesExamined.filter(x => x.verdict === 'MATCH').length / framesExamined.length : 0;
    if (confidence < Number(minimumConfidence)) {
      return { ok: false, reason: `cohérence multi-images insuffisante (${confidence.toFixed(2)} < ${minimumConfidence})`,
        verdict: 'UNCERTAIN', planIndex, confidence, needsHumanReview: true, framesExamined };
    }
    const fileSha256 = qc.hash(asset.file);
    const category = classifyMedia(asset, info);
    const used = Math.max(0, Number(seconds) || 0);
    const durationUsed = info && info.isImage ? used : Math.min(used, Math.max(0, Number(info && info.duration) || used));
    const qualityAssessment = { width: Number(info.width) || null, height: Number(info.height) || null,
      mediaDuration: Number(info.duration) || null, requestedSeconds: used, secondsUsed: durationUsed,
      isStill: !!info.isImage, samplesExamined: framesExamined.length };
    const verifiedAsset = {
      ...asset, mediaCategory: category,
      evidenceClass: ['map', 'graphic', 'infographic', 'explanatory_animation'].includes(category)
        ? 'illustrative-not-event-evidence' : category === 'generated_illustration' ? 'generated-not-evidence' : 'real-media',
      sha256: fileSha256, qualityAssessment,
      visualVerification: {
        verdict: 'MATCH', mode: offline ? 'fixture' : 'ollama-local',
        model: offline ? 'offline-fixture' : (model || 'qwen2.5vl:7b'),
        narrationSha256: sha(text), fileSha256, confidence, minimumConfidence: Number(minimumConfidence),
        framesExamined,
      },
      secondsUsed: durationUsed,
    };
    return {
      ok: true, verdict: 'MATCH', planIndex, asset: verifiedAsset, confidence, framesExamined,
      credit: {
        plan: planIndex + 1, narration: text,
        url: asset.url, pageUrl: asset.pageUrl || asset.sourcePage,
        author: asset.author, license: asset.license, licenseUrl: asset.licenseUrl || '',
        secondsUsed: durationUsed, sourceIn: 0, sourceOut: durationUsed,
        provider: asset.provider, title: asset.title || '', mediaCategory: category,
        visualVerdict: 'MATCH', visualModel: verifiedAsset.visualVerification.model,
        confidence, framesExamined, qualityAssessment,
      },
    };
  } catch (error) {
    return { ok: false, reason: `erreur vérification: ${String(error.message || error)}`, verdict: 'ERROR', planIndex, framesExamined };
  } finally {
    for (const frame of extracted) {
      if (!evidenceDir && frame && frame.file && frame.file !== asset.file && !frame.fixture) {
        try { fs.rmSync(frame.file, { force: true }); } catch (_) {}
      }
    }
  }
}

function classifyMedia(asset = {}, info = {}) {
  const declared = String(asset.mediaCategory || asset.category || '')
    .toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[ -]+/g, '_');
  if (asset.genereParIA || asset.generated || /illustration.?ia|illustration.?generee|generated/i.test(String(asset.provider || '') + ' ' + declared)) return 'generated_illustration';
  if (['map', 'carte', 'carte_geographique', 'geographic_map'].includes(declared)) return 'map';
  if (['graphic', 'graphique'].includes(declared)) return 'graphic';
  if (['infographic', 'infographie'].includes(declared)) return 'infographic';
  if (['animation', 'animation_explicative', 'explanatory_animation'].includes(declared)) return 'explanatory_animation';
  if (info.isImage || asset.kind === 'image' || asset.kind === 'photo') return 'photograph';
  if (asset.isArchive || /archive/i.test(String(asset.provider || ''))) return 'archival_video';
  if (asset.kind === 'video' || info.hasVideo) return 'documentary_video';
  return declared || 'unknown';
}

async function acquireForNarration({ narration, format = 'vertical', seconds = 5, offline = false,
  fixtures = [], model, adapters = {}, planIndex = 0, exclude = new Set(), allowStill = false,
  candidateLimit = 6, minimumConfidence = 1, evidenceDir = '' } = {}) {
  const text = String(narration || '').trim();
  if (!text) throw new Error('MEDIA_NARRATION_REQUIRED');
  let candidates;
  if (offline) {
    candidates = (fixtures || []).filter(item => item.narration === text).map(item => item.asset);
  } else {
    const media = adapters.media || require('./media');
    const search = adapters.search || ((n, opts) => media.search(n, opts));
    candidates = await search(text, { format, wantVideo: true, limit: 24,
      providers: adapters.providers || ['pexels', 'pixabay', 'wikimediaVideo', 'archive', 'wikimedia'] });
  }
  const audit = [];
  const ordered = [...(candidates || [])].map((candidate, index) => ({ candidate, index,
    category: classifyMedia(candidate, { hasVideo: candidate.kind === 'video', isImage: candidate.kind !== 'video' && candidate.kind !== 'archive' }),
  })).filter(row => offline || allowStill || row.category !== 'photograph')
    .sort((a, b) => {
      const priority = category => category === 'documentary_video' ? 3 : category === 'archival_video' ? 2 : 1;
      return priority(b.category) - priority(a.category)
        || (Number(b.candidate._rel) || 0) - (Number(a.candidate._rel) || 0)
        || (Number(b.candidate._score) || 0) - (Number(a.candidate._score) || 0)
        || a.index - b.index;
    }).slice(0, Math.max(1, Number(candidateLimit) || 6));
  const accepted = [];
  for (const { candidate } of ordered) {
    const id = candidate.id || candidate.url || candidate.file;
    if (exclude.has(id) || (candidate.file && exclude.has(candidate.file))
      || (candidate.sha256 && exclude.has(candidate.sha256))) {
      audit.push({ candidate: id || '', reason: 'déjà utilisé' }); continue;
    }
    try {
      let local = candidate;
      if (!offline) {
        const media = adapters.media || require('./media');
        local = await (adapters.download || ((a, opts) => media.download(a, opts)))(candidate, { format });
      }
      const checked = await verifyAsset({ narration: text, asset: local, seconds, model,
        verifier: adapters.verify || verifyWithOllama, extract: adapters.extract || extractFrame,
        offline, fixtures, planIndex, minimumConfidence, evidenceDir });
      if (checked.ok) {
        const rank = (checked.asset.mediaCategory === 'documentary_video' ? 300
          : checked.asset.mediaCategory === 'archival_video' ? 250 : 100)
          + (Number(candidate._rel) || 0) * 20 + (Number(candidate._score) || 0) * 0.1
          + Math.min(20, Number(local.info && local.info.duration) || 0);
        accepted.push({ asset: checked.asset, credit: checked.credit, rank, candidateId: id || '' });
        audit.push({ candidate: id || '', provider: candidate.provider || '', reason: 'MATCH', verdict: 'MATCH',
          category: checked.asset.mediaCategory, confidence: checked.confidence, framesExamined: checked.framesExamined });
      } else {
        audit.push({ candidate: id || '', provider: candidate.provider || '', reason: checked.reason,
          verdict: checked.verdict || null, confidence: checked.confidence, needsHumanReview: !!checked.needsHumanReview,
          framesExamined: checked.framesExamined || [] });
      }
      exclude.add(id);
      if (local.file) exclude.add(local.file);
    } catch (error) {
      audit.push({ candidate: id || '', provider: candidate.provider || '', reason: String(error.message || error), verdict: 'ERROR' });
      exclude.add(id);
    }
  }
  if (accepted.length) {
    accepted.sort((a, b) => b.rank - a.rank);
    const chosen = accepted[0];
    exclude.add(chosen.asset.sha256);
    return { asset: chosen.asset, credit: chosen.credit, audit, rank: chosen.rank };
  }
  return { asset: null, credit: null, audit, reason: 'aucun média réel vérifié' };
}

async function verifyStoryboard(shots, { topic = '', model, offline = false, fixtures = [], verifier = verifyWithOllama,
  extract = extractFrame, onResult = () => {}, acquireMissing = false, format = 'vertical', adapters = {}, evidenceDir = '',
  allowStillFor = shot => !!(shot && (shot.allowStill || shot.visualIntent === 'photograph' || shot.mediaCategory === 'photograph')) } = {}) {
  const failures = [], credits = [], plans = [], hashes = new Set();
  if (!Array.isArray(shots) || shots.length === 0) {
    return { ok: false, checked: 0, accepted: 0, failures: [{ plan: 0, reason: 'storyboard vide: aucun plan à vérifier' }], credits };
  }
  for (const [i, shot] of shots.entries()) {
    const narration = String(shot && shot.narration || '').trim();
    const plan = Number.isInteger(shot && shot.index) ? shot.index + 1 : i + 1;
    if (!shot || !narration) { failures.push({ plan, reason: 'narration absente' }); continue; }
    let result = shot.asset ? await verifyAsset({ narration, asset: shot.asset, seconds: Number(shot.duration) || 0,
      model, offline, fixtures, verifier, extract, planIndex: plan - 1 }) : { ok: false, reason: 'aucun média candidat', verdict: 'NO_MEDIA' };
    const currentCategory = shot.asset ? classifyMedia(shot.asset, shot.asset.info || {}) : '';
    if (result.ok && currentCategory === 'photograph' && !allowStillFor(shot)) {
      result = { ok: false, reason: 'image fixe sans intention éditoriale explicite', verdict: 'NO_MATCH' };
    }
    if (result.ok && currentCategory === 'generated_illustration') {
      result = { ok: false, reason: 'illustration générée interdite comme preuve visuelle', verdict: 'NO_MATCH' };
    }
    let acquisition = null;
    if (!result.ok && acquireMissing && !offline) {
      acquisition = await acquireForNarration({ narration, format, seconds: Number(shot.duration) || 5,
        model, adapters, planIndex: plan - 1, exclude: hashes,
        allowStill: !!allowStillFor(shot), minimumConfidence: 1, evidenceDir });
      if (acquisition.asset) {
        result = { ok: true, asset: acquisition.asset, credit: acquisition.credit,
          confidence: acquisition.asset.visualVerification.confidence,
          framesExamined: acquisition.asset.visualVerification.framesExamined };
      }
    }
    if (!result.ok) {
      const failure = { plan, narration, provider: shot.asset && shot.asset.provider || '', title: shot.asset && shot.asset.title || '',
        reason: result.reason, verdict: result.verdict || null, confidence: result.confidence,
        needsHumanReview: !!result.needsHumanReview, framesExamined: result.framesExamined || [],
        acquisitionAudit: acquisition && acquisition.audit || [] };
      failures.push(failure);
      onResult({ plan, ok: false, reason: result.reason, needsHumanReview: failure.needsHumanReview });
      continue;
    }
    if (hashes.has(result.asset.sha256)) {
      failures.push({ plan, narration, provider: result.asset.provider || '', title: result.asset.title || '', reason: 'média dupliqué dans la timeline' });
      onResult({ plan, ok: false, reason: 'média dupliqué dans la timeline' });
      continue;
    }
    hashes.add(result.asset.sha256);
    shot.asset = result.asset;
    shot.visualVerification = result.asset.visualVerification;
    shot.mediaCredit = result.credit;
    credits.push(result.credit);
    plans.push({ plan, narration, media: { file: result.asset.file, url: result.asset.url, pageUrl: result.asset.pageUrl,
      title: result.asset.title || '', category: result.asset.mediaCategory || classifyMedia(result.asset) },
      evidenceClass: result.asset.evidenceClass || 'real-media',
      quality: result.asset.qualityAssessment || null,
      model: result.asset.visualVerification && result.asset.visualVerification.model || '',
      verdict: 'MATCH', confidence: result.asset.visualVerification && result.asset.visualVerification.confidence || 0,
      framesExamined: result.asset.visualVerification && result.asset.visualVerification.framesExamined || [],
      rejectedCandidates: acquisition && acquisition.audit || [] });
    onResult({ plan, ok: true, verdict: 'MATCH' });
  }
  return { ok: failures.length === 0, checked: shots.length, accepted: credits.length, failures, credits, plans };
}

module.exports = {
  VERDICTS, normalizeVerdict, validProvenance, classifyMedia, extractFrame, verifyWithOllama,
  loadOfflineFixtures, offlineVerdict, verifyAsset, acquireForNarration, verifyStoryboard,
};
