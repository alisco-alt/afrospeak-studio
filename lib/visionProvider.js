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
const FREE_VISION_NAMES = /(?:qwen.*vl|gemma[-.]?3|llama.*vision|llava|pixtral|mistral.*small.*3\.1)/i;
const GROQ_VERIFIED_MODELS = new Set(['qwen/qwen3.8-27b']);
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
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${String(data.error?.message || data.error || text).slice(0, 300)}`);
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
function zeroCost(model) {
  const price = model && model.pricing;
  if (!price || typeof price !== 'object' || Array.isArray(price)) return false;
  // OpenRouter's catalogue may omit image/request/cache surcharges. A model is
  // admitted only when every standard component is explicitly declared null,
  // and no additional priced component exists. Missing, 0, and "0" are not proof.
  const required = ['prompt', 'completion', 'image', 'request', 'input_cache_read', 'input_cache_write'];
  return required.every(key => Object.prototype.hasOwnProperty.call(price, key) && price[key] === null)
    && Object.values(price).every(value => value === null);
}
async function openRouterCatalog(key) {
  if (Date.now() - catalogCache.at < 5 * 60_000) return catalogCache.entries;
  const url = endpoint('OPENROUTER_BASE_URL', 'https://openrouter.ai/api/v1');
  const query = new URLSearchParams({ input_modalities: 'image', output_modalities: 'text', endpoints: '/api/v1/responses' });
  const data = await fetchJson(`${url}/models?${query}`, { headers: headerAuth(key) });
  catalogCache = { at: Date.now(), entries: Array.isArray(data.data) ? data.data : [] };
  return catalogCache.entries;
}
async function getOpenRouterCandidate(requested) {
  if (process.env.VISION_ALLOW_CLOUD !== '1') throw new Error('cloud désactivé (définir VISION_ALLOW_CLOUD=1 après vérification du coût/compte)');
  const key = configuredKey('OPENROUTER_API_KEY', 'openrouter');
  if (!key) throw new Error('OPENROUTER_API_KEY absent');
  const models = await openRouterCatalog(key);
  const eligible = models.filter(item => Array.isArray(item.architecture?.input_modalities)
    && item.architecture.input_modalities.includes('image')
    && Array.isArray(item.architecture?.output_modalities)
    && item.architecture.output_modalities.includes('text') && zeroCost(item));
  const wanted = requested && requested.startsWith('openrouter:')
    ? requested.slice('openrouter:'.length) : process.env.OPENROUTER_VISION_MODEL || '';
  if (wanted) {
    const id = wanted.replace(/^openrouter:/, '');
    const exact = eligible.find(item => item.id === id);
    if (!exact) throw new Error(`OpenRouter « ${id} » n'est pas listé compatible image + sortie texte à coût nul`);
    return { provider: 'openrouter', model: exact.id, key };
  }
  const selected = eligible.filter(item => FREE_VISION_NAMES.test(`${item.id} ${item.name || ''}`))
    .sort((a, b) => {
      const points = item => /qwen.*vl/i.test(item.id) ? 4 : /gemma.*3.*27b/i.test(item.id) ? 3
        : /llama.*vision/i.test(item.id) ? 2 : 1;
      return points(b) - points(a) || a.id.localeCompare(b.id);
    })[0];
  if (!selected) throw new Error('OpenRouter: aucun modèle image confirmé, gratuit et multimodal dans le catalogue accessible');
  return { provider: 'openrouter', model: selected.id, key };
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

module.exports = { selectVision, verifyFrame, diagnose, promptFor, imageData,
  _resetCatalogCache() { catalogCache = { at: 0, entries: [] }; providerCache.clear(); } };
