// apps/node/randomx-thread.mjs — one Node thread of a NodeRandomxPool: loads the RandomX bundle,
// then runs the page's own worker body (src/mining/workers/randomx-worker.js) unchanged.
import { parentPort, workerData } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { RandomxBundle } from '../../src/mining/randomx.js';
import { NodeWebWorker } from './node-web-worker.mjs';

class RandomxThread {
  /** The worker body expects a global RandomxArweave (as the page's build defines it) and a Web Worker's self. */
  static async start() {
    NodeWebWorker.installSelf(parentPort);
    globalThis.RandomxArweave = RandomxBundle.fromText(readFileSync(workerData.bundlePath, 'utf8'));
    await import('../../src/mining/workers/randomx-worker.js');
  }
}

await RandomxThread.start();
