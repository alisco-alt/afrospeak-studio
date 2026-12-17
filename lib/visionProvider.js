'use strict';
/**
 * Provider-neutral image understanding for the strict media verifier.
 * No cloud inference is attempted unless VISION_ALLOW_CLOUD=1. OpenRouter
 * models are discovered from their live modality metadata and only zero-cost
 * endpoints are eligible by default. Groq model IDs are an explicit allowlist
 * of models whose official documentation confirms image input.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TIMEOUT_MS = Math.max(5000, Number(process.env.VISION_TIMEOUT_MS) || 120000);
const GROQ_VERIFIED_MODELS = new Set(['qwen/qwen3.8-27b']);
const VERDICTS = new Set(['MATCH', 'PARTIAL', 'NO_MATCH', 'UNCERTAIN', 'HUMAN_REVIEW']);
const REQUIRED_OPENROUTER_PRICES = ['prompt', 'completion', 'request'];
let catalogCache = { at: 0, entries: [] };
const providerCache = new Map();

function endpoint(envName, fallback) {
  return String(process.env[envName] || fallback).replace(/\/$/, '');
}
function imageData(framePath) {
  const buffer = fs.readFileSync(framePath);
  if (!buffer.length || buffer.length > 20 * 1024 * 1024) throw new Error('Image vision vide ou > 20 Mo');
  const ext = framePath.toLowerCase().split('.').pop();
  const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
  return { base64: buffer.toString('base64'), dataUrl: `data:${mime};base64,${buffer.toString('base64')}` };
}
async function fetchJson(url, options = {}, timeout = TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const text = await response.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch (_) { data = {}; }
    if (!response.ok) {
      const message = String(data.error?.message || data.error || text).slice(0, 300);
      const error = new Error(`HTTP ${response.status}: ${message}`);
      error.status = response.status;
      if ([400, 413, 415, 422].includes(response.status)
          && /(?:multiple|more than one|array|batch).{0,40}images?|images?.{0,40}(?:multiple|unsupported|not supported|array|batch)/i.test(message)) {
        error.code = 'MULTI_IMAGE_UNSUPPORTED';
      }
      throw error;
    }
    return data;
  } finally { clearTimeout(timer); }
}
function headerAuth(key) { return { authorization: `Bearer ${key}`, 'content-type': 'application/json' }; }
function configuredKey(envName, configName) {
  if (process.env[envName]) return process.env[envName];
  try { return require('./config').keys()[configName] || ''; } catch (_) { return ''; }
}

async function ollamaModels() {
  const host = endpoint('OLLAMA_HOST', 'http://127.0.0.1:11434');
  const data = await fetchJson(`${host}/api/tags`, {}, 4000);
  return { host, models: Array.isArray(data.models) ? data.models : [] };
}
async function getOllamaCandidate(requested) {
  const { host, models } = await ollamaModels();
  const selected = requested && requested !== 'auto' ? requested : (process.env.OLLAMA_VISION_MODEL || 'qwen2.5vl:7b');
  const row = models.find(item => item.name === selected || item.model === selected);
  if (!row) throw new Error(`Ollama vision model « ${selected} » absent; disponible: ${models.map(x => x.name).slice(0, 12).join(', ') || 'aucun'}`);
  const details = await fetchJson(`${host}/api/show`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: row.name || selected }) }, 8000);
  if (!Array.isArray(details.capabilities) || !details.capabilities.includes('vision')) {
    throw new Error(`Ollama modèle « ${selected} » non certifié image (capabilities ne contient pas vision)`);
  }
  return { provider: 'ollama', model: row.name || selected, host };
}
function isZeroPrice(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value === 0;
  if (typeof value === 'string') return /^0(?:\.0+)?$/.test(value.trim());
  return false;
}
function hasAvailableEndpoint(model) {
  // The catalogue request is endpoint-filtered. If endpoint metadata is also
  // returned, honor it and fail closed on an explicit empty list.
  const entries = model && model.endpoints;
  if (Array.isArray(entries)) return entries.length > 0;
  if (entries && Array.isArray(entries.data)) return entries.data.length > 0;
  if (entries === null || entries === false) return false;
  return true;
}
function overrideChargeFieldsAreZero(value, key = '') {
  if (key === 'overrides') return overridesAreZero(value, []);
  const chargeKey = /(?:price|cost|prompt|completion|request|cache|image|audio|video|token|web_search)/i.test(key)
    && !/(?:modalities|modality|input_type|output_type)/i.test(key);
  if (key === 'pricing') return value && typeof value === 'object'
    && Object.entries(value).every(([childKey, child]) => overrideChargeFieldsAreZero(child, childKey));
  if (value && typeof value === 'object') {
    if (Array.isArray(value)) return chargeKey
      ? value.length > 0 && value.every(isZeroPrice)
      : value.every(item => item && typeof item === 'object' ? overrideChargeFieldsAreZero(item) : true);
    return Object.entries(value).every(([childKey, child]) => overrideChargeFieldsAreZero(child, childKey));
  }
  return !chargeKey || isZeroPrice(value);
}
function overrideIsZero(override, modalities) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) return false;
  const price = override.pricing && typeof override.pricing === 'object' ? override.pricing : override;
  const overrideModalities = Array.isArray(override.input_modalities) ? override.input_modalities : modalities;
  const required = [...REQUIRED_OPENROUTER_PRICES, ...(overrideModalities.includes('image') ? ['image'] : [])];
  if (!required.every(key => Object.prototype.hasOwnProperty.call(price, key) && isZeroPrice(price[key]))) return false;
  const priceKeys = Object.keys(price).filter(key => key !== 'overrides' && !['input_modalities', 'output_modalities', 'provider_name', 'name'].includes(key));
  if (!priceKeys.length || priceKeys.some(key => !isZeroPrice(price[key]))) return false;
  if (!overrideChargeFieldsAreZero(override)) return false;
  if (price.overrides !== undefined && !overridesAreZero(price.overrides, overrideModalities)) return false;
  return true;
}
function overridesAreZero(overrides, modalities) {
  if (Array.isArray(overrides)) return overrides.every(item => overrideIsZero(item, modalities));
  if (overrides && typeof overrides === 'object') {
    const rows = Object.values(overrides);
    return rows.every(item => overrideIsZero(item, modalities));
  }
  return false;
}
function zeroCost(model) {
  const price = model && model.pricing;
  const architecture = model && model.architecture;
  if (!price || typeof price !== 'object' || Array.isArray(price)
      || !architecture || !Array.isArray(architecture.input_modalities)
      || !Array.isArray(architecture.output_modalities)) return false;
  const inputs = architecture.input_modalities;
  const outputs = architecture.output_modalities;
  if (!inputs.includes('image') || !outputs.includes('text')) return false;
  const required = [...REQUIRED_OPENROUTER_PRICES, 'image'];
  if (!required.every(key => Object.prototype.hasOwnProperty.call(price, key) && isZeroPrice(price[key]))) return false;
  // Every declared charge is checked, not only the familiar token fields.
  // Unknown/null/positive price components fail closed; overrides are checked
  // independently so conditional endpoint rates cannot hide behind a free base.
  for (const [key, value] of Object.entries(price)) {
    if (key === 'overrides') continue;
    if (!isZeroPrice(value)) return false;
  }
  if (price.overrides !== undefined && !overridesAreZero(price.overrides, inputs)) return false;
  return hasAvailableEndpoint(model);
}
async function openRouterCatalog(key) {
  if (Date.now() - catalogCache.at < 5 * 60_000) return catalogCache.entries;
  const url = endpoint('OPENROUTER_BASE_URL', 'https://openrouter.ai/api/v1');
  const query = new URLSearchParams({ input_modalities: 'image', output_modalities: 'text', endpoints: '/api/v1/responses' });
  const data = await fetchJson(`${url}/models?${query}`, { headers: headerAuth(key) });
  catalogCache = { at: Date.now(), entries: Array.isArray(data.data) ? data.data : [] };
  return catalogCache.entries;
}
async function openRouterEndpointIsFreeAndAvailable(model, key) {
  const base = endpoint('OPENROUTER_BASE_URL', 'https://openrouter.ai/api/v1');
  const id = String(model.id || '').split('/').map(encodeURIComponent).join('/');
  const data = await fetchJson(`${base}/models/${id}/endpoints`, { headers: headerAuth(key) });
  const endpoints = Array.isArray(data.data?.endpoints) ? data.data.endpoints
    : Array.isArray(data.endpoints) ? data.endpoints : Array.isArray(data.data) ? data.data : [];
  const active = endpoints.filter(row => row && row.is_available !== false && row.status !== 'disabled');
  if (!active.length) return false;
  // Routing can choose any advertised provider endpoint. Require every one to
  // demonstrate zero price; otherwise this adapter cannot guarantee no charge.
  return active.every(row => row.pricing && zeroCost({ ...model, pricing: row.pricing, endpoints: [row] }));
}
async function getOpenRouterCandidate(requested) {
  if (process.env.VISION_ALLOW_CLOUD !== '1') throw new Error('cloud désactivé (définir VISION_ALLOW_CLOUD=1 après vérification du coût/compte)');
  const key = configuredKey('OPENROUTER_API_KEY', 'openrouter');
  if (!key) throw new Error('OPENROUTER_API_KEY absent');
  const models = await openRouterCatalog(key);
  const eligible = models.filter(item => zeroCost(item));
  const wanted = requested && requested.startsWith('openrouter:')
    ? requested.slice('openrouter:'.length) : process.env.OPENROUTER_VISION_MODEL || '';
  let candidates = eligible;
  if (wanted) {
    const id = wanted.replace(/^openrouter:/, '');
    candidates = eligible.filter(item => item.id === id);
    if (!candidates.length) throw new Error(`OpenRouter « ${id} » n'est pas listé compatible image + sortie texte à coût nul`);
  }
  const preference = item => {
    const modalities = item.architecture?.input_modalities || [];
    const context = Number(item.context_length) || 0;
    return (/:free$/i.test(item.id) ? 100 : 0)
      + (modalities.includes('image') ? 20 : 0)
      + (Array.isArray(item.endpoints) && item.endpoints.length ? 10 : 0)
      + Math.min(10, Math.floor(context / 32768));
  };
  const ranked = [...candidates].sort((a, b) => preference(b) - preference(a)
    || String(a.id || '').localeCompare(String(b.id || '')));
  const errors = [];
  for (const candidate of ranked.slice(0, 5)) {
    try {
      if (!await openRouterEndpointIsFreeAndAvailable(candidate, key)) {
        errors.push(`${candidate.id}: aucun endpoint effectivement disponible et gratuit`); continue;
      }
      return { provider: 'openrouter', model: candidate.id, key };
    } catch (error) { errors.push(`${candidate.id}: ${error.message}`); }
  }
  throw new Error(`OpenRouter: aucun endpoint effectivement disponible dont tous les tarifs sont démontrés nuls${errors.length ? ` (${errors.join(' | ')})` : ''}`);
}
async function groqModels(key) {
  const url = endpoint('GROQ_BASE_URL', 'https://api.groq.com/openai/v1');
  const data = await fetchJson(`${url}/models`, { headers: headerAuth(key) });
  return Array.isArray(data.data) ? data.data : [];
}
function groqSpendConfig() {
  const cap = Number(process.env.VISION_CLOUD_MAX_SPEND_USD);
  const perCall = Number(process.env.VISION_CLOUD_MAX_COST_PER_CALL_USD);
  if (!Number.isFinite(cap) || cap <= 0 || !Number.isFinite(perCall) || perCall <= 0 || perCall > cap) {
    throw new Error('Groq bloqué: configurer VISION_CLOUD_MAX_SPEND_USD et une estimation supérieure VISION_CLOUD_MAX_COST_PER_CALL_USD après vérification du tarif');
  }
  return { cap, perCall };
}
function groqSpendReservation() {
  const { cap, perCall } = groqSpendConfig();
  const file = process.env.VISION_CLOUD_SPEND_FILE || path.join(__dirname, '..', 'data', 'vision-cloud-spend.json');
  const dir = path.dirname(file);
  const day = new Date().toISOString().slice(0, 10);
  fs.mkdirSync(dir, { recursive: true });
  const lock = `${file}.lock`;
  let lockFd;
  try { lockFd = fs.openSync(lock, 'wx', 0o600); }
  catch (_) { throw new Error('Groq bloqué: impossible de verrouiller le registre de dépense'); }
  try {
    let state = { day, reservedUsd: 0 };
    if (fs.existsSync(file)) {
      try { state = JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch (_) { throw new Error('Groq bloqué: registre de dépense illisible'); }
      if (state.day !== day) state = { day, reservedUsd: 0 };
    }
    const reservedUsd = Number(state.reservedUsd) || 0;
    if (reservedUsd + perCall > cap + 1e-9) {
      throw new Error(`Plafond vision cloud journalier atteint (${reservedUsd.toFixed(4)} / ${cap.toFixed(4)} USD réservés)`);
    }
    const next = { day, reservedUsd: +(reservedUsd + perCall).toFixed(6), capUsd: cap, reservationPerCallUsd: perCall };
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(next, null, 2), { mode: 0o600 });
    fs.renameSync(temp, file);
    return perCall;
  } finally {
    try { fs.closeSync(lockFd); } catch (_) {}
    try { fs.unlinkSync(lock); } catch (_) {}
  }
}
async function getGroqCandidate(requested) {
  if (process.env.VISION_ALLOW_CLOUD !== '1') throw new Error('cloud désactivé (définir VISION_ALLOW_CLOUD=1 après vérification du coût/compte)');
  // Refuse avant même de lire le catalogue si l'utilisateur n'a pas fourni un plafond.
  groqSpendConfig();
  const key = configuredKey('GROQ_API_KEY', 'groq');
  if (!key) throw new Error('GROQ_API_KEY absent');
  const models = await groqModels(key);
  const wanted = (requested && requested.startsWith('groq:') ? requested.slice('groq:'.length)
    : process.env.GROQ_VISION_MODEL || 'qwen/qwen3.8-27b');
  if (!GROQ_VERIFIED_MODELS.has(wanted)) throw new Error(`Groq modèle « ${wanted} » absent de la liste de compatibilité vision vérifiée`);
  if (!models.some(item => item.id === wanted)) throw new Error(`Groq modèle vision « ${wanted} » indisponible pour cette clé`);
  return { provider: 'groq', model: wanted, key };
}

async function selectVision({ provider, model } = {}) {
  const requestedProvider = !provider || provider === 'auto' ? (process.env.VISION_PROVIDER || 'auto') : provider;
  const requestedModel = !model || model === 'auto' ? (process.env.VISION_MODEL || 'auto') : model;
  const prefix = /^(ollama|openrouter|groq):/.exec(requestedModel);
  const order = requestedProvider === 'auto'
    ? (prefix ? [prefix[1]] : ['ollama', 'openrouter', 'groq']) : [requestedProvider];
  const activeKey = configuredKey('OPENROUTER_API_KEY', 'openrouter') || configuredKey('GROQ_API_KEY', 'groq');
  const keyFingerprint = activeKey ? crypto.createHash('sha256').update(activeKey).digest('hex').slice(0, 12) : 'none';
  const cacheKey = `${requestedProvider}|${requestedModel}|${process.env.VISION_ALLOW_CLOUD || ''}|${keyFingerprint}`;
  const cached = providerCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.value;
  const errors = [];
  for (const name of order) {
    try {
      const selected = name === 'ollama' ? await getOllamaCandidate(prefix ? requestedModel.slice(prefix[0].length) : requestedModel)
        : name === 'openrouter' ? await getOpenRouterCandidate(requestedModel)
          : name === 'groq' ? await getGroqCandidate(requestedModel)
            : (() => { throw new Error(`fournisseur vision inconnu « ${name} »`); })();
      providerCache.set(cacheKey, { value: selected, expires: Date.now() + 120_000 });
      return selected;
    } catch (error) { errors.push(`${name}: ${error.message}`); }
  }
  throw new Error(`Aucun moteur de vision fonctionnel. ${errors.join(' | ')}`);
}

function promptFor(narration, visualPlan) {
  const context = visualPlan ? `\nFiche de direction visuelle: ${JSON.stringify(visualPlan)}` : '';
  return `Tu contrôles un plan vidéo documentaire. Compare uniquement les éléments visibles de cette image à la narration et à la fiche de direction visuelle. Ignore le nom du fichier, son titre et sa source. Ne présume pas qu'une image d'illustration prouve un événement réel.\nNarration: ${narration}${context}\nRéponds par UN seul token parmi MATCH (correspondance directe), PARTIAL (sujet pertinent mais action/lieu/contexte seulement partiellement visible), NO_MATCH (hors sujet), UNCERTAIN (image illisible ou preuve insuffisante), HUMAN_REVIEW (identité, date ou événement exige une validation humaine).`;
}
async function verifyFrame({ narration, framePath, provider, model, visualPlan } = {}) {
  const selected = await selectVision({ provider, model });
  if (selected.provider === 'groq') groqSpendReservation();
  const image = imageData(framePath);
  const prompt = promptFor(narration, visualPlan);
  let content;
  if (selected.provider === 'ollama') {
    const data = await fetchJson(`${selected.host}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: selected.model, stream: false, messages: [{ role: 'user', content: prompt, images: [image.base64] }],
        options: { temperature: 0, num_predict: 16 } }) });
    content = data.message?.content;
  } else if (selected.provider === 'groq') {
    const base = endpoint('GROQ_BASE_URL', 'https://api.groq.com/openai/v1');
    const data = await fetchJson(`${base}/chat/completions`, { method: 'POST', headers: headerAuth(selected.key),
      body: JSON.stringify({ model: selected.model, temperature: 0, max_tokens: 24,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: image.dataUrl } }] }] }) });
    content = data.choices?.[0]?.message?.content;
  } else {
    const base = endpoint('OPENROUTER_BASE_URL', 'https://openrouter.ai/api/v1');
    const data = await fetchJson(`${base}/responses`, { method: 'POST', headers: headerAuth(selected.key),
      body: JSON.stringify({ model: selected.model, input: [{ role: 'user', content: [
        { type: 'input_text', text: prompt }, { type: 'input_image', image_url: image.dataUrl, detail: 'high' },
      ] }] }) });
    content = data.output_text || (data.output || []).flatMap(item => item.content || []).filter(item => item.type === 'output_text').map(item => item.text).join(' ');
  }
  return { content, provider: selected.provider, model: selected.model };
}

function batchPrompt(narration, visualPlan, count) {
  const context = visualPlan ? `\nDirection visuelle: ${JSON.stringify(visualPlan)}` : '';
  return `Évalue séparément les ${count} images jointes, dans leur ordre d’apparition (IMAGE_1 à IMAGE_${count}).\nNarration: ${narration}${context}\nPour CHAQUE image, retourne exactement un objet dans results, avec index (1 à ${count}), verdict (MATCH, PARTIAL, NO_MATCH, UNCERTAIN ou HUMAN_REVIEW), reason (justification visible, non spéculative) et confidence facultatif entre 0 et 1. N'évalue pas la vidéo globalement. N'omets ni ne fusionne aucun index. Réponse exclusivement JSON: {"results":[{"index":1,"verdict":"...","reason":"...","confidence":0.0}]}`;
}
function parseBatch(content, count) {
  let data;
  try { data = JSON.parse(String(content || '').trim()); }
  catch (_) { throw new Error('Réponse vision groupée invalide: JSON strict attendu'); }
  if (!data || !Array.isArray(data.results) || data.results.length !== count) {
    throw new Error(`Réponse vision groupée incomplète: ${count} verdicts indexés attendus`);
  }
  const seen = new Set();
  const results = data.results.map(row => {
    const index = row && row.index;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 1 || index > count || seen.has(index)) {
      throw new Error('Réponse vision groupée ambiguë: index absent, dupliqué ou hors plage');
    }
    if (!VERDICTS.has(row.verdict) || typeof row.reason !== 'string' || !row.reason.trim()) {
      throw new Error(`Réponse vision groupée invalide pour l’image ${index}`);
    }
    if (row.confidence !== undefined && row.confidence !== null && (!Number.isFinite(row.confidence)
        || row.confidence < 0 || row.confidence > 1)) {
      throw new Error(`Confiance hors plage pour l’image ${index}`);
    }
    seen.add(index);
    return { index, verdict: row.verdict, reason: row.reason.trim(),
      ...(row.confidence === undefined || row.confidence === null ? {} : { confidence: row.confidence }) };
  }).sort((a, b) => a.index - b.index);
  if (seen.size !== count) throw new Error('Réponse vision groupée incomplète: index manquant');
  return results;
}
async function verifyFrames({ narration, frames, provider, model, visualPlan } = {}) {
  if (!Array.isArray(frames) || frames.length !== 4 || frames.some((frame, index) => !frame
      || frame.index !== index + 1 || !frame.framePath)) {
    throw new Error('La vérification groupée exige exactement quatre frames indexées');
  }
  if (new Set(frames.map(frame => path.resolve(frame.framePath))).size !== 4) {
    throw new Error('La vérification groupée refuse les chemins d’image dupliqués');
  }
  let selected = await selectVision({ provider, model });
  const images = frames.map(frame => imageData(frame.framePath));
  const prompt = batchPrompt(String(narration || ''), visualPlan, frames.length);
  const sendBatch = async () => {
    if (selected.provider === 'groq') groqSpendReservation();
    let content;
    if (selected.provider === 'ollama') {
      const data = await fetchJson(`${selected.host}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: selected.model, stream: false, format: 'json',
          messages: [{ role: 'user', content: prompt, images: images.map(image => image.base64) }],
          options: { temperature: 0, num_predict: 512 } }) });
      content = data.message?.content;
    } else if (selected.provider === 'groq') {
      const base = endpoint('GROQ_BASE_URL', 'https://api.groq.com/openai/v1');
      const contentParts = [{ type: 'text', text: prompt }];
      images.forEach((image, i) => contentParts.push({ type: 'text', text: `IMAGE_${i + 1}` },
        { type: 'image_url', image_url: { url: image.dataUrl } }));
      const data = await fetchJson(`${base}/chat/completions`, { method: 'POST', headers: headerAuth(selected.key),
        body: JSON.stringify({ model: selected.model, temperature: 0, max_tokens: 700,
          response_format: { type: 'json_object' }, messages: [{ role: 'user', content: contentParts }] }) });
      content = data.choices?.[0]?.message?.content;
    } else {
      const base = endpoint('OPENROUTER_BASE_URL', 'https://openrouter.ai/api/v1');
      const contentParts = [{ type: 'input_text', text: prompt }];
      images.forEach((image, i) => contentParts.push({ type: 'input_text', text: `IMAGE_${i + 1}` },
        { type: 'input_image', image_url: image.dataUrl, detail: 'high' }));
      const schema = { type: 'object', additionalProperties: false, required: ['results'], properties: {
        results: { type: 'array', minItems: 4, maxItems: 4, items: { type: 'object', additionalProperties: false,
          required: ['index', 'verdict', 'reason', 'confidence'], properties: {
            index: { type: 'integer', enum: [1, 2, 3, 4] },
            verdict: { type: 'string', enum: [...VERDICTS] }, reason: { type: 'string' },
            confidence: { type: ['number', 'null'], minimum: 0, maximum: 1 },
          } } },
      } };
      const data = await fetchJson(`${base}/responses`, { method: 'POST', headers: headerAuth(selected.key),
        body: JSON.stringify({ model: selected.model, input: [{ role: 'user', content: contentParts }],
          text: { format: { type: 'json_schema', name: 'frame_verdicts', strict: true, schema } } }) });
      content = data.output_text || (data.output || []).flatMap(item => item.content || [])
        .filter(item => item.type === 'output_text').map(item => item.text).join(' ');
    }
    return parseBatch(content, frames.length);
  };
  try {
    const results = await sendBatch();
    return { results, provider: selected.provider, model: selected.model, batched: true };
  } catch (error) {
    if (error.code !== 'MULTI_IMAGE_UNSUPPORTED') throw error;
    // Explicit provider-level unsupported-multiple-image response only; never
    // turn an incomplete/ambiguous batch answer into synthetic per-image votes.
    const results = [];
    for (const [i, frame] of frames.entries()) {
      const individual = await verifyFrame({ narration, framePath: frame.framePath, provider: selected.provider,
        model: selected.model, visualPlan });
      const verdict = String(individual.content || '').trim();
      if (!VERDICTS.has(verdict)) throw new Error(`Verdict individuel de secours invalide pour l’image ${i + 1}`);
      results.push({ index: i + 1, verdict,
        reason: `vérification individuelle de secours, image ${i + 1}`, content: individual.content });
    }
    return { results, provider: selected.provider, model: selected.model, batched: false, fallbackReason: error.message };
  }
}

async function diagnose() {
  const available = [];
  const failures = [];
  for (const provider of ['ollama', 'openrouter', 'groq']) {
    try {
      const selected = await selectVision({ provider, model: 'auto' });
      available.push({ provider, model: selected.model, ready: true,
        costPolicy: provider === 'ollama' || provider === 'openrouter' ? 'local/free-only' : 'cloud; explicit VISION_ALLOW_CLOUD opt-in' });
    } catch (error) { failures.push({ provider, ready: false, reason: error.message }); }
  }
  return { available, failures, ready: available.length > 0 };
}

module.exports = { selectVision, verifyFrame, verifyFrames, diagnose, promptFor, imageData, zeroCost, isZeroPrice, parseBatch,
  openRouterEndpointIsFreeAndAvailable,
  _resetCatalogCache() { catalogCache = { at: 0, entries: [] }; providerCache.clear(); } };
