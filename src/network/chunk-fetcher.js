// src/network/chunk-fetcher.js — fetches many chunks from gateways or nodes a few at a time, with
// progress, a stop, and batches handed back as they fill so they can be packed and saved
// without holding everything in memory.
import { Bytes } from '../core/bytes.js';
import { FetchPacer } from './fetch-pacer.js';
import { Replica29Layout } from '../mining/packing.js';

export class ChunkFetchProgress {
  /**
   * A running tally: chunks fetched and skipped, bytes, and the speed so far, from which
   * the time left is estimated (assuming the speed stays as it has been).
   */
  constructor(wanted) {
    Object.assign(this, { wanted, fetched: 0, skipped: 0, bytes: 0, startedAt: performance.now() });
  }

  get seconds() {
    return (performance.now() - this.startedAt) / 1000;
  }

  get bytesPerSecond() {
    return this.seconds > 0 ? this.bytes / this.seconds : 0;
  }

  get secondsLeft() {
    const chunksPerSecond = this.fetched / Math.max(this.seconds, 1e-3);
    return chunksPerSecond > 0 ? (this.wanted - this.fetched) / chunksPerSecond : Infinity;
  }
}

export class ChunkFetcher {
  /**
   * `pacer` (a FetchPacer) says how many requests run at once and holds them under a
   * bandwidth cap; a plain `concurrency` keeps that many. Each request asks a few sources
   * in turn (ArweaveGateway.chunkJson). A chunk no source has is skipped and the next
   * position taken in its place, so `wanted` chunks arrive if enough positions exist.
   */
  constructor({ gateway, concurrency = 6, pacer = FetchPacer.fixed(concurrency) }) {
    Object.assign(this, { gateway, pacer });
  }

  /** Whether a failed chunk request failed only because each source answered that it lacks the chunk (HTTP 4xx), not for want of an answer. */
  static isMissingEverywhere(error) {
    const reasons = String(error?.message ?? '').split('\n').slice(1).filter(Boolean);
    return reasons.length > 0 && reasons.every((reason) => /HTTP 4\d\d/.test(reason));
  }

  /**
   * Yields batches of { bytes, endOffset } as each fills to `batchSize`, then the rest.
   * `positions` is an iterator of weave bytes (e.g. Replica29Layout.entropySharingPositions).
   * Stopping through `signal` lets requests in flight finish but starts no more.
   */
  async *batches(positions, { wanted, batchSize = 256, signal = null, onProgress = () => {}, onSkip = () => {} }) {
    const progress = new ChunkFetchProgress(wanted);
    const ready = [];
    let positionsLeft = true;
    let inFlight = 0;
    let wake = null;
    const notify = () => { if (wake) { wake(); wake = null; } };

    const startOne = () => {
      const next = positions.next();
      if (next.done) { positionsLeft = false; return; }
      const weaveByte = next.value;
      inFlight++;
      this.pacer.started();
      // GET /chunk/{offset} answers the chunk holding byte offset - 1.
      this.gateway.chunkJson(weaveByte + 1n).then((reply) => {
        const bytes = Bytes.fromBase64Url(reply.chunk);
        ready.push({ bytes, endOffset: Replica29Layout.storedEndOffset(reply, weaveByte) });
        progress.fetched++;
        progress.bytes += bytes.length;
        this.pacer.finished(bytes.length, true);
      }, (error) => {
        progress.skipped++;
        // A chunk every source said it lacks (the weave has holes) is no sign of overload; timeouts and refused connections are.
        this.pacer.finished(0, ChunkFetcher.isMissingEverywhere(error));
        onSkip(weaveByte, error);
      }).finally(() => {
        inFlight--;
        onProgress(progress);
        notify();
      });
    };

    let heldMs = 0; // how long the cap holds the next start back
    for (;;) {
      const stopped = signal?.aborted || progress.fetched + inFlight >= wanted;
      heldMs = 0;
      while (!stopped && positionsLeft && inFlight < this.pacer.concurrency && progress.fetched + inFlight < wanted) {
        heldMs = this.pacer.waitMs();
        if (heldMs > 0) break;
        startOne();
      }
      if (ready.length >= batchSize) { yield ready.splice(0, batchSize); continue; }
      if (inFlight === 0 && heldMs === 0 && (signal?.aborted || !positionsLeft || progress.fetched >= wanted)) break;
      await new Promise((resolve) => {
        wake = resolve;
        if (heldMs > 0) setTimeout(notify, heldMs); // the cap's bucket refills: try again then
      });
    }
    if (ready.length) yield ready.splice(0);
  }
}
