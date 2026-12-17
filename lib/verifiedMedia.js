'use strict';
/**
 * Strict, narration-led media contract.
 * Vision is provider-neutral: modality-aware Ollama, zero-cost OpenRouter
 * image models, or an explicitly enabled/documented Groq vision model.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { run, FFMPEG, mediaInfo } = require('./util');
const qc = require('./qualityGate');

const sha = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const VERDICTS = new Set(['MATCH', 'PARTIAL', 'NO_MATCH', 'UNCERTAIN', 'HUMAN_REVIEW']);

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

async function verifyWithVision(options = {}) {
  return require('./visionProvider').verifyFrame(options);
}
verifyWithVision.verifyFrames = options => require('./visionProvider').verifyFrames(options);
// Historical export kept for callers; it now delegates to the provider selector.
const verifyWithOllama = verifyWithVision;

function visualSearchPlan(narration, topic = '') {
  const text = String(narration || '').replace(/[“”«»]/g, ' ').replace(/\s+/g, ' ').trim();
  const clean = value => String(value || '').replace(/[^\p{L}\p{N}' -]/gu, ' ').replace(/\s+/g, ' ').trim();
  const geography = (text.match(/\b(Abidjan|C[oô]te d[I’']Ivoire|Ivory Coast|Ghana|S[eé]n[eé]gal|Mali|Burkina Faso|Nigeria|Kenya|Afrique|Africa|Lagos|Dakar|Accra)\b/i) || [])[0] || '';
  const temporal = (text.match(/\b(?:en\s+)?(?:18|19|20)\d{2}(?:\s*[-–]\s*(?:18|19|20)?\d{2})?\b/) || [])[0] || '';
  const roleEntities = (text.match(/\b(?:pr[eé]sident|ministre|gouvernement|organisation|soci[eé]t[eé]|port|entreprise|union|commission)\s+[\p{Lu}][\p{L}'-]+(?:\s+[\p{Lu}][\p{L}'-]+){0,2}/gu) || []).map(clean);
  const namedEntities = (text.match(/\b[\p{Lu}][\p{Ll}'-]+(?:\s+[\p{Lu}][\p{Ll}'-]+){1,2}/gu) || [])
    .map(clean).filter(value => !/^(Le|La|Les|Un|Une|Des|Cette|Ces|The|A|An)\b/i.test(value));
  const people = [...new Set([...roleEntities, ...namedEntities])];
  const nouns = clean(text.replace(/\b(?:le|la|les|un|une|des|du|de|d|et|au|aux|en|dans|sur|pour|avec|qui|que|est|sont|joue|jouent|permet|permettent|constitue|représente|concerne|a|ont|the|a|an|and|of|in|on|for|is|are)\b/gi, ' '));
  const subject = clean(topic) && text.length < 90 ? clean(topic) : nouns.slice(0, 110);
  const lower = `${text} ${String(topic || '')}`.toLowerCase();
  let sequenceType = 'documentary_broll';
  let action = text;
  let proposals = [];
  // Classify the requested evidence, not merely the commodity named in it.
  // Specific activities take precedence over broad supply-chain keywords.
  if (/cours|prix|march[eé]s? mondiaux?|bourse|cotations?/.test(lower) && /cacao|cocoa|caf[eé]|coffee/.test(lower)) {
    sequenceType = 'global_commodity_prices';
    action = 'évolution des cours mondiaux et données de marché';
    proposals = [`cours mondiaux cacao cocoa futures prices chart`, `évolution prix cacao bourse données marché`, `cocoa commodity market price chart ${temporal}`, `marché mondial cacao cotations`];
  } else if (/\b(?:port|navire|cargo|conteneur|quai|grue|terminal)\b/.test(lower)) {
    sequenceType = 'commercial_port_operations';
    action = 'activité portuaire, navires et circulation des marchandises';
    proposals = [
      `vue générale du port ${geography || 'd’Abidjan'}`,
      `navires commerciaux et conteneurs cargo ships containers ${geography || 'Abidjan'}`,
      `opérations portuaires grues chargement loading cranes ${geography || ''}`,
      `chargement exportation cacao terminal portuaire ${geography || 'Abidjan'}`,
    ];
  } else if (/export|exportation|exportations/.test(lower) && /cacao|cocoa/.test(lower)) {
    sequenceType = 'cocoa_export';
    action = 'préparation, conditionnement et exportation du cacao';
    proposals = [`exportation cacao Côte d’Ivoire sacs fèves cacao`, `cocoa beans export preparation Ivory Coast`, `chargement conteneurs cacao export terminal`, `filière export cacao coopérative Côte d’Ivoire`];
  } else if (/r[eé]colte|r[eé]colter|cueillette|cabosses|plantation|planteur|producteurs?|cultiv|champ/.test(lower) && /cacao|cocoa/.test(lower)) {
    sequenceType = /r[eé]colte|r[eé]colter|cueillette|cabosses/.test(lower) ? 'cocoa_harvest' : 'cocoa_farming';
    action = sequenceType === 'cocoa_harvest' ? 'récolte des cabosses et travail des producteurs' : 'production agricole et producteurs de cacao';
    proposals = [`producteurs cacao plantation Côte d’Ivoire cocoa farmers`, `récolte cabosses cacao Côte d’Ivoire harvest`, `plantation cacao entretien récolte West Africa`, `producteurs ouvrent cabosses cacao fèves`];
  } else if (/\b(?:port|navire|cargo|conteneur|quai|grue)\b/.test(lower)) {
    sequenceType = 'commercial_port_operations';
    action = 'activité portuaire, navires et circulation des marchandises';
    proposals = [`vue générale du port ${geography}`, `navires commerciaux et conteneurs ${geography}`, `opérations portuaires grues chargement ${geography}`, `terminal portuaire activité ${geography}`];
  } else if (/élection|election|vote|scrutin|président|president|ministre|discours/.test(lower)) {
    sequenceType = 'public_event_or_governance';
    action = 'prise de parole, activité institutionnelle ou participation civique';
    proposals = [`bâtiment institutionnel ${geography}`, `discours officiel ${geography}`, `foule électorale bureau de vote ${geography}`, `${people[0] || subject} archive ${temporal}`];
  } else if (/guerre|conflit|attaque|crise|armée|armee|réfugié|refugie/.test(lower)) {
    sequenceType = 'conflict_documentary';
    action = 'contexte civil et lieux vérifiables du conflit';
    proposals = [`lieu et contexte ${subject} ${geography}`, `archives vidéo ${geography} ${temporal}`, `civils déplacements aide humanitaire ${geography}`, `bâtiments concernés ${geography}`];
  } else if (/agriculture|champ|récolte|recolte|planteur|cacao|café|cafe/.test(lower)) {
    sequenceType = 'agriculture_and_supply_chain';
    action = 'production agricole et chaîne de transformation';
    proposals = [`cultures agricoles ${subject} ${geography}`, `récolte et producteurs ${geography}`, `transport transformation exportation ${subject} ${geography}`, `coopérative agricole ${geography}`];
  } else if (/économie|economie|croissance|commerce|marché|marche|industrie|emploi|export/.test(lower)) {
    sequenceType = 'economic_activity';
    action = 'activité économique observable et infrastructures associées';
    proposals = [`activité économique ${subject} ${geography}`, `travailleurs et commerce ${geography}`, `infrastructures industrielles ${geography}`, `marché exportations ${geography}`];
  }
  if (!proposals.length) {
    proposals = [
      `${subject} lieu ou vue générale ${geography}`,
      `${subject} personnes et activité ${geography}`,
      `${subject} séquence documentaire archive ${temporal} ${geography}`,
      `${subject} conséquence concrète contexte ${geography}`,
    ];
  }
  const queries = [...new Set(proposals.map(clean).filter(Boolean))].slice(0, 5);
  return {
    schemaVersion: 1, planner: 'heuristic-fallback', fallbackReason: 'reasoning model not requested or unavailable',
    subjectType: temporal ? 'historical_fact' : 'general_fact', sequences: [],
    narration: text, primarySubject: subject || clean(topic), entities: people,
    locations: geography ? [geography] : [], action, geography, temporalContext: temporal,
    sequenceType, mustHave: [subject, geography, temporal].filter(Boolean), searchQueries: queries,
  };
}

const DIRECTION_TYPES = new Set(['historical_fact', 'current_event', 'general_fact', 'generic_illustration']);
const SEQUENCE_EVIDENCE_TYPES = new Set(['historical_archive', 'current_event', 'documentary_broll', 'illustrative_data']);
function validateVisualDirection(data, narration, topic = '', model = '') {
  if (!data || typeof data !== 'object' || !DIRECTION_TYPES.has(data.subjectType)
      || !Array.isArray(data.sequences) || data.sequences.length < 2 || data.sequences.length > 6) {
    throw new Error('Schéma direction visuelle invalide: subjectType et 2–6 séquences requis');
  }
  const sequences = data.sequences.map((row, index) => {
    if (!row || Number(row.index) !== index + 1 || typeof row.visual !== 'string'
        || row.visual.trim().length < 8 || row.visual.length > 400
        || typeof row.searchQuery !== 'string' || row.searchQuery.trim().length < 5 || row.searchQuery.length > 240
        || !Array.isArray(row.alternateQueries) || row.alternateQueries.length < 1 || row.alternateQueries.length > 3
        || row.alternateQueries.some(query => typeof query !== 'string' || query.trim().length < 5 || query.length > 240)
        || !SEQUENCE_EVIDENCE_TYPES.has(row.evidenceType)
        || typeof row.temporalContext !== 'string' || typeof row.reason !== 'string' || !row.reason.trim()) {
      throw new Error(`Schéma direction visuelle invalide dans la séquence ${index + 1}`);
    }
    return { index: index + 1, visual: row.visual.trim(), searchQuery: row.searchQuery.trim(),
      alternateQueries: [...new Set(row.alternateQueries.map(query => query.trim()).filter(query => query !== row.searchQuery.trim()))],
      evidenceType: row.evidenceType, temporalContext: row.temporalContext.trim(),
      geography: typeof row.geography === 'string' ? row.geography.trim() : '', reason: row.reason.trim() };
  });
  return {
    schemaVersion: 1, planner: 'configured-reasoning-model', model: model || '', fallbackReason: '',
    narration: String(narration || '').trim(), primarySubject: String(data.primarySubject || topic || '').trim(),
    subjectType: data.subjectType, action: sequences.map(item => item.visual).join('; '), sequenceType: data.subjectType,
    entities: Array.isArray(data.entities) ? data.entities.filter(x => typeof x === 'string').slice(0, 12) : [],
    locations: Array.isArray(data.locations) ? data.locations.filter(x => typeof x === 'string').slice(0, 8) : [],
    temporalContext: sequences.map(item => item.temporalContext).filter(Boolean).join('; '),
    mustHave: [...new Set([String(data.primarySubject || topic || '').trim(), ...sequences.map(item => item.geography)].filter(Boolean))],
    sequences, searchQueries: [...new Set([...sequences.map(item => item.searchQuery), ...sequences.flatMap(item => item.alternateQueries)])].slice(0, 12),
  };
}
function visualDirectionInputHash(narration, topic = '') {
  return sha(JSON.stringify({ narration: String(narration || '').trim(), topic: String(topic || '').trim() }));
}
function reusableVisualDirection(cachedPlan, narration, topic) {
  if (!cachedPlan || cachedPlan.inputSha256 !== visualDirectionInputHash(narration, topic)) return null;
  try {
    if (cachedPlan.planner === 'configured-reasoning-model') {
      return { ...validateVisualDirection(cachedPlan, narration, topic, cachedPlan.model),
        inputSha256: cachedPlan.inputSha256, generatedAt: cachedPlan.generatedAt || '', reused: true };
    }
    if (cachedPlan.planner === 'heuristic-fallback' && cachedPlan.narration === String(narration || '').trim()
        && Array.isArray(cachedPlan.searchQueries) && cachedPlan.searchQueries.length) {
      return { ...cachedPlan, reused: true };
    }
  } catch (_) { return null; }
  return null;
}
async function visualSearchPlanWithModel(narration, topic = '', { planner, enabled = true, cachedPlan = null } = {}) {
  const cached = reusableVisualDirection(cachedPlan, narration, topic);
  if (cached) return cached;
  const inputSha256 = visualDirectionInputHash(narration, topic);
  const fallback = reason => ({ ...visualSearchPlan(narration, topic),
    inputSha256, generatedAt: new Date().toISOString(), reused: false,
    fallbackReason: String(reason || 'reasoning model unavailable').slice(0, 300) });
  if (!enabled || !String(narration || '').trim()) return fallback('reasoning planner disabled for this run');
  try {
    const llm = require('./llm');
    if (!planner) {
      const hasConfiguredFree = llm.availableCloud().some(item => item.free);
      const configuredOpenAICompat = !!process.env.LOCAL_OPENAI_BASE;
      if (!hasConfiguredFree && !configuredOpenAICompat) {
        const local = await llm.listModels();
        if (!local.available || !local.models.length) return fallback('aucun modèle local ou fournisseur gratuit configuré');
      }
    }
    const messages = [
      { role: 'system', content: 'Tu es le directeur visuel du documentaire AfroSpeak. Transforme la narration exacte en requêtes de recherche audiovisuelle factuelles. Ne fabrique aucun fait, lieu, date ni personne. Distingue fait historique (archives datées), événement actuel (séquences contemporaines et vérifiables), fait général (b-roll documentaire qui illustre sans prétendre prouver), et illustration générique/données (toujours explicitement illustrative). Les séquences doivent suivre le sens exact, pas un mot-clé isolé. Réponds uniquement selon le schéma JSON demandé.' },
      { role: 'user', content: JSON.stringify({ narration: String(narration).trim(), topic: String(topic || ''), requiredOutput: {
        subjectType: [...DIRECTION_TYPES], primarySubject: 'string', entities: ['string'], locations: ['string'],
        sequences: [{ index: 1, visual: 'description observable', searchQuery: 'requête exploitable par la recherche média',
          alternateQueries: ['requête documentaire alternative 1', 'requête documentaire alternative 2'],
          evidenceType: [...SEQUENCE_EVIDENCE_TYPES], temporalContext: 'historique/actuel/générique; vide si non pertinent',
          geography: 'lieu seulement s’il est soutenu par le récit', reason: 'lien précis avec la narration' }],
      }, constraints: { sequenceCount: '2 à 5', alternateQueriesPerSequence: '1 à 3',
        preserveUncertainty: true, noInventedFacts: true } }) },
    ];
    const result = planner ? await planner({ narration, topic, messages })
      : await llm.chatJSON(messages, { temperature: 0.15, maxTokens: 1000, timeout: 25000,
        essais: 1, freeOnly: true });
    const data = result && result.data ? result.data : result;
    return { ...validateVisualDirection(data, narration, topic, result && result.model),
      inputSha256, generatedAt: new Date().toISOString(), reused: false };
  } catch (error) {
    return fallback(error.message || 'reasoning model failed');
  }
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

async function verifyAsset({ narration, asset, seconds = 0, model = 'auto', provider = 'auto', visualPlan = null,
  verifier = verifyWithVision, extract = extractFrame, offline = false, fixtures = [], planIndex = 0,
  minimumConfidence = 1, evidenceDir = '' } = {}) {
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
    let sourceIn = 0, sourceOut = 0;
    if (evidenceDir) fs.mkdirSync(evidenceDir, { recursive: true });
    const framePath = index => path.join(evidenceDir || path.dirname(asset.file), `.afrospeak-vision-${process.pid}-${planIndex}-${qc.hash(asset.file).slice(0, 10)}-${index}.jpg`);
    if (offline && fixture && fixture.frameFile) {
      extracted.push({ file: fixture.frameFile, seconds: 0, info: { hasVideo: true, isImage: true, duration: 0 }, fixture: true });
      points = [0];
    } else {
      // Lock one exact source interval before sampling; render consumes the same bounds.
      const preflight = asset.info || (extract === extractFrame ? await mediaInfo(asset.file) : null);
      const fullDuration = Number(preflight && preflight.duration) || 0;
      const requestedDuration = Math.max(0, Number(seconds) || 0);
      const requestedIn = Number.isFinite(Number(asset.sourceIn)) && Number(asset.sourceIn) >= 0
        ? Number(asset.sourceIn) : (fullDuration > requestedDuration + 0.6
          ? Math.min(fullDuration - requestedDuration - 0.2, fullDuration * 0.12) : 0);
      sourceIn = preflight && preflight.isImage ? 0 : Math.max(0, Math.min(requestedIn, Math.max(0, fullDuration - 0.1)));
      const requestedOut = Number.isFinite(Number(asset.sourceOut)) && Number(asset.sourceOut) > sourceIn
        ? Number(asset.sourceOut) : sourceIn + (requestedDuration || Math.max(0, fullDuration - sourceIn));
      sourceOut = preflight && preflight.isImage ? 0 : Math.min(fullDuration || requestedOut, requestedOut,
        requestedDuration ? sourceIn + requestedDuration : requestedOut);
      if (preflight && !preflight.isImage && sourceOut - sourceIn < 0.05) throw new Error('plage source vidéo vide ou trop courte pour quatre frames distinctes');
      points = [sourceIn + Math.max(0.05, (sourceOut - sourceIn) * 0.1)];
      // Inspect several frames only inside the interval; injected extractors
      // provide their probe metadata, so tests need no external ffprobe binary.
      let initial = await extract(asset.file, points[0] || 0.1, framePath(0));
      if (!initial || !initial.file || !fs.existsSync(initial.file)) throw new Error('extracteur sans frame existante');
      let info = initial.info || {};
      if (info.isImage) { sourceIn = 0; sourceOut = 0; points = [0]; }
      if (!preflight && !info.isImage && Number(info.duration) > 0) {
        const actualDuration = Number(info.duration);
        sourceIn = Number.isFinite(Number(asset.sourceIn)) && Number(asset.sourceIn) >= 0
          ? Math.min(Number(asset.sourceIn), Math.max(0, actualDuration - 0.1))
          : (actualDuration > requestedDuration + 0.6
            ? Math.min(actualDuration - requestedDuration - 0.2, actualDuration * 0.12) : 0);
        const requestedEnd = Number.isFinite(Number(asset.sourceOut)) && Number(asset.sourceOut) > sourceIn
          ? Number(asset.sourceOut) : sourceIn + (requestedDuration || actualDuration - sourceIn);
        sourceOut = Math.min(actualDuration, requestedEnd, requestedDuration ? sourceIn + requestedDuration : requestedEnd);
        if (sourceOut - sourceIn < 0.05) throw new Error('plage source vidéo vide ou trop courte pour quatre frames distinctes');
        points = [sourceIn + (sourceOut - sourceIn) * 0.1];
        if (Math.abs(Number(initial.seconds) - points[0]) > 0.25) {
          initial = await extract(asset.file, points[0], framePath(0));
          if (!initial || !initial.file || !fs.existsSync(initial.file)) throw new Error('frame initiale absente dans plage vérifiée');
          info = initial.info || info;
        }
      }
      extracted.push(initial);
      const duration = Number(info.duration) || 0;
      if (!info.isImage) {
        const span = sourceOut - sourceIn;
        points = [0.1, 0.35, 0.65, 0.9].map(ratio => sourceIn + span * ratio);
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
    let grouped = null;
    if (!offline && extracted.length === 4 && typeof verifier.verifyFrames === 'function') {
      grouped = await verifier.verifyFrames({ narration: text,
        frames: extracted.map((frame, index) => ({ index: index + 1, framePath: frame.file })),
        model, provider, visualPlan, asset });
      if (!grouped || !Array.isArray(grouped.results) || grouped.results.length !== 4
          || grouped.results.some((row, index) => !row || row.index !== index + 1
            || !VERDICTS.has(row.verdict) || typeof row.reason !== 'string' || !row.reason.trim()
            || (row.confidence !== undefined && row.confidence !== null
              && (!Number.isFinite(row.confidence) || row.confidence < 0 || row.confidence > 1)))) {
        throw new Error('Réponse vision groupée incomplète ou ambiguë: quatre verdicts JSON valides associés aux frames sont requis');
      }
    }
    for (const [i, frame] of extracted.entries()) {
      let raw;
      if (offline) raw = offlineVerdict(fixtures, text, asset);
      else if (grouped) {
        const item = grouped.results[i];
        raw = { verdict: item.verdict, reason: item.reason, confidence: item.confidence,
          provider: grouped.provider, model: grouped.model };
      } else raw = await verifier({ narration: text, framePath: frame.file, model, provider, visualPlan,
        asset, frameIndex: i + 1, frameCount: extracted.length });
      const response = raw && typeof raw === 'object' ? raw : null;
      const normalized = normalizeVerdict(response ? response.content || response : raw);
      const row = {
        index: i + 1, seconds: Number(frame.seconds) || 0,
        frameSha256: qc.hash(frame.file), verdict: normalized.verdict || 'INVALID',
        provider: offline ? 'offline-fixture' : response?.provider || provider || 'auto',
        model: offline ? 'offline-fixture' : response?.model || model || 'auto',
        imageFile: evidenceDir ? frame.file : '',
        reason: response?.reason || normalized.reason || (normalized.verdict && normalized.verdict !== 'MATCH' ? normalized.verdict : ''),
        ...(response?.confidence === undefined || response.confidence === null ? {} : { confidence: Number(response.confidence) }),
        ...(grouped ? { batch: !!grouped.batched } : {}),
      };
      framesExamined.push(row);
    }
    const matches = framesExamined.filter(frame => frame.verdict === 'MATCH').length;
    const confidence = framesExamined.length ? matches / framesExamined.length : 0;
    const observed = new Set(framesExamined.map(frame => frame.verdict));
    const hasHuman = observed.has('HUMAN_REVIEW') || observed.has('UNCERTAIN') || observed.has('INVALID');
    const hasPartial = observed.has('PARTIAL');
    const hasOffTopic = observed.has('NO_MATCH');
    // Do not let one anomalous sample veto an otherwise relevant sequence;
    // mixed evidence is explicitly routed to review, never labeled conforming.
    if (hasHuman || hasPartial || hasOffTopic) {
      const verdict = hasHuman ? 'HUMAN_REVIEW'
        : (matches > 0 && hasOffTopic) || hasPartial ? 'PARTIAL'
          : 'NO_MATCH';
      const reason = verdict === 'NO_MATCH' ? 'média réellement hors sujet sur les images échantillonnées'
        : verdict === 'PARTIAL' ? 'séquence pertinente mais correspondance partielle; validation humaine requise'
          : 'incertitude visuelle ou contrôle humain requis';
      return { ok: false, reason, verdict, status: verdict === 'NO_MATCH' ? 'irrelevant'
        : verdict === 'PARTIAL' ? 'partial_match' : 'human_review', planIndex, confidence,
      needsHumanReview: verdict !== 'NO_MATCH', framesExamined };
    }
    if (confidence < Number(minimumConfidence)) {
      return { ok: false, reason: `cohérence multi-images insuffisante (${confidence.toFixed(2)} < ${minimumConfidence})`,
        verdict: 'UNCERTAIN', status: 'uncertain', planIndex, confidence, needsHumanReview: true, framesExamined };
    }
    if (!sourceOut) { sourceIn = 0; sourceOut = info.isImage ? 0 : Math.min(Number(info.duration) || Number(seconds) || 0, Number(seconds) || Number(info.duration) || 0); }
    const fileSha256 = qc.hash(asset.file);
    const category = classifyMedia(asset, info);
    const used = Math.max(0, Number(seconds) || 0);
    const durationUsed = info && info.isImage ? used : Math.min(used, Math.max(0, Number(info && info.duration) || used));
    const qualityAssessment = { width: Number(info.width) || null, height: Number(info.height) || null,
      mediaDuration: Number(info.duration) || null, sourceIn, sourceOut, requestedSeconds: used, secondsUsed: durationUsed,
      isStill: !!info.isImage, samplesExamined: framesExamined.length };
    const actualProvider = offline ? 'offline-fixture' : (framesExamined[0]?.provider || provider || 'auto');
    const actualModel = offline ? 'offline-fixture' : (framesExamined[0]?.model || model || 'auto');
    const verifiedAsset = {
      ...asset, sourceIn, sourceOut, mediaCategory: category,
      evidenceClass: ['map', 'graphic', 'infographic', 'explanatory_animation'].includes(category)
        ? 'illustrative-not-event-evidence' : category === 'generated_illustration' ? 'generated-not-evidence' : 'real-media',
      sha256: fileSha256, qualityAssessment,
      visualVerification: {
        verdict: 'MATCH', status: 'conforming', mode: offline ? 'fixture' : actualProvider,
        provider: actualProvider, model: actualModel, visionIdentity: `${actualProvider}:${actualModel}`,
        narrationSha256: sha(text), fileSha256, visualPlanSha256: visualPlanHash(visualPlan, sourceIn, sourceOut),
        sourceIn, sourceOut, confidence, minimumConfidence: Number(minimumConfidence),
        checkedAt: new Date().toISOString(), framesExamined,
      },
      secondsUsed: durationUsed,
    };
    return {
      ok: true, verdict: 'MATCH', planIndex, asset: verifiedAsset, confidence, framesExamined,
      credit: {
        plan: planIndex + 1, narration: text,
        url: asset.url, pageUrl: asset.pageUrl || asset.sourcePage,
        author: asset.author, license: asset.license, licenseUrl: asset.licenseUrl || '',
        secondsUsed: durationUsed, sourceIn, sourceOut,
        provider: asset.provider, title: asset.title || '', mediaCategory: category,
        visualVerdict: 'MATCH', visualProvider: actualProvider, visualModel: actualModel,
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

async function acquireForNarration({ narration, topic = '', visualPlan = null, format = 'vertical', seconds = 5, offline = false,
  fixtures = [], model = 'auto', provider = 'auto', adapters = {}, planIndex = 0, exclude = new Set(), allowStill = false,
  candidateLimit = 6, minimumConfidence = 1, evidenceDir = '', directionPlanner, useReasoning = true } = {}) {
  const text = String(narration || '').trim();
  if (!text) throw new Error('MEDIA_NARRATION_REQUIRED');
  const direction = visualPlan || await visualSearchPlanWithModel(text, topic,
    { planner: directionPlanner, enabled: !offline && useReasoning });
  let candidates;
  if (offline) {
    candidates = (fixtures || []).filter(item => item.narration === text).map(item => item.asset);
  } else {
    const media = adapters.media || require('./media');
    const search = adapters.search || ((n, opts) => media.search(n, opts));
    const alternatives = [...new Set(direction.searchQueries)].slice(0, 8);
    const byId = new Map();
    for (const query of alternatives) {
      const found = await search(query, { format, wantVideo: true, limit: 24, visualPlan: direction,
        providers: adapters.providers || ['pexels', 'pixabay', 'wikimediaVideo', 'archive', 'wikimedia'] });
      for (const candidate of found || []) {
        const key = candidate.id || candidate.url || candidate.file;
        if (key && !byId.has(key)) byId.set(key, { ...candidate, _visualSearchQuery: query });
      }
    }
    candidates = [...byId.values()];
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
      const checked = await verifyAsset({ narration: text, asset: local, seconds, model, provider, visualPlan: direction,
        verifier: adapters.verify || verifyWithVision, extract: adapters.extract || extractFrame,
        offline, fixtures, planIndex, minimumConfidence, evidenceDir });
      if (checked.ok) {
        const rank = (checked.asset.mediaCategory === 'documentary_video' ? 300
          : checked.asset.mediaCategory === 'archival_video' ? 250 : 100)
          + (Number(candidate._rel) || 0) * 20 + (Number(candidate._score) || 0) * 0.1
          + Math.min(20, Number(local.info && local.info.duration) || 0);
        accepted.push({ asset: checked.asset, credit: checked.credit, rank, candidateId: id || '' });
        audit.push({ candidate: id || '', provider: candidate.provider || '', query: candidate._visualSearchQuery || '',
          reason: 'MATCH', verdict: 'MATCH', category: checked.asset.mediaCategory,
          confidence: checked.confidence, framesExamined: checked.framesExamined });
      } else {
        audit.push({ candidate: id || '', provider: candidate.provider || '', query: candidate._visualSearchQuery || '',
          reason: checked.reason, verdict: checked.verdict || null, status: checked.status || '',
          confidence: checked.confidence, needsHumanReview: !!checked.needsHumanReview,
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
    return { asset: chosen.asset, credit: chosen.credit, audit, rank: chosen.rank, visualPlan: direction };
  }
  return { asset: null, credit: null, audit, visualPlan: direction, reason: 'aucun média réel vérifié' };
}

function visualPlanHash(plan, sourceIn, sourceOut) {
  const semanticPlan = plan ? {
    planner: plan.planner || '', model: plan.model || '', narration: plan.narration || '',
    subjectType: plan.subjectType || '', primarySubject: plan.primarySubject || '',
    entities: plan.entities || [], locations: plan.locations || [], action: plan.action || '',
    geography: plan.geography || '', temporalContext: plan.temporalContext || '',
    sequenceType: plan.sequenceType || '', mustHave: plan.mustHave || [],
    sequences: plan.sequences || [], searchQueries: plan.searchQueries || [],
  } : null;
  return sha(JSON.stringify({ plan: semanticPlan, sourceIn: Number(sourceIn) || 0, sourceOut: Number(sourceOut) || 0 }));
}

function proofIsCurrent(proof, narration, file, requestedModel = 'auto', requestedProvider = 'auto', visualPlan = null, sourceIn = 0, sourceOut = 0) {
  if (!proof || proof.verdict !== 'MATCH' || !proof.fileSha256 || !proof.narrationSha256 || !file || !fs.existsSync(file)) return false;
  if (proof.fileSha256 !== qc.hash(file) || proof.narrationSha256 !== sha(String(narration || '').trim())) return false;
  if (!proof.visualPlanSha256 || proof.visualPlanSha256 !== visualPlanHash(visualPlan, sourceIn, sourceOut)) return false;
  const requested = String(requestedModel || 'auto');
  const prefixed = /^(ollama|openrouter|groq):/.test(requested);
  if (requested !== 'auto' && prefixed && proof.visionIdentity !== requested) return false;
  if (requested !== 'auto' && !prefixed
    && !String(proof.model || '').toLowerCase().includes(requested.toLowerCase())) return false;
  if (requestedProvider && requestedProvider !== 'auto' && proof.provider !== requestedProvider) return false;
  return true;
}

function creditFromAsset(asset, narration, plan, seconds) {
  return { plan, narration, url: asset.url || '', pageUrl: asset.pageUrl || asset.sourcePage || '',
    author: asset.author || '', license: asset.license || '', licenseUrl: asset.licenseUrl || '',
    secondsUsed: Number(asset.secondsUsed) || Number(seconds) || 0,
    sourceIn: Number(asset.sourceIn) || 0, sourceOut: Number(asset.sourceOut) || 0,
    provider: asset.provider || '',
    title: asset.title || '', mediaCategory: asset.mediaCategory || classifyMedia(asset),
    visualVerdict: 'MATCH', visualProvider: asset.visualVerification.provider || '',
    visualModel: asset.visualVerification.model || '', confidence: asset.visualVerification.confidence,
    framesExamined: asset.visualVerification.framesExamined || [] };
}

async function verifyStoryboard(shots, { topic = '', model = 'auto', provider = 'auto', offline = false, fixtures = [], verifier = verifyWithVision,
  extract = extractFrame, onResult = () => {}, acquireMissing = false, format = 'vertical', adapters = {}, evidenceDir = '', directionPlanner,
  useReasoning = true,
  allowStillFor = shot => !!(shot && (shot.allowStill || shot.visualIntent === 'photograph' || shot.mediaCategory === 'photograph')) } = {}) {
  const failures = [], credits = [], plans = [], hashes = new Set();
  if (!Array.isArray(shots) || shots.length === 0) {
    return { ok: false, checked: 0, accepted: 0, failures: [{ plan: 0, reason: 'storyboard vide: aucun plan à vérifier' }], credits };
  }
  for (const [i, shot] of shots.entries()) {
    const narration = String(shot && shot.narration || '').trim();
    const plan = Number.isInteger(shot && shot.index) ? shot.index + 1 : i + 1;
    if (!shot || !narration) { failures.push({ plan, reason: 'narration absente' }); continue; }
    const direction = await visualSearchPlanWithModel(narration, topic,
      { planner: directionPlanner, enabled: !offline && useReasoning, cachedPlan: shot.visualSearchPlan });
    shot.visualSearchPlan = direction;
    const existingProof = shot.asset && shot.asset.visualVerification;
    let result;
    if (shot.asset && proofIsCurrent(existingProof, narration, shot.asset.file, model, provider, direction,
      Number(shot.asset.sourceIn) || 0, Number(shot.asset.sourceOut) || 0)) {
      result = { ok: true, asset: shot.asset,
        credit: shot.mediaCredit || creditFromAsset(shot.asset, narration, plan, shot.duration),
        confidence: existingProof.confidence, framesExamined: existingProof.framesExamined || [], reusedProof: true };
    } else {
      if (shot.asset) { delete shot.visualVerification; delete shot.mediaCredit; delete shot.asset.visualVerification; }
      result = shot.asset ? await verifyAsset({ narration, asset: shot.asset, seconds: Number(shot.duration) || 0,
        model, provider, visualPlan: direction, offline, fixtures, verifier, extract, planIndex: plan - 1, evidenceDir })
        : { ok: false, reason: 'aucun média candidat', verdict: 'NO_MEDIA' };
    }
    const currentCategory = shot.asset ? classifyMedia(shot.asset, shot.asset.info || {}) : '';
    if (result.ok && currentCategory === 'photograph' && !allowStillFor(shot)) {
      result = { ok: false, reason: 'image fixe sans intention éditoriale explicite', verdict: 'NO_MATCH' };
    }
    if (result.ok && currentCategory === 'generated_illustration') {
      result = { ok: false, reason: 'illustration générée interdite comme preuve visuelle', verdict: 'NO_MATCH' };
    }
    let acquisition = null;
    if (!result.ok && acquireMissing && !offline) {
      acquisition = await acquireForNarration({ narration, topic, visualPlan: direction, format, seconds: Number(shot.duration) || 5,
        model, provider, adapters, planIndex: plan - 1, exclude: hashes,
        allowStill: !!allowStillFor(shot), minimumConfidence: 1, evidenceDir });
      if (acquisition.asset) {
        result = { ok: true, asset: acquisition.asset, credit: acquisition.credit,
          confidence: acquisition.asset.visualVerification.confidence,
          framesExamined: acquisition.asset.visualVerification.framesExamined };
      } else {
        const reviewCandidate = (acquisition.audit || []).find(item => item.needsHumanReview);
        result = { ok: false, reason: reviewCandidate
          ? `candidat partiellement correspondant à examiner : ${reviewCandidate.reason}`
          : acquisition.reason || 'aucun média réel vérifié',
        verdict: reviewCandidate ? 'HUMAN_REVIEW' : 'NO_MEDIA',
        status: reviewCandidate ? 'human_review' : 'missing', needsHumanReview: !!reviewCandidate,
        framesExamined: reviewCandidate && reviewCandidate.framesExamined || [] };
      }
    }
    if (!result.ok) {
      const statusByVerdict = { NO_MEDIA: 'missing', NO_MATCH: 'irrelevant', PARTIAL: 'partial_match',
        UNCERTAIN: 'uncertain', HUMAN_REVIEW: 'human_review', INVALID: 'human_review', ERROR: 'verification_error' };
      const failure = { plan, narration, visualDirection: direction, provider: shot.asset && shot.asset.provider || '',
        title: shot.asset && shot.asset.title || '', reason: result.reason, verdict: result.verdict || null,
        status: result.status || statusByVerdict[result.verdict] || 'uncertain', confidence: result.confidence,
        needsHumanReview: !!result.needsHumanReview || ['PARTIAL', 'UNCERTAIN', 'HUMAN_REVIEW', 'INVALID'].includes(result.verdict),
        framesExamined: result.framesExamined || [],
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
    plans.push({ plan, narration, visualDirection: direction, media: { file: result.asset.file, url: result.asset.url, pageUrl: result.asset.pageUrl,
      title: result.asset.title || '', category: result.asset.mediaCategory || classifyMedia(result.asset) },
      sourceRange: { sourceIn: Number(result.asset.sourceIn) || 0, sourceOut: Number(result.asset.sourceOut) || 0 },
      evidenceClass: result.asset.evidenceClass || 'real-media', quality: result.asset.qualityAssessment || null,
      provider: result.asset.visualVerification && result.asset.visualVerification.provider || '',
      model: result.asset.visualVerification && result.asset.visualVerification.model || '',
      verdict: 'MATCH', status: 'conforming', confidence: result.asset.visualVerification && result.asset.visualVerification.confidence || 0,
      proofReused: !!result.reusedProof,
      framesExamined: result.asset.visualVerification && result.asset.visualVerification.framesExamined || [],
      rejectedCandidates: acquisition && acquisition.audit || [] });
    onResult({ plan, ok: true, verdict: 'MATCH' });
  }
  return { ok: failures.length === 0, checked: shots.length, accepted: credits.length, failures, credits, plans };
}

module.exports = {
  VERDICTS, normalizeVerdict, validProvenance, classifyMedia, extractFrame,
  verifyWithOllama, verifyWithVision, visualSearchPlan, visualSearchPlanWithModel,
  validateVisualDirection, visualDirectionInputHash, reusableVisualDirection, proofIsCurrent, loadOfflineFixtures, offlineVerdict,
  verifyAsset, acquireForNarration, verifyStoryboard,
};
