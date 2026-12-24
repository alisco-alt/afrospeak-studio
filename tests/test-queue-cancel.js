'use strict';
const assert = require('assert');
const util = require('../lib/util');
const db = require('../lib/db');
// Avoid disk writes in this isolated queue-contract test.
util.writeJSON = () => {};
let releaseStartingUpdate;
db.updateVideo = async () => new Promise(resolve => { releaseStartingUpdate = resolve; });
const queue = require('../lib/queue');
let ok = 0, ko = 0;
async function test(name, fn) {
  try { await fn(); ok++; console.log(`  ✓ ${name}`); }
  catch (error) { ko++; console.error(`  ✗ ${name}: ${error.stack || error}`); }
}
const waitUntil = async predicate => {
  const until = Date.now() + 1500;
  while (!predicate() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 2));
  assert(predicate(), 'queue state timeout');
};

(async () => {
  try {
    await test('annulation d’une tâche encore en attente la retire de la file', async () => {
      queue.enqueue({ id: 'cancel-test-active', run: async () => {} });
      queue.enqueue({ id: 'cancel-test-pending', run: async () => {} });
      assert.equal(queue.position('cancel-test-pending'), 2);
      assert.equal(queue.cancel('cancel-test-pending'), 'dequeued');
      assert.equal(queue.position('cancel-test-pending'), -1);
      assert.equal(queue.size().pending, 1);
    });

    await test('annulation reçue avant registration du worker est appliquée au branchement du callback', async () => {
      await waitUntil(() => queue.size().active === 1);
      let cancelled = 0;
      let releaseTask;
      const taskWaiter = new Promise(resolve => { releaseTask = resolve; });
      // The running item from the previous test is replaced by a task whose
      // start gate lets us exercise the exact queue/worker registration race.
      // The first queued task is intentionally non-cancellable; finish it now.
      releaseStartingUpdate();
      await waitUntil(() => queue.size().active === 0);
      db.updateVideo = async () => new Promise(resolve => { releaseStartingUpdate = resolve; });
      queue.enqueue({ id: 'cancel-test-race', run: async ({ onCancelable }) => {
        onCancelable(() => { cancelled++; releaseTask(); });
        await taskWaiter;
      } });
      await waitUntil(() => queue.size().active === 1 && !!releaseStartingUpdate);
      assert.equal(queue.cancel('cancel-test-race'), 'cancelling');
      assert.equal(cancelled, 0);
      releaseStartingUpdate();
      await waitUntil(() => cancelled === 1);
      await waitUntil(() => queue.size().active === 0);
      assert.equal(queue.cancel('missing-cancel-test'), null);
    });
  } finally {
    // Let any queued drain callbacks settle before exiting this suite.
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  console.log(`\nRésultat : ${ok} ok, ${ko} ko`);
  process.exitCode = ko ? 1 : 0;
})().catch(error => { console.error(error); process.exitCode = 1; });
