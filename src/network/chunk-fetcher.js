// src/network/chunk-fetcher.js — fetches many chunks from gateways or nodes a few at a time, with
// progress, a stop, and batches handed back as they fill so they can be packed and saved
// without holding everything in memory.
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
  /**
   * Whether any source answered `error` (a request's error) as too busy: HTTP 429, or a
   * node's 503 `{"error":"timeout"}`, which it sends when all its chunk requests in flight,
   * shared by every client (100 by default), stayed busy past its wait
   * (ar_http_iface_middleware timeout_response). A gateway's 503 is an HTML page about its
   * own upstream and does not count.
   */
  static isOverload(error) {
    return /HTTP 429|HTTP 503[^:]*: \{"error":"timeout"\}/.test(String(error?.message ?? ''));
  }

  /**
   * Whether `error` says the chunk is a hole in the weave: the gateway's own judgement
   * (`missing`: sources whose word counts said they lack it) when it gives one, else every
   * reason an HTTP 4xx.
   */
  static isMissingEverywhere(error) {
    if (typeof error?.missing === 'boolean') return error.missing;
    const reasons = String(error?.message ?? '').split('\n').slice(1).filter(Boolean);
    return reasons.length > 0 && reasons.every((reason) => /HTTP 4\d\d/.test(reason));
  }

  /**
   * Whether the sources asked lack the chunk, whoever they were: with only nodes asked this
   * is not a hole (isMissingEverywhere), but worth not asking again soon
   * (WeaveHoles.markUnavailable). At least `saidLacking` must answer so (HTTP 4xx), and the
   * rest may only have failed to answer (5xx, timeouts, refused connections): one busy
   * gateway's 503 used to keep such a position asked first by every fill, each taking about
   * 70 s to fail its first batch (Dec 14). An answer of any other kind (a chunk whose proof
   * failed, say) means someone has it.
   */
  static isLackedByAllAsked(error, { saidLacking = 2 } = {}) {
    const reasons = String(error?.message ?? '').split('\n').slice(1).filter(Boolean);
    const lacking = reasons.filter((reason) => /HTTP 4\d\d/.test(reason)).length;
    const unanswered = reasons.filter((reason) => /HTTP 5\d\d|TimeoutError|AbortError|fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|UND_ERR|terminated|other side closed/.test(reason)).length;
    return reasons.length > 0 && lacking >= Math.min(saidLacking, reasons.length) && lacking + unanswered === reasons.length;
  }

  /**
   * Yields batches of { bytes, endOffset, weaveByte (the byte asked for, which the chunk holds), packing, txPath, dataPath } as each fills to `batchSize`, then the rest.
   * `positions` is an iterator of weave bytes (e.g. Replica29Layout.entropySharingPositions).
   * Stopping through `signal` lets requests in flight finish but starts no more.
   */
  async *batches(positions, { wanted, batchSize = 256, signal = null, onProgress = () => {}, onSkip = () => {} }) {
    const progress = new ChunkFetchProgress(wanted);
    // Where the time goes, for reports (`waits`): the sum of every position's time in flight (over the fill's
    // length, the mean number in flight), how long starts were held by the cap, and how long the consumer kept
    // the loop paused at a yield while fewer than the pacer's number were in flight (packing or saving behind).
    const waits = this.waits = { since: performance.now(), positionMs: 0, capHeldMs: 0, consumerMs: 0, belowPacerMs: 0 };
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
      const startedAt = performance.now();
      // The chunk holding byte offset - 1 (ArweaveGateway.chunk: binary from nodes, JSON from gateways).
      this.gateway.chunk(weaveByte + 1n).then((answer) => {
        const bytes = answer.chunk;
        // `packing`: how the source sent it (a node may send its own replica 2.9 packing; ChunkPacker.unpacked undoes it).
        // The proofs travel with the chunk, for ChunkProof once it is unpacked.
        ready.push({ bytes, endOffset: Replica29Layout.storedEndOffset(answer.absoluteEndOffset, weaveByte), weaveByte, packing: answer.packing, txPath: answer.txPath, dataPath: answer.dataPath });
        progress.fetched++;
        progress.bytes += bytes.length;
        this.pacer.finished(bytes.length, true, performance.now() - startedAt);
      }, (error) => {
        progress.skipped++;
        // Only a source saying we ask too much (429) counts against asking more at once: holes and
        // slow sources fail whatever the count (a gateway's 503 is mostly its own upstream timing
        // out, seen live), and a crowded link shows as the rate falling.
        this.pacer.finished(0, !ChunkFetcher.isOverload(error));
        onSkip(weaveByte, error);
      }).finally(() => {
        waits.positionMs += performance.now() - startedAt;
        inFlight--;
        onProgress(progress);
        notify();
      });
    };

    let heldMs = 0; // how long the cap holds the next start back
    let yielded = 0;
    // Requests in flight count towards `wanted` only as often as requests have served so far:
    // where most positions are holes, counting each as a chunk to come starved the end of a fill.
    const expectedFromInFlight = () => {
      const finished = progress.fetched + progress.skipped;
      return inFlight * (finished ? progress.fetched / finished : 1);
    };
    for (;;) {
      const stopped = signal?.aborted || progress.fetched + expectedFromInFlight() >= wanted;
      heldMs = 0;
      while (!stopped && positionsLeft && inFlight < this.pacer.concurrency && progress.fetched + expectedFromInFlight() < wanted) {
        heldMs = this.pacer.waitMs();
        if (heldMs > 0) break;
        startOne();
      }
      // Requests started on the odds can bring more than wanted: those beyond it are dropped.
      if (yielded >= wanted) ready.length = 0;
      if (ready.length >= batchSize) {
        const batch = ready.splice(0, Math.min(batchSize, wanted - yielded));
        yielded += batch.length;
        const pausedAt = performance.now();
        yield batch;
        const pausedMs = performance.now() - pausedAt;
        waits.consumerMs += pausedMs;
        continue;
      }
      if (yielded >= wanted) break;
      if (inFlight === 0 && heldMs === 0 && (signal?.aborted || !positionsLeft || progress.fetched >= wanted)) break;
      const waitedAt = performance.now();
      const belowPacer = positionsLeft && !stopped && inFlight < this.pacer.concurrency;
      await new Promise((resolve) => {
        wake = resolve;
        if (heldMs > 0) setTimeout(notify, heldMs); // the cap's bucket refills: try again then
      });
      if (heldMs > 0) waits.capHeldMs += performance.now() - waitedAt;
      else if (belowPacer) waits.belowPacerMs += performance.now() - waitedAt;
    }
    if (ready.length && yielded < wanted) yield ready.splice(0, wanted - yielded);
  }
}
