'use strict';
/* Editorial defaults and explicit preferences are resolved before the same
 * brief is passed to the screenplay, visual planner and renderer. LLM mocked. */
const llm = require('../lib/llm');
const editorial = require('../lib/editorialDecision');
const scriptwriter = require('../lib/scriptwriter');
const renderer = require('../lib/renderer');
const sfx = require('../lib/sfx');

let ok = 0, ko = 0;
function check(name, condition, detail) {
  if (condition) { ok++; console.log('  ✓ ' + name); }
  else { ko++; console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
}
function throwsCode(fn, code) {
  try { fn(); } catch (error) { return error.code === code; }
  return false;
}

(async () => {
  console.log('— décisions format/durée —');
  const original = llm.chatJSON;
  try {
    let editorialPrompt = '';
    llm.chatJSON = async messages => {
      editorialPrompt = messages[1].content;
      return { data: { format: 'landscape', minutes: 8, reason: 'Sujet documentaire à plusieurs étapes.' } };
    };
    const automatic = await editorial.decide({ topic: 'Pourquoi les inondations transforment Abidjan',
      sources: [{ title: 'Rapport hydrologique d’Abidjan', publisher: 'Source publique', text: 'Les données hydrologiques couvrent plusieurs communes.' }] });
    check('aucune préférence : décision du rédacteur en chef transmise',
      automatic.format === 'landscape' && automatic.minutes === 8
      && automatic.formatSource === 'editor-in-chief' && automatic.durationSource === 'editor-in-chief');
    check('le rédacteur reçoit la matière du chercheur sans déclarer les articles vérifiés',
      /Rapport hydrologique d’Abidjan/.test(editorialPrompt) && /pas preuve automatique/.test(editorialPrompt));

    const explicit = await editorial.decide({ topic: 'Sujet libre', format: 'landscape', minutes: 24 });
    check('format et durée explicitement demandés conservés',
      explicit.format === 'landscape' && explicit.minutes === 24
      && explicit.formatSource === 'user' && explicit.durationSource === 'user');

    check('Short vertical de 3 min autorisé',
      (await editorial.decide({ topic: 'Sujet court', format: 'vertical', minutes: 3 })).format === 'vertical');
    check('Short vertical supérieur à 3 min refusé, sans réduction silencieuse',
      await editorial.decide({ topic: 'Sujet', format: 'vertical', minutes: 3.5 })
        .then(() => false, error => error.code === 'SHORTS_DURATION_LIMIT'));

    llm.chatJSON = async () => ({ data: { format: 'vertical', minutes: 8, reason: 'réponse incohérente du modèle' } });
    const normalized = await editorial.decide({ topic: 'Sujet éditorial', format: 'auto' });
    check('contradiction Short 8 min corrigée en horizontal',
      normalized.format === 'landscape' && normalized.minutes === 8);

    llm.chatJSON = async () => { const error = new Error('NO_LLM'); error.code = 'NO_LLM'; throw error; };
    const fallback = await editorial.decide({ topic: 'Sujet non spécifié', format: 'auto' });
    check('repli sans LLM explicite et non présenté comme une décision IA',
      fallback.format === 'landscape' && fallback.minutes === 6
      && fallback.formatSource === 'safe-fallback' && /indisponible/.test(fallback.reason));

    console.log('— fallback rédaction et décisions des agents —');
    const paragraph = 'Les inondations à Abidjan affectent les quartiers riverains et les familles. '
      + 'Les autorités d’Abidjan ont annoncé des travaux de drainage dans plusieurs communes. '
      + 'Les habitants d’Abidjan demandent des solutions durables et des informations vérifiables. '
      + 'Les équipes locales évaluent les risques après les fortes pluies dans la ville. '
      + 'Les projets publics doivent être suivis avec des données et des échéances précises. '
      + 'Les familles déplacées ont besoin d’un accès sûr aux services et aux logements. '
      + 'Les experts recommandent de protéger les zones humides et les canaux de drainage. '
      + 'Les prochaines saisons des pluies dépendront aussi de l’entretien des infrastructures. '
      + 'Les inondations à Abidjan affectent les quartiers riverains et les familles. '
      + 'Les autorités d’Abidjan ont annoncé des travaux de drainage dans plusieurs communes. '
      + 'Les habitants d’Abidjan demandent des solutions durables et des informations vérifiables. '
      + 'Les équipes locales évaluent les risques après les fortes pluies dans la ville. '
      + 'Les projets publics doivent être suivis avec des données et des échéances précises.';
    const fallbackLogs = [];
    const local = scriptwriter.generateLocal({ topic: 'Inondations à Abidjan', style: 'ecofin', minutes: 1,
      sources: [{ title: 'Inondations à Abidjan', summary: paragraph, text: paragraph }] }, message => fallbackLogs.push(message));
    check('AfroWriter limite son texte source à la durée du brief',
      local.stats.estSeconds <= 69 && local.stats.estSeconds >= 30 && fallbackLogs.some(message => /écartée/.test(message)),
      `${local.stats.estSeconds}s`);

    const still = renderer.kenBurns({ index: 0, duration: 3,
      agentDirection: { cameraMove: { move: 'hold', intensity: 0.3 } } },
    { W: 1920, H: 1080, fps: 30, style: { zoom: 0.05 }, kenburns: true });
    check('le cadrage stable du monteur est réellement rendu sans mouvement animé',
      !still.join(',').includes("t/") && still.some(value => /crop=1920:1080/.test(value)));
    const moving = renderer.kenBurns({ index: 0, duration: 3,
      agentDirection: { cameraMove: { move: 'pan-right', intensity: 1 } } },
    { W: 1920, H: 1080, fps: 30, style: { zoom: 0.08 }, kenburns: true });
    check('le mouvement caméra choisi par le monteur est consommé par le rendu',
      moving.some(value => /crop=1920:1080:x='\(/.test(value)));

    const wideFrame = renderer.kenBurns({ index: 2, duration: 3,
      agentDirection: { cameraMove: { move: 'push-in', intensity: 1 },
        visualIntent: { framing: 'wide establishing frame with visible real-world context' } } },
    { W: 1920, H: 1080, fps: 30, style: { zoom: 0.08 }, kenburns: true });
    const closeFrame = renderer.kenBurns({ index: 2, duration: 3,
      agentDirection: { cameraMove: { move: 'push-in', intensity: 1 },
        visualIntent: { framing: 'tight close-up detail on the subject' } } },
    { W: 1920, H: 1080, fps: 30, style: { zoom: 0.08 }, kenburns: true });
    check('l’intention de cadrage change réellement l’amplitude de recadrage', wideFrame[0] !== closeFrame[0]);

    const quiet = sfx.planifier([{ index: 1, duration: 2, audioStart: 2,
      narration: 'La valeur atteint 40 milliards.', figure: { value: '40 Mds' },
      voice: { words: [{ word: '40', start: 0.4 }, { word: 'milliards', start: 0.7 }] },
      agentDirection: { soundPlan: { impactOnFigures: false, sectionRiser: false, transition: 'none' } } }]);
    check('le plan sonore du monteur peut supprimer les effets automatiques', quiet.length === 0);
    const scored = sfx.planifier([{ index: 1, duration: 2, audioStart: 2,
      narration: 'La valeur atteint 40 milliards.', voice: { words: [{ word: '40', start: 0.4 }] },
      agentDirection: { soundPlan: { impactOnFigures: true, sectionRiser: false, transition: 'none' } } }]);
    check('l’impact sonore demandé par le monteur est calé sur un chiffre prononcé',
      scored.some(event => event.nom === 'impact' && Math.abs(event.t - 2.34) < 0.001));
  } finally {
    llm.chatJSON = original;
  }
  console.log(`Résultat : ${ok} ok, ${ko} ko`);
  process.exitCode = ko ? 1 : 0;
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
