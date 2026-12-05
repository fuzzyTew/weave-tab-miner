// apps/node/worker-scope.mjs — the thread side of NodeWebWorker: gives a Web Worker module the
// `self` it talks through (postMessage, onmessage), backed by this thread's parentPort, then
// loads it.
import { parentPort, workerData } from 'node:worker_threads';

class WorkerScope {
  /** Installs `self` for the module NodeWebWorker names (workerData.moduleUrl), then loads it. */
  static async main() {
    globalThis.self = {
      // `transfer` moves buffers (an 8 MiB entropy) to the other thread instead of copying them.
      postMessage: (message, transfer = []) => parentPort.postMessage(message, transfer),
      set onmessage(handler) {
        parentPort.on('message', (data) => handler({ data }));
      },
    };
    await import(workerData.moduleUrl);
  }
}

await WorkerScope.main();
