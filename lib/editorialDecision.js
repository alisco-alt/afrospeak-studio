'use strict';

const llm = require('./llm');

const FORMATS = new Set(['vertical', 'landscape']);
const SHORTS_MAX_MINUTES = 3;
const TECHNICAL_MAX_MINUTES = Math.max(3, Number(process.env.MAX_MINUTES) || 120);

function cleanMinutes(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0.5) return null;
  return Math.min(TECHNICAL_MAX_MINUTES, Math.round(n * 2) / 2);
}

/**
 * Resolve one editorial brief before it reaches research, screenplay,
 * visual planning, editing and rendering. Explicit user choices are facts,
 * not suggestions; only omitted preferences are delegated to the editor.
 */
async function decide({ topic, angle = '', sources = [], format = 'auto', minutes = null } = {}) {
  const explicitFormat = FORMATS.has(format);
  const rawMinutes = minutes == null ? null : Number(minutes);
  if (rawMinutes != null && Number.isFinite(rawMinutes) && rawMinutes > TECHNICAL_MAX_MINUTES) {
    throw Object.assign(new Error(`Durée supérieure à la limite technique de ${TECHNICAL_MAX_MINUTES} minutes.`), { code: 'DURATION_LIMIT' });
  }
  const explicitMinutes = cleanMinutes(minutes);
  if (minutes != null && explicitMinutes == null) {
    throw Object.assign(new Error('La durée doit être un nombre positif de minutes.'), { code: 'INVALID_DURATION' });
  }
  if (explicitFormat && format === 'vertical' && explicitMinutes != null && explicitMinutes > SHORTS_MAX_MINUTES) {
    throw Object.assign(new Error('Le format Shorts vertical est limité à 3 minutes. Choisissez le format horizontal pour une vidéo plus longue.'), { code: 'SHORTS_DURATION_LIMIT' });
  }

  const needsFormat = !explicitFormat;
  const needsMinutes = explicitMinutes == null;
  if (!needsFormat && !needsMinutes) {
    return {
      format, minutes: explicitMinutes, formatSource: 'user', durationSource: 'user',
      reason: 'Format et durée explicitement demandés par l’utilisateur.',
    };
  }

  let response = null;
  let llmFailure = '';
  try {
    const sourceContext = (Array.isArray(sources) ? sources : []).slice(0, 6).map((source, index) =>
      `[${index + 1}] ${String(source.title || '').slice(0, 180)} — ${String(source.publisher || source.source || '').slice(0, 80)}\n${String(source.text || source.summary || '').slice(0, 900)}`
    ).join('\n\n');
    const constraints = [
      'Un Short est obligatoirement vertical 9:16 et dure au maximum 3 minutes.',
      'Un documentaire ou récit long est horizontal 16:9; sa durée dépend de la matière et de la complexité, sans plafond éditorial artificiel.',
      explicitFormat ? `Le format imposé par l’utilisateur est ${format}; ne le modifie pas.` : 'Choisis vertical seulement pour un récit réellement court, sinon landscape.',
      explicitMinutes != null ? `La durée imposée par l’utilisateur est ${explicitMinutes} minutes; conserve-la.` : 'Estime la durée utile du sujet; ne vise pas une minute par défaut et ne crée aucun remplissage.',
      `Limite technique absolue du moteur : ${TECHNICAL_MAX_MINUTES} minutes.`,
    ].join('\n');
    const result = await llm.chatJSON([
      { role: 'system', content: 'Tu es le rédacteur en chef d’AfroSpeak Studio. Tu prends une décision éditoriale concrète, cohérente et honnête. Réponds uniquement en JSON valide.' },
      { role: 'user', content: `Sujet : ${String(topic || '').slice(0, 500)}\nAngle : ${String(angle || '').slice(0, 500)}\n\nSources recueillies (matière disponible, pas preuve automatique) :\n${sourceContext || '(aucune source exploitable)'}\n\nRègles impératives :\n${constraints}\n\nRetourne exactement {"format":"vertical|landscape","minutes":nombre,"reason":"justification courte"}.` },
    ], { temperature: 0.2, maxTokens: 400, essais: 2 });
    response = result.data;
    if ((needsFormat && !FORMATS.has(String(response && response.format || '')))
        || (needsMinutes && cleanMinutes(response && response.minutes) == null)) {
      throw new Error('Réponse de décision éditoriale incomplète ou invalide');
    }
  } catch (error) {
    llmFailure = String(error && error.message || error).slice(0, 180);
  }

  let chosenFormat = explicitFormat ? format : String(response && response.format || '');
  let chosenMinutes = explicitMinutes != null ? explicitMinutes : cleanMinutes(response && response.minutes);
  let reason = String(response && response.reason || '').slice(0, 240);
  let formatSource = explicitFormat ? 'user' : 'editor-in-chief';
  let durationSource = explicitMinutes != null ? 'user' : 'editor-in-chief';

  if (!FORMATS.has(chosenFormat)) chosenFormat = explicitMinutes != null && explicitMinutes <= SHORTS_MAX_MINUTES
    ? 'vertical' : 'landscape';
  if (!chosenMinutes) chosenMinutes = 6;
  if (chosenFormat === 'vertical' && chosenMinutes > SHORTS_MAX_MINUTES) {
    // The 9:16 Shorts rule outranks a malformed/inconsistent model response.
    chosenFormat = explicitFormat ? format : 'landscape';
    if (chosenFormat === 'vertical') {
      throw Object.assign(new Error('Un Short vertical ne peut pas dépasser 3 minutes.'), { code: 'SHORTS_DURATION_LIMIT' });
    }
    if (!reason) reason = 'Durée supérieure à 3 minutes : choix horizontal 16:9.';
  }
  if (!FORMATS.has(chosenFormat) || !chosenMinutes || chosenMinutes > TECHNICAL_MAX_MINUTES) {
    throw Object.assign(new Error('Le rédacteur en chef n’a pas produit de décision de format et durée exploitable.'), { code: 'EDITORIAL_DECISION_INVALID' });
  }

  if (llmFailure) {
    formatSource = explicitFormat ? 'user' : 'safe-fallback';
    durationSource = explicitMinutes != null ? 'user' : 'safe-fallback';
    reason = explicitMinutes != null
      ? 'Moteur éditorial indisponible; format de repli sûr, durée utilisateur conservée.'
      : 'Moteur éditorial indisponible; repli documentaire horizontal de 6 minutes, sans prétendre à une analyse du sujet.';
  }
  return { format: chosenFormat, minutes: chosenMinutes, formatSource, durationSource, reason,
    ...(llmFailure ? { warning: `Décision IA indisponible: ${llmFailure}` } : {}) };
}

module.exports = { decide, cleanMinutes, SHORTS_MAX_MINUTES, TECHNICAL_MAX_MINUTES };
