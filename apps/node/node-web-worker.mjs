// apps/node/node-web-worker.mjs — runs the library's Web Worker modules (src/mining/workers/)
// in Node worker threads, so the Node miner computes off its main thread as the page does.
import { Worker } from 'node:worker_threads';

export class NodeWebWorker {
  /**
   * A worker thread running `moduleUrl` (a Web Worker module, which talks through `self`),
   * seen from this side as a Web Worker: postMessage, and settable onmessage/onerror. The
   * thread side gets its `self` from WorkerScope (worker-scope.mjs), loaded first.
   */
  constructor(moduleUrl) {
    this.thread = new Worker(new URL('./worker-scope.mjs', import.meta.url), { workerData: { moduleUrl: String(moduleUrl) } });
    this.onmessage = () => {};
    this.onerror = () => {};
    // A worker keeps the program running only while a request is out (each request gets
    // one reply, as the library's workers answer), not while it waits for the next.
    this.outstanding = 0;
    this.thread.unref();
    this.thread.on('message', (data) => {
      if (--this.outstanding === 0) this.thread.unref();
      this.onmessage({ data });
    });
    this.thread.on('error', (error) => this.onerror({ message: error.message }));
  }

  postMessage(message) {
    if (this.outstanding++ === 0) this.thread.ref();
    this.thread.postMessage(message);
  }

  terminate() {
    return this.thread.terminate();
  }
}
