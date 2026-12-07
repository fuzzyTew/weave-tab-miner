// src/mining/randomx-host-pool.js — several RandomX hosts used as one, so packing uses every core.

export class RandomxHostPool {
  /**
   * The RandomX host interface (ready, h0, entropy, queuedCount) over several hosts, each
   * its own thread (RandomxWorkerHost over a Web Worker, or over a Node worker_threads
   * thread: apps/node/node-web-worker.mjs). An entropy goes to the host with the fewest
   * requests in flight, so a packing batch spreads over all of them; an H0 goes to the least
   * busy too, ahead of that host's waiting entropies (RandomxWorkerHost puts H0 first).
   *
   * Each host holds its own 512 MiB RandomX cache: WebAssembly memory is not shared between
   * threads here. Sharing one cache (a shared memory and a build of RandomX that reads it)
   * would let many threads run in the memory of one.
   */
  constructor(hosts) {
    if (!hosts.length) throw new Error('a RandomX pool needs at least one host');
    this.hosts = hosts;
    // Counted here, not read from each host's queue: a host queues a request only once it is
    // ready, so requests made together would all see every host idle and go to the first.
    this.inFlight = hosts.map(() => 0);
  }

  /**
   * How many RandomX threads a machine can run: one per core but one (left for fetching,
   * saving and the page), no more than memory holds at `bytesPerThread` each (the 512 MiB
   * cache, a VM, entropies in flight) after `reserveBytes`, and at most `maxThreads`; at
   * least one. Used by Node (NodeRandomxPool) and the page alike.
   */
  static threadsFor({ cores, memoryBytes, bytesPerThread = 640 * 2 ** 20, reserveBytes = 2 * 2 ** 30, maxThreads = Infinity }) {
    const byMemory = Math.floor((memoryBytes - reserveBytes) / bytesPerThread);
    return Math.max(1, Math.min(cores - 1, byMemory, maxThreads));
  }

  /** How many entropies can be worked on at once: what a packer should keep asked for. */
  get parallelism() {
    return this.hosts.length;
  }

  get queuedCount() {
    return this.inFlight.reduce((total, count) => total + count, 0);
  }

  /** Runs `request(host)` on the host with the fewest requests in flight (the first among equals). */
  async onLeastBusy(request) {
    const index = this.inFlight.indexOf(Math.min(...this.inFlight));
    this.inFlight[index]++;
    try {
      return await request(this.hosts[index]);
    } finally {
      this.inFlight[index]--;
    }
  }

  ready() {
    return Promise.all(this.hosts.map((host) => host.ready())).then(() => undefined);
  }

  h0(preimage) {
    return this.onLeastBusy((host) => host.h0(preimage));
  }

  entropy(entropyKey) {
    return this.onLeastBusy((host) => host.entropy(entropyKey));
  }
}
