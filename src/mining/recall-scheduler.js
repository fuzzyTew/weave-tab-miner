// src/mining/recall-scheduler.js — which recall range to read next when storage cannot read
// them all: the one giving the most expected solutions per second of reading, from where a
// reader is now. Lets slow media (hard drives, flash sticks, disc libraries) mine well by
// reading what pays most first, in an order the medium reads quickly.

import { ConsensusConstants } from '../core/constants.js';
import { Difficulty } from './difficulty.js';
import { MiningMath } from './mining-math.js';

export class RecallScheduler {
  /**
   * Each VDF step, every partition mined gives a recall plan (Miner.planStep: H0, then
   * range 1 in that partition and range 2 anywhere in the weave). Reading range 1's held
   * chunks gives one-chunk (H1) tries; reading range 2's too gives two-chunk (H2) tries
   * where both partners are held, which pass about 100 times as often. H2 is built from
   * H1, so range 2 is worth nothing without range 1.
   *
   * A plan's value is its expected solutions: one-chunk tries times their pass chance,
   * plus two-chunk tries times theirs. It is worth that only until a new block makes its
   * step stale; blocks come about every `blockIntervalSeconds` at random, so value read
   * `t` seconds after the step arrived keeps exp(-t / interval) of itself.
   *
   * The two ranges are read separately (each a "range read"), so a reader that has just
   * paid to reach a place (a disc swapped in, a head moved) reads every waiting range
   * there before moving on. A range read's value is what it adds: range 1 gives the
   * one-chunk value, plus the two-chunk value if range 2 is already read; range 2 gives
   * the two-chunk value if range 1 is already read. Before its partner is read, a range
   * counts half the two-chunk value, an even split between the two reads it needs.
   *
   * next() picks the range read with the most kept value per second of cost from the
   * reader's position (a greedy choice of the best value density, as for a knapsack with
   * deadlines). So plans whose range 2 is held come first (about 101 times the value
   * for twice the reading), and nearby reads come before far ones of similar value: an
   * elevator order emerges rather than being imposed. A plan is ready to hash
   * (`completedPlan`) once its range 1 and any needed range 2 are read. With fast storage
   * every range is read each step and the order does not matter.
   *
   * Cost of choosing: each next() scans every waiting range read (O(n)); plans older than
   * a few block intervals are dropped (dropOlderThan), keeping n near partitions × steps
   * per interval × 2. An index by position would make each choice O(log n).
   */
  static BLOCK_INTERVAL_SECONDS = 120;

  /** The share of the two-chunk value a range read counts before its partner is read. */
  static UNPAIRED_SHARE = 0.5;

  /**
   * `storage` answers keyForByte (held or not: HeldStorage, or a stand-in); `medium` is a
   * StorageMedium. `blockIntervalSeconds` is the network's mean time between blocks;
   * `unpairedShare` is the share of the two-chunk value a range counts before its partner is read.
   */
  constructor({ storage, medium, blockIntervalSeconds = RecallScheduler.BLOCK_INTERVAL_SECONDS, unpairedShare = RecallScheduler.UNPAIRED_SHARE }) {
    Object.assign(this, { storage, medium, blockIntervalSeconds, unpairedShare });
    this.waiting = []; // range reads not yet taken
    this.reader = RecallScheduler.newReader(); // the one reader, unless the caller has several
  }

  /**
   * A reader: one read position (a drive, or a robot arm with its drive). Media with
   * several read at once; give next() each one's reader. `position` is the weave byte where
   * its last read ended (BigInt), or null.
   */
  static newReader() {
    return { position: null };
  }

  get waitingCount() {
    return this.waiting.length;
  }

  /**
   * What a plan offers: { range1Runs, range2Runs (contiguous runs of held chunks:
   * [{ start, bytes }]), oneChunkTries, twoChunkTries, oneChunkValue, twoChunkValue }.
   * Range-2 chunks count only where their range-1 partners are held.
   */
  static assess(plan, storage, networkDiff) {
    const chunk = ConsensusConstants.DATA_CHUNK_SIZE;
    const subChunkCount = ConsensusConstants.SUB_CHUNK_COUNT;
    const chunksPerRange = ConsensusConstants.noncesPerRecallRange / subChunkCount;
    const range1Held = [];
    const range2Held = [];
    for (let index = 0; index < chunksPerRange; index++) {
      const [byte1] = MiningMath.recallByteForNonce(plan.range1Start, index * subChunkCount);
      const [byte2] = MiningMath.recallByteForNonce(plan.range2Start, index * subChunkCount);
      const held1 = storage.keyForByte(byte1) !== null;
      range1Held.push(held1);
      range2Held.push(held1 && storage.keyForByte(byte2) !== null);
    }
    const oneChunkTries = range1Held.filter(Boolean).length * subChunkCount;
    const twoChunkTries = range2Held.filter(Boolean).length * subChunkCount;
    return {
      range1Runs: RecallScheduler.heldRuns(plan.range1Start, range1Held, chunk),
      range2Runs: RecallScheduler.heldRuns(plan.range2Start, range2Held, chunk),
      oneChunkTries, twoChunkTries,
      oneChunkValue: oneChunkTries * Difficulty.passProbability(networkDiff, true),
      twoChunkValue: twoChunkTries * Difficulty.passProbability(networkDiff, false),
    };
  }

  /** Contiguous runs of held chunks in a range: [{ start, bytes }]. */
  static heldRuns(rangeStart, held, chunk) {
    const runs = [];
    held.forEach((isHeld, index) => {
      if (!isHeld) return;
      const start = rangeStart + BigInt(index * chunk);
      const last = runs.at(-1);
      if (last && last.start + BigInt(last.bytes) === start) last.bytes += chunk;
      else runs.push({ start, bytes: chunk });
    });
    return runs;
  }

  /**
   * Queues a step's plans that hold anything, arriving at `nowSeconds`. Each becomes an
   * entry { plan, ...assess(), value, needsRange2, arrivedAt, range1ReadAt, range2ReadAt }
   * (read times null until read) with one or two range reads waiting.
   */
  add(plans, { networkDiff, nowSeconds }) {
    for (const plan of plans) {
      const entry = { plan, ...RecallScheduler.assess(plan, this.storage, networkDiff), arrivedAt: nowSeconds, range1ReadAt: null, range2ReadAt: null };
      if (!entry.oneChunkTries) continue;
      entry.value = entry.oneChunkValue + entry.twoChunkValue;
      entry.needsRange2 = entry.twoChunkTries > 0;
      this.waiting.push({ entry, range: 1, runs: entry.range1Runs });
      if (entry.needsRange2) this.waiting.push({ entry, range: 2, runs: entry.range2Runs });
    }
  }

  /** Drops plans for steps at or before `stepNumber` (a new block's step: they can no longer win). */
  dropStepsThrough(stepNumber) {
    this.waiting = this.waiting.filter((read) => read.entry.plan.stepNumber > stepNumber);
  }

  /** Drops plans waiting longer than `seconds` (worth too little to keep scanning). */
  dropOlderThan(seconds, nowSeconds) {
    this.waiting = this.waiting.filter((read) => nowSeconds - read.entry.arrivedAt <= seconds);
  }

  /** Seconds to read a range read's runs in order from `fromByte`, and where reading ends. */
  readCost(read, fromByte) {
    let position = fromByte;
    let seconds = 0;
    for (const run of read.runs) {
      seconds += this.medium.readSeconds(position, run.start, run.bytes);
      position = run.start + BigInt(run.bytes);
    }
    return { seconds, endPosition: position };
  }

  /** What a range read adds, before decay (see the class). */
  addedValue(read) {
    const { entry } = read;
    const partnerRead = read.range === 1 ? entry.range2ReadAt !== null : entry.range1ReadAt !== null;
    const twoChunkShare = partnerRead ? 1 : this.unpairedShare;
    return (read.range === 1 ? entry.oneChunkValue : 0) + entry.twoChunkValue * twoChunkShare;
  }

  /** `value` as kept when read at `finishSeconds`, having arrived at `arrivedAt`. */
  kept(value, arrivedAt, finishSeconds) {
    return value * Math.exp(-(finishSeconds - arrivedAt) / this.blockIntervalSeconds);
  }

  /**
   * Takes the best range read for `reader` at `nowSeconds` and marks it read when it
   * would finish: { read, seconds (its cost), finishedAt, completedPlan (the entry, when
   * this read makes its plan ready to hash, else null) }, or null when none waits.
   * Moves the reader to where the read ends.
   */
  next(nowSeconds, reader = this.reader) {
    let best = null;
    for (const [index, read] of this.waiting.entries()) {
      const cost = this.readCost(read, reader.position);
      const density = this.kept(this.addedValue(read), read.entry.arrivedAt, nowSeconds + cost.seconds) / Math.max(cost.seconds, 1e-9);
      if (!best || density > best.density) best = { index, cost, density };
    }
    return best ? this.take(best.index, best.cost, nowSeconds, reader) : null;
  }

  /** Takes the oldest range read (first come, first read), for comparison with next(). */
  nextInArrivalOrder(nowSeconds, reader = this.reader) {
    if (!this.waiting.length) return null;
    return this.take(0, this.readCost(this.waiting[0], reader.position), nowSeconds, reader);
  }

  take(index, cost, nowSeconds, reader) {
    const [read] = this.waiting.splice(index, 1);
    const finishedAt = nowSeconds + cost.seconds;
    reader.position = cost.endPosition;
    const { entry } = read;
    if (read.range === 1) entry.range1ReadAt = finishedAt;
    else entry.range2ReadAt = finishedAt;
    const ready = entry.range1ReadAt !== null && (!entry.needsRange2 || entry.range2ReadAt !== null);
    return { read, seconds: cost.seconds, finishedAt, completedPlan: ready ? entry : null };
  }
}
