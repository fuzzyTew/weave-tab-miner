// src/mining/recall-simulation.js — mining on a simulated clock and a simulated medium, to
// measure how much of an ideal miner's solutions a slow medium keeps with RecallScheduler
// (and without it). Nothing is stored: held data is a stand-in that answers for any byte in
// the partitions it holds.

import { ConsensusConstants } from '../core/constants.js';
import { Sha256 } from '../core/sha256.js';
import { Miner } from './miner.js';
import { StubH0Hasher } from './mining-math.js';
import { RecallScheduler } from './recall-scheduler.js';

export class SimulatedHoldings {
  /**
   * Stands in for HeldStorage (the parts Miner and RecallScheduler use): whole partitions
   * held, with every chunk the same stand-in bytes. The bytes do not matter to the odds:
   * hashes are random either way. Chunks are in memory, so nothing is read, unless
   * `countReads`: then every chunk a step needs counts as read from storage (as from a
   * bucket), for tests of what reading costs.
   */
  constructor(partitionNumbers, { countReads = false } = {}) {
    this.partitionNumbers = new Set(partitionNumbers);
    this.countReads = countReads;
    this.chunk = new Uint8Array(ConsensusConstants.DATA_CHUNK_SIZE).fill(7);
  }

  keyForByte(weaveByte) {
    return this.partitionNumbers.has(Number(weaveByte / ConsensusConstants.PARTITION_SIZE)) ? weaveByte.toString() : null;
  }

  async ensureLoaded(weaveBytes = []) {
    return this.countReads ? new Set(weaveBytes.map((byte) => this.keyForByte(byte)).filter((key) => key !== null)).size : 0;
  }

  chunkForByte(weaveByte) {
    return this.keyForByte(weaveByte) === null ? null : this.chunk;
  }

  firstHeldEnd() {
    return null;
  }
}

export class RecallSimulation {
  /**
   * Mines `stepCount` steps, one a second, of a weave of `partitionCount` partitions, of
   * which `heldPartitions` are held whole. Blocks arrive at random, every
   * `blockIntervalSeconds` on average (drawn from `random`, a function giving [0, 1));
   * a new block makes every earlier step stale. Reading takes the time `medium` says;
   * `readerCount` readers (drives) read at once, each one plan after another, each with
   * its own position. Hashing takes no simulated time.
   *
   * `order` is 'scheduled' (RecallScheduler.next), 'arrival' (first come, first read) or
   * 'instant' (an ideal miner: every range read at once). With `difficultyEase` above 1
   * the real Miner hashes each plan whose ranges were all read in time, at a difficulty
   * made that many times easier, so solutions are counted, not only expected (slower:
   * about 10 ms a plan).
   *
   * Results: { expected (solutions expected from what was read before its step went
   * stale: one-chunk tries need range 1 in time, two-chunk tries both ranges), found
   * (solutions found, with difficultyEase), plansRead (wholly, in time), plansOffered,
   * rangeReads, readSeconds, readBusyShare, stepCount }.
   */
  constructor({ medium, partitionCount, heldPartitions, stepCount, order = 'scheduled', readerCount = 1, blockIntervalSeconds = ConsensusConstants.TARGET_BLOCK_TIME_SECONDS, difficultyEase = 0, random = RecallSimulation.seededRandom(1), networkDiff = RecallSimulation.MAINNET_LIKE_DIFF }) {
    Object.assign(this, { medium, partitionCount, heldPartitions, stepCount, order, readerCount, blockIntervalSeconds, difficultyEase, random, networkDiff });
  }

  /** A difficulty like mainnet's in late 2026 (only ratios matter here). */
  static MAINNET_LIKE_DIFF = (1n << 256n) - (1n << 256n) / 2_000_000_000_000n;

  /**
   * A seeded generator (mulberry32), so a run repeats exactly: tests compare runs, which
   * Math.random would make flaky.
   */
  static seededRandom(seed) {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
      mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed);
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
    };
  }

  /** Block arrival times over the run (a Poisson process), ascending. */
  blockTimes() {
    const times = [];
    for (let time = 0; time < this.stepCount + this.blockIntervalSeconds * 10;) {
      time += -Math.log(1 - this.random()) * this.blockIntervalSeconds;
      times.push(time);
    }
    return times;
  }

  async run() {
    const holdings = new SimulatedHoldings(this.heldPartitions);
    const miner = new Miner({
      identity: { addressBytes: new Uint8Array(32) }, partitionNumbers: this.heldPartitions, storage: holdings, h0Hasher: new StubH0Hasher(),
      testMode: { aimRange1AtHeldData: false, difficultyEase: Math.max(1, this.difficultyEase) },
    });
    const scheduler = new RecallScheduler({ storage: holdings, medium: this.medium, blockIntervalSeconds: this.blockIntervalSeconds });
    const session = { seed: new Uint8Array(48), partitionUpperBound: BigInt(this.partitionCount) * ConsensusConstants.PARTITION_SIZE, networkDiff: this.networkDiff };
    const blocks = this.blockTimes();
    // A step's deadline: the first block after it arrives.
    const deadlineOf = (stepTime) => blocks.find((time) => time > stepTime);
    const results = { expected: 0, found: 0, plansRead: 0, plansOffered: 0, rangeReads: 0, readSeconds: 0, stepCount: this.stepCount };
    const touched = new Set(); // plan entries with any range read, valued at the end
    // Each reader: its position (for the scheduler) and when it is free next (simulated seconds).
    const readers = Array.from({ length: this.readerCount }, () => ({ ...RecallScheduler.newReader(), freeAt: 0 }));
    let blockIndex = 0;

    for (let step = 0; step < this.stepCount; step++) {
      const now = step;
      while (blocks[blockIndex] <= now) {
        // The newest block's step is the last one before it arrived.
        scheduler.dropStepsThrough(Math.floor(blocks[blockIndex]));
        blockIndex++;
      }
      const plans = await miner.planStep(session, step, Sha256.hash(new Uint8Array([step & 255, step >> 8, step >> 16])));
      scheduler.add(plans, { networkDiff: this.networkDiff, nowSeconds: now });
      results.plansOffered += plans.length;
      scheduler.dropOlderThan(this.blockIntervalSeconds * 5, now);

      // Readers take plans until the next step arrives, the earliest free first (the
      // ideal miner reads everything at once).
      for (const reader of readers) reader.freeAt = Math.max(reader.freeAt, now);
      for (;;) {
        const reader = readers.reduce((earliest, candidate) => (candidate.freeAt < earliest.freeAt ? candidate : earliest));
        if (this.order !== 'instant' && reader.freeAt >= now + 1) break;
        const taken = this.order === 'scheduled' ? scheduler.next(reader.freeAt, reader) : scheduler.nextInArrivalOrder(reader.freeAt, reader);
        if (!taken) break;
        const seconds = this.order === 'instant' ? 0 : taken.seconds;
        // The scheduler marked the read finished at its own clock; the ideal reader takes no time.
        if (this.order === 'instant') taken.read.range === 1 ? (taken.read.entry.range1ReadAt = now) : (taken.read.entry.range2ReadAt = now);
        reader.freeAt += seconds;
        results.readSeconds += seconds;
        results.rangeReads++;
        touched.add(taken.read.entry);
        const entry = taken.completedPlan;
        if (!entry) continue;
        const deadline = deadlineOf(entry.arrivedAt);
        if (Math.max(entry.range1ReadAt, entry.range2ReadAt ?? 0) > deadline) continue;
        results.plansRead++;
        if (this.difficultyEase > 1) {
          const report = await miner.tryPlan(entry.plan, session);
          if (report.solution) results.found++;
        }
      }
    }
    for (const entry of touched) {
      const deadline = deadlineOf(entry.arrivedAt);
      const range1InTime = entry.range1ReadAt !== null && entry.range1ReadAt <= deadline;
      const range2InTime = entry.range2ReadAt !== null && entry.range2ReadAt <= deadline;
      results.expected += (range1InTime ? entry.oneChunkValue : 0) + (range1InTime && range2InTime ? entry.twoChunkValue : 0);
    }
    results.readBusyShare = results.readSeconds / (this.stepCount * this.readerCount);
    return results;
  }
}
