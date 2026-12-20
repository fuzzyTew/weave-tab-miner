// src/mining/block-price.js — What mining one block would cost, line by line.
import { ConsensusConstants } from '../core/constants.js';
import { SolutionOdds } from './odds.js';
import { Difficulty } from './difficulty.js';

export class BlockPriceEstimate {
  /**
   * What mining one block would cost when packed chunks are filled into rented machines'
   * reach, kept in a B2-style bucket, and mined by one light machine reading recall ranges
   * back out of the bucket.
   *
   * Costs, each with its theoretical minimum:
   * - fill: dollars per TB of rented machine time (measured; the minimum is packing-bound,
   *   32 RandomX entropies per 1,024-chunk footprint).
   * - storage: dollars per TB-month, billed by the byte-hour (the minimum is exactly this:
   *   the bytes must be held for the whole window).
   * - reads: a step reads one recall range per held partition (H1), and a second only when
   *   the second range falls in held data (H2). "Free egress" covers reads up to
   *   `freeEgressMultiple` × the bytes stored each month; past that, `egressDollarsPerTb`.
   *   Reading only the held second ranges is the minimum.
   * - transactions: free on pay-as-you-go B2 (classes A–C), so the minimum is zero.
   * - miner: the machine that reads and hashes, dollars per hour.
   * - filling: while machines fill for `fillDays`, the bucket grows from empty, so it holds
   *   about half the bytes for that time (the minimum is filling faster).
   *
   * `confidence` picks the window: mining for -ln(1 − confidence) expected waits finds a
   * block with that probability (a Poisson process: 0.95 → about 3 expected waits).
   */
  constructor({
    diff, weaveSize,
    fillDollarsPerTb = 0.5,
    storageDollarsPerTbMonth = 6.95,
    freeEgressMultiple = 3,
    egressDollarsPerTb = 10,
    minerDollarsPerHour = 0.05,
    fillDays = 1,
    confidence = 0.95,
    stepsPerSecond = SolutionOdds.NETWORK_STEPS_PER_SECOND,
  }) {
    Object.assign(this, { diff: BigInt(diff), weaveSize: Number(weaveSize), fillDollarsPerTb, storageDollarsPerTbMonth, freeEgressMultiple, egressDollarsPerTb, minerDollarsPerHour, fillDays, confidence, stepsPerSecond });
  }

  static SECONDS_PER_MONTH = 30 * 86400; // B2 bills TB per 30 days

  /** How many expected waits reach `confidence`. */
  get waits() { return -Math.log(1 - this.confidence); }

  /** The pass chance of one H1 (100× harder) and one H2 hash at this difficulty, scaled for replica 2.9 packing as consensus does. */
  get passChances() {
    return { h1: Difficulty.passProbability(this.diff, true), h2: Difficulty.passProbability(this.diff, false) };
  }

  /** The cost lines of holding `heldBytes` (whole partitions, the cheapest layout) until a block comes at `confidence`. */
  forHeld(heldBytes) {
    const partitionBytes = Number(ConsensusConstants.PARTITION_SIZE);
    const partitionsHeld = heldBytes / partitionBytes;
    const heldFraction = Math.min(1, heldBytes / this.weaveSize);
    const { h1, h2 } = this.passChances;
    const solutionsPerSecond = this.stepsPerSecond * SolutionOdds.solutionsPerStep({ partitionsHeld, heldFractionOfWeave: heldFraction, h1Probability: h1, h2Probability: h2 });
    const expectedSeconds = 1 / solutionsPerSecond;
    const seconds = expectedSeconds * this.waits;
    const months = seconds / BlockPriceEstimate.SECONDS_PER_MONTH;
    const heldTb = heldBytes / 1e12;

    // Reads: every held partition reads its first range each step; its second range only when that lands in held data.
    const rangeBytes = ConsensusConstants.recallRangeSize;
    const readBytesPerSecond = this.stepsPerSecond * partitionsHeld * rangeBytes * (1 + heldFraction);
    const readTbPerMonth = readBytesPerSecond * BlockPriceEstimate.SECONDS_PER_MONTH / 1e12;
    const paidReadTbPerMonth = Math.max(0, readTbPerMonth - this.freeEgressMultiple * heldTb);

    const lines = {
      fill: heldTb * this.fillDollarsPerTb,
      storage: heldTb * this.storageDollarsPerTbMonth * months,
      storageWhileFilling: heldTb / 2 * this.storageDollarsPerTbMonth * this.fillDays * 86400 / BlockPriceEstimate.SECONDS_PER_MONTH,
      reads: paidReadTbPerMonth * this.egressDollarsPerTb * months,
      transactions: 0,
      miner: this.minerDollarsPerHour * seconds / 3600,
    };
    const total = Object.values(lines).reduce((sum, dollars) => sum + dollars, 0);
    return { heldTb, partitionsHeld, expectedDays: expectedSeconds / 86400, windowDays: seconds / 86400, readMiBPerSecond: readBytesPerSecond / 2 ** 20, readsPerStoredMonth: readTbPerMonth / heldTb, lines, total };
  }

  /** The cheapest whole number of partitions (1 … the weave's) and its costs, plus every row tried. */
  cheapest() {
    const partitionBytes = Number(ConsensusConstants.PARTITION_SIZE);
    const most = Math.ceil(this.weaveSize / partitionBytes);
    const rows = [];
    for (let partitions = 1; partitions <= most; partitions++) rows.push({ partitions, ...this.forHeld(Math.min(partitions * partitionBytes, this.weaveSize)) });
    const best = rows.reduce((cheapest, row) => (row.total < cheapest.total ? row : cheapest));
    return { best, rows };
  }
}
