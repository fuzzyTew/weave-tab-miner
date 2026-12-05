// apps/node/randomx-thread.mjs — one thread of a NodeRandomxPool, as a Web Worker module run through
// NodeWebWorker (worker-scope.mjs gives it `self`): loads the RandomX bundle, then the page's own
// worker body (src/mining/workers/randomx-worker.js), unchanged.
import { readFileSync } from 'node:fs';
import { RandomxBundle } from '../../src/mining/randomx.js';

class RandomxThread {
  // The bundle the page's single-file build places before the worker body; here read from the repository.
  static BUNDLE_URL = new URL('../../vendor/randomx-arweave/randomx-arweave.iife.js', import.meta.url);

  /** The worker body expects a global RandomxArweave, as the page's build defines it. */
  static async start() {
    globalThis.RandomxArweave = RandomxBundle.fromText(readFileSync(RandomxThread.BUNDLE_URL, 'utf8'));
    await import('../../src/mining/workers/randomx-worker.js');
  }
}

await RandomxThread.start();
