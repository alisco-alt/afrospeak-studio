'use strict';
const assert = require('assert');
const { run } = require('../scripts/produce-interactive');

(async () => {
  const oldCloud = process.env.AFROSPEAK_ALLOW_CLOUD;
  process.env.AFROSPEAK_ALLOW_CLOUD = '0';
  const answers = ['Découverte scientifique au Sahel', '2', 'n'];
  const prompts = [];
  const output = { text: '', write(text) { this.text += text; } };
  let called = null;
  try {
    const result = await run({
      input: { isTTY: false }, output,
      question: async prompt => { prompts.push(prompt); return answers.shift(); },
      check: async () => ({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', vision: { provider: 'ollama', model: 'qwen2.5vl:3b' }, voice: { provider: 'google' } }),
      checkText: async () => ({ local: true, freeOpenRouter: false }),
      cli: {
        briefFromArgs(args, topic) { return { ...args, topic, minutes: Number(args.minutes), channelId: 'afrospeak' }; },
        async produce(brief) { called = brief; return { video: '/tmp/verified.mp4' }; },
      },
    });
    assert.strictEqual(result.video, '/tmp/verified.mp4');
    assert.strictEqual(called.topic, 'Découverte scientifique au Sahel');
    assert.strictEqual(called.minutes, 2);
    assert.ok(called.strict);
    assert.strictEqual(process.env.AFROSPEAK_LOCAL_MODE, '1');
    assert.strictEqual(process.env.AFROSPEAK_ALLOW_PAID, '0');
    assert.strictEqual(process.env.VISION_ALLOW_CLOUD, '0');
    assert.strictEqual(process.env.AFROSPEAK_ALLOW_CLOUD, '0');
    assert.strictEqual(prompts.length, 3);
    assert.match(output.text, /Pré-vérifications locales réussies/);
    console.log('  ✓ assistant interactif collecte le sujet/durée, vérifie les fournisseurs sans frais et lance le moteur partagé');
    console.log('Résultat : 1 ok, 0 ko');
  } finally {
    if (oldCloud === undefined) delete process.env.AFROSPEAK_ALLOW_CLOUD;
    else process.env.AFROSPEAK_ALLOW_CLOUD = oldCloud;
  }
})().catch(error => {
  console.error(error.stack || error);
  console.log('Résultat : 0 ok, 1 ko');
  process.exitCode = 1;
});
