// src/storage/run-collector.js — holds packed chunks back until whole runs of consecutive buckets
// are complete, so a store keeping runs together (S3ChunkStore) writes each run as one object.
import { HeldStorage } from '../mining/held-storage.js';
import { ConsensusConstants } from '../core/constants.js';

export class RunCollector {
  /**
   * The filler packs one bucket position in every sector, then the next position: so each
   * sector's chunks arrive in bucket order, a run of `runBuckets` complete after that many
   * positions. add() returns what is ready to save: whole runs, and chunks off the bucket
   * grid (below the strict data split threshold), which never form runs. The rest waits.
   *
   * Waiting costs memory: runBuckets positions × sectors chunks (64 × 1024 × 256 KiB =
   * 16 GiB for a whole partition), so at most `maxHeldChunks` wait; past that the
   * longest-waiting runs are let go as single chunks (bucket-compact can join them later).
   * With a `shelf` (put(bytes) → place, take(place) → bytes; DiskChunkShelf on a node) the
   * waiting chunks' bytes sit on disk and only their places in memory, so a machine with
   * 16 GiB of disk, not of memory, still writes whole runs.
   */
  constructor({ runBuckets = 64, maxHeldChunks = 16_384, shelf = null }) {
    Object.assign(this, { runBuckets, maxHeldChunks, shelf });
    this.waiting = new Map(); // run number -> Map(bucket -> entry), in the order runs began
    this.heldCount = 0;
  }

  /**
   * Whether a fill of `wanted` chunks in the filler's order completes any run: one needs
   * runBuckets positions of every sector (64 × 1024 chunks by default), so a smaller fill
   * would hold every chunk back and save them all, as partial runs, at its end. Such a fill
   * is better saving each batch as it goes, alongside fetching.
   */
  completesRuns(wanted) {
    return wanted >= this.runBuckets * ConsensusConstants.subChunksPerEntropy;
  }

  runOf(bucket) {
    return Math.floor(bucket / this.runBuckets);
  }

  /** Takes packed entries ([[endOffset, chunk]]); resolves to those ready to save now. */
  async add(entries) {
    const ready = [];
    for (const entry of entries) {
      const bucket = HeldStorage.bucketNumber(BigInt(entry[0]));
      if (bucket === null) {
        ready.push(entry);
        continue;
      }
      const run = this.runOf(bucket);
      if (!this.waiting.has(run)) this.waiting.set(run, new Map());
      const chunks = this.waiting.get(run);
      if (!chunks.has(bucket)) this.heldCount++;
      chunks.set(bucket, this.shelf ? [entry[0], await this.shelf.put(entry[1])] : entry);
      if (chunks.size === this.runBuckets) {
        ready.push(...await this.release(run));
      }
    }
    // Over the room allowed: the runs waiting longest go as they are.
    for (const run of this.waiting.keys()) {
      if (this.heldCount <= this.maxHeldChunks) break;
      ready.push(...await this.release(run));
    }
    return ready;
  }

  async release(run) {
    const chunks = [...this.waiting.get(run).values()];
    this.waiting.delete(run);
    this.heldCount -= chunks.length;
    return this.shelf ? Promise.all(chunks.map(async ([endOffset, place]) => [endOffset, await this.shelf.take(place)])) : chunks;
  }

  /** Everything still waiting (at the end of a fill), as single chunks. */
  async flush() {
    const ready = [];
    for (const run of [...this.waiting.keys()]) ready.push(...await this.release(run));
    return ready;
  }
}
