// src/mining/vdf-worker-client.js — asks a VDF worker (src/mining/workers/vdf-worker.js) for
// steps, so they are computed off the thread that mines and talks to the network.

export class VdfWorkerClient {
  /**
   * `worker` is a Web Worker running vdf-worker.js, or anything with postMessage and
   * settable onmessage/onerror (apps/node/node-web-worker.mjs, in Node). One request at a
   * time: ComputedStepSource asks for the next step only once the last has arrived.
   */
  constructor({ worker }) {
    this.worker = worker;
    this.pending = null;
    worker.onerror = (event) => this.settle(null, new Error(`the VDF worker could not run: ${event.message || 'no reason given'}`));
    worker.onmessage = ({ data }) => (data.error ? this.settle(null, new Error(`the VDF worker failed: ${data.error}`)) : this.settle(data));
  }

  settle(data, error) {
    const request = this.pending;
    this.pending = null;
    if (!request) return;
    if (error) request.reject(error);
    else request.resolve(data);
  }

  /** Resolves { stepNumber, output, checkpoints, seconds }. Assumption: on reset steps `resetSeed` (the session's next_seed) is mixed in (ar_nonce_limiter:maybe_add_entropy). */
  computeStep({ stepNumber, previousOutput, iterationsPerCheckpoint, resetSeed }) {
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      this.worker.postMessage({ stepNumber, previousOutput, iterationsPerCheckpoint, resetSeed });
    });
  }

  terminate() {
    this.worker.terminate?.();
  }
}
