// src/mining/miner.js — The miner: one VDF step tried against held data, in every partition
// mined.
import { Bytes } from '../core/bytes.js';
import { ConsensusConstants } from '../core/constants.js';
import { Difficulty } from './difficulty.js';
import { HeldStorage } from './held-storage.js';
import { MiningMath } from './mining-math.js';

export class Miner {
  /**
   * One mining node: for each VDF step and each partition in `partitionNumbers` it
   * computes H0 and finds both recall ranges (a recall plan), then for every nonce whose
   * data it holds computes H1 (and H2 if it also holds the range-2 data), checking each
   * against the network difficulty. Planning is cheap (one RandomX hash) and trying
   * reads storage, so the two are separate steps (planStep, tryPlan): a scheduler can
   * plan every partition's ranges first and read them in the order that pays best
   * (RecallScheduler). mineStep does both, every partition in turn.
   *
   * Each report carries a `trace`: the intermediate values of the step, for checking by
   * hand against the node source (see src/core/citations.js).
   *
   * testMode exists only to exercise the H1/H2 path, which real data reaches about
   * never: aimRange1AtHeldData moves range 1 onto held data, and difficultyEase
   * multiplies the pass probability (infinity: every hash passes). Results found with it
   * are not solutions on the mainnet, but are on a network whose rules allow the same
   * (NetworkRules.minerAllowance, as on a localnet).
   *
   * Shares: with `shareOdds` set (a power of two, CloudShare), every hash in the top one
   * in `shareOdds` that is not a solution goes in the report's `shares`, at most
   * `maxSharesPerStep` of them, so a pool can count work that falls short of a block.
   * Hashes found with test settings are never shares. shareOdds may change between steps.
   */
  constructor({ identity, partitionNumbers, storage, h0Hasher, testMode = { aimRange1AtHeldData: false, difficultyEase: 1 }, shareOdds = null, maxSharesPerStep = 8 }) {
    Object.assign(this, { identity, partitionNumbers, storage, h0Hasher, testMode, shareOdds, maxSharesPerStep });
  }

  /** Whether `hash` is a share at `odds`: in the top one in `odds` of all hashes (its value as a number above MAX_DIFF − MAX_DIFF / odds). */
  static isShare(hash, odds) {
    const maxDiff = ConsensusConstants.MAX_DIFF;
    return Bytes.toBigInt(hash) > maxDiff - maxDiff / BigInt(odds);
  }

  /** Notes `hash` in `report.shares` when it is one (and shares are being kept); the solution check comes first. */
  noteShare(report, share) {
    if (!this.shareOdds || this.testMode.difficultyEase !== 1 || this.testMode.aimRange1AtHeldData) return;
    if (report.shares.length < this.maxSharesPerStep && Miner.isShare(share.hash, this.shareOdds)) report.shares.push({ ...share, odds: this.shareOdds });
  }

  /**
   * The hashes at one nonce: { recallByte1, recallByte2, subChunkIndex, h1, h2 }, from
   * the two recall chunks (packed, as HeldStorage keeps them); h2 is null without chunk 2,
   * and the whole is null without chunk 1. Mining and checking another member's share
   * both use it, so they cannot drift apart.
   */
  static hashesAt({ h0, range1Start, range2Start, nonce, chunk1, chunk2 }) {
    const [recallByte1, subChunkIndex] = MiningMath.recallByteForNonce(range1Start, nonce);
    const subChunk1 = HeldStorage.subChunkOf(chunk1, subChunkIndex);
    if (!subChunk1) return null;
    const h1 = MiningMath.h1(h0, nonce, subChunk1);
    const [recallByte2] = MiningMath.recallByteForNonce(range2Start, nonce);
    const subChunk2 = HeldStorage.subChunkOf(chunk2, subChunkIndex);
    const h2 = subChunk2 ? MiningMath.h2(h1.hash, subChunk2, h0) : null;
    return { recallByte1, recallByte2, subChunkIndex, h1, h2 };
  }

  easedPasses(hash, isOneChunkSolution, networkDiff) {
    if (this.testMode.difficultyEase === 1) return Difficulty.passes(hash, isOneChunkSolution, networkDiff);
    // Every hash passes (a network that does not check the difficulty, as a localnet).
    if (this.testMode.difficultyEase === Number.POSITIVE_INFINITY) return true;
    const probability = Math.min(1, Difficulty.passProbability(networkDiff, isOneChunkSolution) * this.testMode.difficultyEase);
    const hashFraction = Number(Bytes.toBigInt(hash.subarray(0, 8))) / 2 ** 64;
    return hashFraction > 1 - probability;
  }

  /**
   * Every partition's recall plan for one step: { stepNumber, partitionNumber, h0,
   * range1Start, range2Start, trace, h0Ms }. No storage is read.
   */
  async planStep(session, stepNumber, vdfOutput) {
    const plans = [];
    for (const partitionNumber of this.partitionNumbers) plans.push(await this.planPartition(session, stepNumber, vdfOutput, partitionNumber));
    return plans;
  }

  async planPartition(session, stepNumber, vdfOutput, partitionNumber) {
    const startedAt = performance.now();
    const packingDifficulty = ConsensusConstants.REPLICA_2_9_PACKING_DIFFICULTY;
    const h0Preimage = MiningMath.h0Preimage(vdfOutput, partitionNumber, session.seed, this.identity.addressBytes, packingDifficulty);
    const h0 = await this.h0Hasher.hash(h0Preimage);
    let [range1Start, range2Start] = MiningMath.recallRangeStarts(h0, partitionNumber, session.partitionUpperBound);
    if (this.testMode.aimRange1AtHeldData) {
      // The held chunk's last byte: inside it whatever its size (a small chunk below the
      // strict data split threshold starts later than one chunk size before its end).
      const firstHeld = this.storage.firstHeldEnd();
      if (firstHeld !== null) range1Start = firstHeld - 1n;
    }
    const trace = {
      vdfOutput, partitionNumber, seed: session.seed.subarray(0, 32), address: this.identity.addressBytes,
      packingDifficulty, h0Preimage, h0, h0IsStub: this.h0Hasher.isStub, range1Start, range2Start, firstHeldNonce: null,
    };
    return { stepNumber, partitionNumber, h0, range1Start, range2Start, trace, h0Ms: performance.now() - startedAt };
  }

  /**
   * Tries every partition's plan for one step, in turn, stopping at a solution. The
   * report has the solving partition's fields (else the first's), counts summed over
   * all, and each partition's own report in `partitionReports`.
   */
  async mineStep(session, stepNumber, vdfOutput) {
    const startedAt = performance.now();
    const partitionReports = [];
    for (const plan of await this.planStep(session, stepNumber, vdfOutput)) {
      const report = await this.tryPlan(plan, session);
      partitionReports.push(report);
      if (report.solution) break;
    }
    return Miner.mergedReport(partitionReports, performance.now() - startedAt);
  }

  /**
   * One report for several tried plans: the solving one's fields (else the first's),
   * counts and timings summed, each in `partitionReports`; totalMs as given.
   */
  static mergedReport(partitionReports, totalMs) {
    const main = partitionReports.find((report) => report.solution) ?? partitionReports[0];
    const sum = (field) => partitionReports.reduce((total, report) => total + report[field], 0);
    const sumTiming = (field) => partitionReports.reduce((total, report) => total + report.timings[field], 0);
    return {
      ...main, noncesTried: sum('noncesTried'), h2Tried: sum('h2Tried'), partitionReports,
      // Each share with the step it was mined at (a plan left waiting may be tried at a later step).
      shares: partitionReports.flatMap((report) => report.shares.map((share) => ({ ...share, partitionNumber: report.partitionNumber, stepNumber: report.stepNumber, vdfOutput: report.trace.vdfOutput }))),
      timings: { h0Ms: sumTiming('h0Ms'), loadMs: sumTiming('loadMs'), hashMs: sumTiming('hashMs'), chunksRead: sumTiming('chunksRead'), totalMs },
    };
  }

  /** A report for a plan tried on nothing (no held data), so a step still reports its H0 and ranges. */
  static emptyReport(plan) {
    const { stepNumber, partitionNumber, h0, range1Start, range2Start, trace, h0Ms } = plan;
    return { stepNumber, partitionNumber, h0, range1Start, range2Start, noncesTried: 0, h2Tried: 0, solution: null, shares: [], trace, timings: { h0Ms, loadMs: 0, hashMs: 0, chunksRead: 0, totalMs: h0Ms } };
  }

  /**
   * Reads a plan's held chunks and tries its nonces: { stepNumber, partitionNumber, h0,
   * range1Start, range2Start, noncesTried, h2Tried, solution, trace, timings }.
   */
  async tryPlan(plan, session) {
    const startedAt = performance.now();
    const { stepNumber, partitionNumber, h0, range1Start, range2Start, trace } = plan;
    // Where this step's time went, for the page's pace report.
    const timings = { h0Ms: plan.h0Ms, loadMs: 0, hashMs: 0, chunksRead: 0 };
    const report = { stepNumber, partitionNumber, h0, range1Start, range2Start, noncesTried: 0, h2Tried: 0, solution: null, shares: [], trace, timings };

    // Nonces run chunk by chunk (32 sub-chunks each), so a step needs only one chunk of
    // each range in memory at a time; held chunks may be on disk only
    // (HeldStorage.ensureLoaded). The next pair is read while this one is hashed.
    const subChunkCount = ConsensusConstants.SUB_CHUNK_COUNT;
    const chunksPerRange = ConsensusConstants.noncesPerRecallRange / subChunkCount;
    // Range 2's chunk only where range 1's is held: H2 is built from H1, so alone it gives nothing.
    const chunkPairBytes = (chunk) => {
      const [byte1, byte2] = [range1Start, range2Start].map((start) => MiningMath.recallByteForNonce(start, chunk * subChunkCount)[0]);
      return this.storage.keyForByte(byte1) === null ? [] : [byte1, byte2];
    };
    // A store that reads many chunks in one call (runs kept together, read by range) gets the
    // step's whole recall ranges at once: two requests instead of one per chunk.
    let pending = this.storage.loadChunks
      ? this.storage.ensureLoaded(Array.from({ length: chunksPerRange }, (_, chunk) => chunkPairBytes(chunk)).flat())
      : this.storage.ensureLoaded(chunkPairBytes(0));
    for (let chunk = 0; chunk < chunksPerRange && !report.solution; chunk++) {
      const loadStarted = performance.now();
      timings.chunksRead += await pending;
      timings.loadMs += performance.now() - loadStarted;
      // Pin this pair while the next is read: reading may push older chunks out of memory.
      const pinned = chunkPairBytes(chunk).map((byte) => this.storage.chunkForByte(byte));
      pending = chunk + 1 < chunksPerRange ? this.storage.ensureLoaded(chunkPairBytes(chunk + 1)) : Promise.resolve(0);

      const hashStarted = performance.now();
      for (let nonce = chunk * subChunkCount; nonce < (chunk + 1) * subChunkCount; nonce++) {
        const hashes = Miner.hashesAt({ h0, range1Start, range2Start, nonce, chunk1: pinned[0], chunk2: pinned[1] });
        if (!hashes) continue;
        const { recallByte1, recallByte2, subChunkIndex, h1, h2 } = hashes;

        report.noncesTried++;
        if (!trace.firstHeldNonce) trace.firstHeldNonce = { nonce, recallByte1, recallByte2, subChunkIndex, h1, h2 };

        if (this.easedPasses(h1.hash, true, session.networkDiff)) {
          report.solution = { kind: 'one-chunk (H1)', nonce, hash: h1.hash, recallByte1 };
          break;
        }
        this.noteShare(report, { kind: 'H1', nonce, hash: h1.hash, recallByte1 });
        if (!h2) continue;

        report.h2Tried++;
        if (this.easedPasses(h2.hash, false, session.networkDiff)) {
          report.solution = { kind: 'two-chunk (H2)', nonce, hash: h2.hash, recallByte1, recallByte2 };
          break;
        }
        this.noteShare(report, { kind: 'H2', nonce, hash: h2.hash, recallByte1, recallByte2 });
      }
      timings.hashMs += performance.now() - hashStarted;
    }
    timings.chunksRead += await pending;
    timings.totalMs = plan.h0Ms + performance.now() - startedAt;
    return report;
  }
}
