// src/mining/storage-sizing.js — what holding more costs a browser miner as storage grows:
// reads per step, memory, startup, fill time, the disk needed, and where returns stop.
// Pure arithmetic from measured rates, so a page, a node app or a port can share it.

import { ConsensusConstants } from '../core/constants.js';
import { PrettyNumber } from '../core/pretty-number.js';

export class StorageSizing {
  /**
   * Costs of holding `heldBytes`, spread over as many partitions as it fills, for a miner
   * like this app's: every partition held is mined each step, chunks are kept one per
   * record (in Chrome, one file each), and every held offset is indexed in memory.
   *
   * The defaults are measured (scripts/storage-bench.mjs in headless Chrome on a cloud
   * SSD, file cache dropped; test/storage-sizing.test.mjs times the index); a page passes
   * its own measured rates instead where it has them, since disks differ by 10× and more
   * (a USB hard drive spends roughly 10 ms per chunk moving its head; flash, about 1 ms).
   *
   * Where a browser's own limits bind: Chrome lets a site use about `diskShare` (60%) of
   * the disk holding the profile (Firefox, up to half the free disk once storage is
   * kept), and this app leaves the last tenth of that unused (`usableShare`, as in
   * StorageAllowance). Past `memoryComfortBytes` of index (Chrome's per-tab heap is about
   * 4 GiB) the browser may stop the tab; past `startupComfortSeconds` of listing chunks,
   * each visit keeps a person waiting; past `readShareComfort` of each step spent
   * reading, mining falls behind the network's pace.
   */
  static MEASURED = {
    readMsPerChunk: 1.5, // cold read of one 256 KiB chunk through IndexedDB
    indexBytesPerChunk: 0.125, // HeldStorage's index: one bit per bucket (BucketSet), pages filled
    // Startup reads the saved index (SavedChunkIndex): about 36 ms for a 128 KiB page of
    // 2^20 chunks. (Listing every key instead took 10 to 20 µs a chunk: once, to build it.)
    startupMicrosecondsPerChunk: 0.035,
    fillBytesPerSecond: null, // fetch and pack: depends on the network and CPU; unknown until measured
  };

  constructor({
    heldBytes, weaveBytes, measured = {}, stepSeconds = 1,
    diskShare = 0.6, usableShare = 0.9, memoryComfortBytes = 2 ** 30, startupComfortSeconds = 60, readShareComfort = 0.5,
  }) {
    Object.assign(this, { heldBytes, weaveBytes, stepSeconds, diskShare, usableShare, memoryComfortBytes, startupComfortSeconds, readShareComfort });
    this.measured = { ...StorageSizing.MEASURED, ...Object.fromEntries(Object.entries(measured).filter(([, value]) => value != null)) };
  }

  static get partitionBytes() {
    return Number(ConsensusConstants.PARTITION_SIZE);
  }

  get chunkCount() {
    return Math.ceil(this.heldBytes / ConsensusConstants.DATA_CHUNK_SIZE);
  }

  /** Partitions' worth held (3.6 TB each): the wait is inversely proportional to it. */
  get partitionsHeld() {
    return this.heldBytes / StorageSizing.partitionBytes;
  }

  static get chunksPerRange() {
    return ConsensusConstants.recallRangeSize / ConsensusConstants.DATA_CHUNK_SIZE;
  }

  /**
   * Chunks read per step, on average, for `heldBytes` held: each partition mined reads
   * its held part of range 1, and range 2 (anywhere in the weave, so held at the weave
   * fraction) only where its range 1 is held, since range 2 alone is worth nothing.
   */
  chunksReadPerStepFor(heldBytes) {
    return StorageSizing.chunksPerRange * (heldBytes / StorageSizing.partitionBytes) * (1 + Math.min(1, heldBytes / this.weaveBytes));
  }

  get chunksReadPerStep() {
    return this.chunksReadPerStepFor(this.heldBytes);
  }

  get readBytesPerSecond() {
    return this.chunksReadPerStep * ConsensusConstants.DATA_CHUNK_SIZE / this.stepSeconds;
  }

  /** Reading time per step, counting reads one after another (the miner overlaps a pair). */
  get readMsPerStep() {
    return this.chunksReadPerStep * this.measured.readMsPerChunk;
  }

  get readShareOfStep() {
    return this.readMsPerStep / (this.stepSeconds * 1000);
  }

  get indexMemoryBytes() {
    return this.chunkCount * this.measured.indexBytesPerChunk;
  }

  get startupSeconds() {
    return this.chunkCount * this.measured.startupMicrosecondsPerChunk / 1e6;
  }

  /** Seconds to fetch and pack this much at the measured rate, or null before it is measured. */
  get fillSeconds() {
    return this.measured.fillBytesPerSecond ? this.heldBytes / this.measured.fillBytesPerSecond : null;
  }

  /** The disk a Chrome profile needs for the site to be allowed this much. */
  get chromeDiskBytes() {
    return this.heldBytes / this.usableShare / this.diskShare;
  }

  /**
   * The held size at which reading takes `readShareComfort` of each step on this disk, or
   * Infinity if even the whole weave reads faster. Solves k·x·(1 + x/r) = share for x
   * partitions held, k the share of a step one partition's reads take and r the weave in
   * partitions (exact while x ≤ r, beyond which there is nothing more to hold).
   */
  get readLimitBytes() {
    const readShareAt = (bytes) => this.chunksReadPerStepFor(bytes) * this.measured.readMsPerChunk / (this.stepSeconds * 1000);
    if (readShareAt(this.weaveBytes) <= this.readShareComfort) return Infinity;
    const perPartition = StorageSizing.chunksPerRange * this.measured.readMsPerChunk / (this.stepSeconds * 1000);
    const weavePartitions = this.weaveBytes / StorageSizing.partitionBytes;
    const partitions = weavePartitions * (Math.sqrt(1 + 4 * this.readShareComfort / (perPartition * weavePartitions)) - 1) / 2;
    return partitions * StorageSizing.partitionBytes;
  }

  /**
   * The held sizes at which limits bind, smallest first: [{ name, bytes, explanation }]:
   * the whole weave, and any other limit reached before it. The others are soft: past
   * them the tab still works, with the cost named, and another device (mining for the
   * same address) carries on where this one stops.
   */
  limits() {
    const chunk = ConsensusConstants.DATA_CHUNK_SIZE;
    const { readMsPerChunk, indexBytesPerChunk, startupMicrosecondsPerChunk } = this.measured;
    return [
      { name: 'weave', bytes: this.weaveBytes, explanation: 'the whole weave: nothing more to hold' },
      { name: 'memory', bytes: this.memoryComfortBytes / indexBytesPerChunk * chunk, explanation: `the in-memory index of held chunks passes ${PrettyNumber.bytes(this.memoryComfortBytes)}` },
      { name: 'startup', bytes: this.startupComfortSeconds * 1e6 / startupMicrosecondsPerChunk * chunk, explanation: `listing held chunks at each start takes over ${this.startupComfortSeconds} s` },
      { name: 'reads', bytes: this.readLimitBytes, explanation: `reading takes over ${Math.round(this.readShareComfort * 100)}% of each step on this disk (${readMsPerChunk.toFixed(1)} ms a chunk), so mining falls behind the network` },
    ].filter((limit) => limit.bytes <= this.weaveBytes).sort((left, right) => left.bytes - right.bytes);
  }
}
