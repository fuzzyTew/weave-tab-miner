// apps/node/node-web-worker.mjs — runs the library's Web Worker modules (src/mining/workers/)
// in Node worker threads, so the Node miner computes off its main thread as the page does.
import { Worker } from 'node:worker_threads';
import { availableParallelism, freemem, totalmem } from 'node:os';
import { RandomxWorkerHost } from '../../src/mining/randomx.js';
import { RandomxHostPool } from '../../src/mining/randomx-host-pool.js';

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

  /** As a Web Worker's: `transfer` lists buffers moved to the thread rather than copied. */
  postMessage(message, transfer = []) {
    if (this.outstanding++ === 0) this.thread.ref();
    this.thread.postMessage(message, transfer);
  }

  terminate() {
    return this.thread.terminate();
  }
}

export class NodeRandomxPool {
  /**
   * A RandomxHostPool of `threads` RandomX threads (apps/node/randomx-thread.mjs, a Web
   * Worker module run through NodeWebWorker like the VDF worker). 'auto'
   * takes one thread per core but one (left for fetching and saving), and no more than
   * memory allows at about 640 MiB each (the 512 MiB cache, a VM, entropies in flight),
   * keeping `reserveBytes` free for the rest of the miner.
   */
  static create({ threads = 'auto', reserveBytes = 2 * 2 ** 30 } = {}) {
    const count = threads === 'auto' ? NodeRandomxPool.autoThreads(reserveBytes) : Math.max(1, Number(threads));
    const moduleUrl = new URL('./randomx-thread.mjs', import.meta.url);
    return new RandomxHostPool(Array.from({ length: count }, () => new RandomxWorkerHost(() => new NodeWebWorker(moduleUrl))));
  }

  static BYTES_PER_THREAD = 640 * 2 ** 20;

  /** What 'auto' sees, for logs and reports: cores, and free of total memory. */
  static machineSummary() {
    return `${availableParallelism()} cores, ${(freemem() / 2 ** 30).toFixed(1)} of ${(totalmem() / 2 ** 30).toFixed(1)} GiB free`;
  }

  static autoThreads(reserveBytes) {
    const byMemory = Math.floor((freemem() - reserveBytes) / NodeRandomxPool.BYTES_PER_THREAD);
    return Math.max(1, Math.min(availableParallelism() - 1, byMemory));
  }
}
