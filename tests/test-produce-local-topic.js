'use strict';
const assert = require('assert');
const { main, applySafeProductionDefaults } = require('../scripts/produce-local');

(async () => {
  const safeEnv = applySafeProductionDefaults({ OPENAI_API_KEY: 'present-but-never-print',
    AFROSPEAK_ALLOW_PAID: '1', VISION_ALLOW_PAID: '1', VISION_ALLOW_CLOUD: '1' });
  assert.strictEqual(safeEnv.AFROSPEAK_LOCAL_MODE, '1');
  assert.strictEqual(safeEnv.AFROSPEAK_FREE_LLM_ONLY, '1');
  assert.strictEqual(safeEnv.AFROSPEAK_ALLOW_PAID, '0');
  assert.strictEqual(safeEnv.VISION_ALLOW_PAID, '0');
  assert.strictEqual(safeEnv.VISION_ALLOW_CLOUD, '0');
  assert.strictEqual(safeEnv.AFROSPEAK_ALLOW_CLOUD, '0');

  let producedBrief = null;
  const cli = {
    briefFromArgs(args, topic) {
      return { ...args, topic, minutes: Number(args.minutes || 3), channel: 'afrospeak' };
    },
    async produce(brief) { producedBrief = brief; return { video: '/tmp/master.mp4' }; },
  };
  await main(['--topic', 'Le cacao ivoirien', '--minutes', '2'], { cli });
  assert.strictEqual(producedBrief.topic, 'Le cacao ivoirien');
  assert.strictEqual(producedBrief.minutes, 2);
  assert.strictEqual(producedBrief.channel, 'afrospeak');
  assert.strictEqual(producedBrief.scriptFourni, undefined);

  await assert.rejects(
    () => main([], { cli }),
    /--topic "sujet" requis/,
  );
  console.log('  ✓ CLI accepte la génération autonome sur sujet et refuse un brief vide');
  console.log('Résultat : 1 ok, 0 ko');
})().catch(error => {
  console.error(error.stack || error);
  console.log('Résultat : 0 ok, 1 ko');
  process.exitCode = 1;
});
