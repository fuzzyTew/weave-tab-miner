// test/node-web-worker.test.mjs — the page's VDF worker module, run in a Node worker thread
// through NodeWebWorker and asked through VdfWorkerClient, computes the same step as VdfChain
// on this thread, and this thread stays free meanwhile (a timer fires during the step).
import { NodeWebWorker } from '../apps/node/node-web-worker.mjs';
import { VdfChain } from '../src/mining/vdf.js';
import { VdfWorkerClient } from '../src/mining/vdf-worker-client.js';
import { TestCase } from './test-case.mjs';

class NodeWebWorkerTest extends TestCase {
  async run() {
    const iterationsPerCheckpoint = 6_000; // about 200 ms a step here: long enough to see this thread run meanwhile
    const previousOutput = new Uint8Array(32).fill(9);
    const client = new VdfWorkerClient({ worker: new NodeWebWorker(new URL('../src/mining/workers/vdf-worker.js', import.meta.url)) });
    let ticks = 0;
    const ticker = setInterval(() => ticks++, 1);
    const started = performance.now();
    const step = await client.computeStep({ stepNumber: 1001, previousOutput, iterationsPerCheckpoint, resetSeed: null });
    const elapsedMs = performance.now() - started;
    clearInterval(ticker);
    const expected = new VdfChain({ iterationsPerCheckpoint }).computeStep(1001, previousOutput, null);
    this.report('a step computed in a worker thread matches one computed here', Buffer.from(step.output).equals(Buffer.from(expected.at(-1))) && step.checkpoints.length === expected.length, `${step.checkpoints.length} checkpoints`);
    this.report('this thread stays free meanwhile', ticks >= elapsedMs / 4, `${ticks} timer ticks in ${elapsedMs.toFixed(0)} ms`);
    let failed = null;
    await client.computeStep({ stepNumber: 1, previousOutput: null, iterationsPerCheckpoint, resetSeed: null }).catch((error) => { failed = error; });
    this.report('a failing request rejects with the worker\'s reason', /VDF worker failed/.test(failed?.message), failed?.message);
    client.terminate();
    this.finish();
  }
}

await new NodeWebWorkerTest().run();
