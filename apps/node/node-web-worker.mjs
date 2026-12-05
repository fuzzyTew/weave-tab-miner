// apps/node/node-web-worker.mjs — a Node thread that looks like a browser's Web Worker to its
// owner, so the page's worker classes (RandomxWorkerHost) run unchanged on a server.
import { Worker } from 'node:worker_threads';
import { availableParallelism, freemem, totalmem } from 'node:os';
import { RandomxWorkerHost } from '../../src/mining/randomx.js';
import { RandomxHostPool } from '../../src/mining/randomx-host-pool.js';

export class NodeWebWorker {
  /**
   * A worker_threads Worker running `scriptUrl` (an ES module URL) with a Web Worker's face:
   * postMessage, and onmessage / onerror handlers given `{ data }` and `{ message }` as a
   * browser gives them. The thread keeps Node running only while messages sent outnumber
   * those received (each request answered once, as RandomX's are): an idle pool lets a
   * finished run exit.
   * The script sees the same face from inside through NodeWebWorker.installSelf().
   */
  constructor(scriptUrl, { workerData = null } = {}) {
    this.onmessage = null;
    this.onerror = null;
    this.outstanding = 0;
    this.thread = new Worker(scriptUrl, { workerData });
    this.thread.on('message', (data) => {
      if (--this.outstanding <= 0) this.thread.unref();
      this.onmessage?.({ data });
    });
    this.thread.on('error', (error) => this.onerror?.({ message: error.message }));
    this.thread.unref();
  }

  postMessage(message, transfer = []) {
    if (this.outstanding++ === 0) this.thread.ref();
    this.thread.postMessage(message, transfer);
  }

  terminate() {
    return this.thread.terminate();
  }

  /** Inside a thread: gives it `self.postMessage` and `self.onmessage`, as a Web Worker has. */
  static installSelf(parentPort) {
    globalThis.self = {
      postMessage: (message, transfer = []) => parentPort.postMessage(message, transfer),
      set onmessage(handler) {
        parentPort.removeAllListeners('message');
        parentPort.on('message', (data) => handler({ data }));
      },
    };
  }
}

export class NodeRandomxPool {
  /**
   * A RandomxHostPool of `threads` RandomX threads (apps/node/randomx-thread.mjs). 'auto'
   * takes one thread per core but one (left for fetching and saving), and no more than
   * memory allows at about 640 MiB each (the 512 MiB cache, a VM, entropies in flight),
   * keeping `reserveBytes` free for the rest of the miner.
   */
  static create({ threads = 'auto', bundlePath, reserveBytes = 2 * 2 ** 30 } = {}) {
    const count = threads === 'auto' ? NodeRandomxPool.autoThreads(reserveBytes) : Math.max(1, Number(threads));
    const scriptUrl = new URL('./randomx-thread.mjs', import.meta.url);
    return new RandomxHostPool(Array.from({ length: count }, () => new RandomxWorkerHost(() => new NodeWebWorker(scriptUrl, { workerData: { bundlePath } }))));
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
