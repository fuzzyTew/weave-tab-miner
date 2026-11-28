// src/mining/odds.js — How long a solution takes on average, and why.
// Part of the library split from the original src/mining/; see README.md "Layout".
import { ConsensusConstants } from '../core/constants.js';
import { PrettyNumber } from '../core/pretty-number.js';
import { Difficulty } from './difficulty.js';

export class SolutionOdds {
  /**
   * Expected waiting time for a real solution with the storage held, from the same rules
   * the miner applies. Each partition mined gives its own range 1 each step; each held
   * nonce there gives an H1 try (100 times harder), plus an H2 try when its range-2
   * location is also held. `partitionNumbers` are the partitions mined (Miner's).
   */
  static NETWORK_STEPS_PER_SECOND = 1; // the VDF difficulty is retargeted toward one step a second

  /**
   * `partitionsHeld` is the held share of each mined partition, summed: 0.5 for half of
   * one, 2 for two whole ones.
   */
  static rates({ storage, partitionNumbers, session }) {
    const partitionWindow = SolutionOdds.partitionWindow(session);
    return {
      partitionsHeld: partitionNumbers.reduce((total, partitionNumber) => total + storage.bytesInPartition(partitionNumber), 0) / partitionWindow,
      heldFractionOfWeave: storage.byteCount / Number(session.partitionUpperBound),
      h1Probability: Difficulty.passProbability(session.networkDiff, true),
      h2Probability: Difficulty.passProbability(session.networkDiff, false),
    };
  }

  /** A partition's size, or the whole weave while it is smaller than one. */
  static partitionWindow(session) {
    return Number(session.partitionUpperBound < ConsensusConstants.PARTITION_SIZE ? session.partitionUpperBound : ConsensusConstants.PARTITION_SIZE);
  }

  static solutionsPerStep({ partitionsHeld, heldFractionOfWeave, h1Probability, h2Probability }) {
    return ConsensusConstants.noncesPerRecallRange * partitionsHeld * (h1Probability + heldFractionOfWeave * h2Probability);
  }

  static expectedSecondsPerSolution({ storage, partitionNumbers, session, stepsPerSecond = SolutionOdds.NETWORK_STEPS_PER_SECOND }) {
    const perStep = SolutionOdds.solutionsPerStep(SolutionOdds.rates({ storage, partitionNumbers, session }));
    return perStep > 0 ? 1 / (perStep * stepsPerSecond) : Infinity;
  }

  /**
   * Whole partitions to hold for an expected wait of `seconds` at the network's pace, and
   * their bytes. Holding S whole partitions of a weave of W bytes gives each step
   * n·S·(p1 + (S·P/W)·p2) expected solutions (n nonces a range, P a partition's bytes, p1
   * and p2 the pass chances): a quadratic in S, solved here. Approximation: held
   * partitions are taken as full and the weave as fixed.
   */
  static storageForWait({ seconds, session, stepsPerSecond = SolutionOdds.NETWORK_STEPS_PER_SECOND }) {
    const { h1Probability, h2Probability } = SolutionOdds.rates({ storage: { bytesInPartition: () => 0, byteCount: 0 }, partitionNumbers: [], session });
    const nonces = ConsensusConstants.noncesPerRecallRange;
    const partitionShare = SolutionOdds.partitionWindow(session) / Number(session.partitionUpperBound);
    const target = 1 / (seconds * stepsPerSecond);
    // a·S² + b·S − target = 0
    const quadratic = nonces * partitionShare * h2Probability;
    const linear = nonces * h1Probability;
    const partitions = (-linear + Math.sqrt(linear * linear + 4 * quadratic * target)) / (2 * quadratic);
    return { partitions, bytes: partitions * SolutionOdds.partitionWindow(session) };
  }

  /**
   * Why the wait is as long as it is, as factors that multiply: the wait of a miner that
   * holds one whole partition and the whole weave at the network's pace, times one factor
   * per shortfall. Each factor is how many times shorter the wait would be if only that
   * shortfall were removed; all of them together give the wait itself.
   *
   * `quotaBytes` (optional) is how much this browser lets the tab store; with it, the
   * storage factor also says how far the tab itself could bring it down.
   */
  static waitBreakdown({ storage, partitionNumbers, session, stepsPerSecond = SolutionOdds.NETWORK_STEPS_PER_SECOND, quotaBytes = null }) {
    const rates = SolutionOdds.rates({ storage, partitionNumbers, session });
    const fullSpeedPerStep = SolutionOdds.solutionsPerStep({ ...rates, partitionsHeld: 1, heldFractionOfWeave: 1 });
    const fullSpeedSeconds = 1 / (fullSpeedPerStep * SolutionOdds.NETWORK_STEPS_PER_SECOND);
    const partitionWindow = SolutionOdds.partitionWindow(session);
    const factors = [];

    const held = partitionNumbers.filter((partitionNumber) => storage.bytesInPartition(partitionNumber) > 0)
      .map((partitionNumber) => `${(storage.bytesInPartition(partitionNumber) / partitionWindow * 100).toPrecision(2)}% of partition ${partitionNumber}`);
    let storageNote = held.length ? `holding ${held.join(', ')}` : `holding nothing of partition ${partitionNumbers.join(', ')}`;
    if (held.length > 1) storageNote += ` (${rates.partitionsHeld.toPrecision(2)} partitions' worth, each mined every step)`;
    if (quotaBytes) {
      const mostHeld = Math.min(quotaBytes, partitionWindow);
      storageNote += `; this browser allows about ${PrettyNumber.bytes(quotaBytes)}, so the most this tab could reach is ×${PrettyNumber.factor(partitionWindow / mostHeld)}`;
    }
    factors.push({ name: 'storage', multiplier: rates.partitionsHeld > 0 ? 1 / rates.partitionsHeld : Infinity, explanation: storageNote });

    const withCoverage = rates.h1Probability + rates.heldFractionOfWeave * rates.h2Probability;
    factors.push({ name: 'coverage', multiplier: (rates.h1Probability + rates.h2Probability) / withCoverage,
      explanation: `two-chunk tries need range 2 held too, which happens ${(rates.heldFractionOfWeave * 100).toPrecision(2)}% of the time; they pass 100× more often than one-chunk tries` });

    factors.push({ name: 'VDF pace', multiplier: SolutionOdds.NETWORK_STEPS_PER_SECOND / stepsPerSecond,
      explanation: `${stepsPerSecond >= 1 ? 'keeping up with' : `${(1 / stepsPerSecond).toFixed(1)} s per step against`} the network's one step a second` });

    const seconds = factors.reduce((product, factor) => product * factor.multiplier, fullSpeedSeconds);
    return { fullSpeedSeconds, factors, seconds };
  }

  /**
   * The chance that one step's range 1 touches any held chunk, so that at least one
   * one-chunk try happens. Range 1 starts uniformly in the partition and covers
   * RECALL_RANGE bytes; it touches a held chunk ending at e when it starts within
   * (e - chunk - range, e). The union of those windows over all held chunks, divided by
   * the partition, is the chance. Held chunks next to each other share windows, so this
   * depends on where the chunks are, not only how many. Over several partitions (each
   * with its own range 1 every step), the chance that any one is touched.
   */
  static heldRangeHitChance({ storage, partitionNumbers, session }) {
    const missEvery = partitionNumbers.reduce((product, partitionNumber) => product * (1 - SolutionOdds.partitionHitChance({ storage, partitionNumber, session })), 1);
    return 1 - missEvery;
  }

  /** heldRangeHitChance for one partition, reused while nothing is added (see below). */
  static partitionHitChance({ storage, partitionNumber, session }) {
    // The walk below sorts every held offset: seconds at millions of chunks. So the answer
    // is kept per storage and reused until chunks are added, and with many chunks held, for
    // at least HIT_CHANCE_REUSE_MS after that too (it moves slowly once much is held).
    // Updating the covered length as each chunk arrives would make it O(1) per chunk.
    const cached = SolutionOdds.hitChanceCache.get(storage)?.get(partitionNumber);
    const window = String(session.partitionUpperBound);
    const reusable = cached && cached.window === window
      && (cached.changeCount === storage.changeCount
        || (storage.chunkCount > SolutionOdds.HIT_CHANCE_MANY_CHUNKS && performance.now() - cached.at < SolutionOdds.HIT_CHANCE_REUSE_MS));
    if (reusable) return cached.chance;
    const chance = SolutionOdds.walkHeldRangeHitChance({ storage, partitionNumber, session });
    if (!SolutionOdds.hitChanceCache.has(storage)) SolutionOdds.hitChanceCache.set(storage, new Map());
    SolutionOdds.hitChanceCache.get(storage).set(partitionNumber, { window, changeCount: storage.changeCount, at: performance.now(), chance });
    return chance;
  }

  static hitChanceCache = new WeakMap(); // storage -> Map partition number -> cached answer
  static HIT_CHANCE_MANY_CHUNKS = 100_000;
  static HIT_CHANCE_REUSE_MS = 60_000;

  /** heldRangeHitChance's walk over every held offset, uncached. */
  static walkHeldRangeHitChance({ storage, partitionNumber, session }) {
    const partitionStart = BigInt(partitionNumber) * ConsensusConstants.PARTITION_SIZE;
    const window = Number(session.partitionUpperBound < ConsensusConstants.PARTITION_SIZE ? session.partitionUpperBound : ConsensusConstants.PARTITION_SIZE);
    const reach = ConsensusConstants.DATA_CHUNK_SIZE + ConsensusConstants.recallRangeSize;
    const ends = [...storage.heldEndsInPartition(partitionNumber)].map((end) => Number(end - partitionStart));
    let covered = 0;
    let runStart = null;
    let runEnd = null;
    for (const end of ends) {
      const start = Math.max(0, end - reach);
      if (runEnd !== null && start <= runEnd) {
        runEnd = Math.max(runEnd, end);
      } else {
        if (runEnd !== null) covered += runEnd - runStart;
        runStart = start;
        runEnd = end;
      }
    }
    if (runEnd !== null) covered += runEnd - runStart;
    return Math.min(1, covered / window);
  }

  /**
   * The same estimate for a group pooling `storedBytes` of distinct data under one
   * address, packed in whole partitions (the best case for the squared bonus).
   */
  static forPooledStorage({ storedBytes, session, stepsPerSecond = SolutionOdds.NETWORK_STEPS_PER_SECOND }) {
    const partitionsCovered = storedBytes / Number(ConsensusConstants.PARTITION_SIZE);
    const weaveFraction = Math.min(1, storedBytes / Number(session.partitionUpperBound));
    const h1Probability = Difficulty.passProbability(session.networkDiff, true);
    const h2Probability = Difficulty.passProbability(session.networkDiff, false);
    const solutionsPerSecond = partitionsCovered * ConsensusConstants.noncesPerRecallRange * (h1Probability + weaveFraction * h2Probability) * stepsPerSecond;
    const winstonPerSecond = solutionsPerSecond * Number(session.blockRewardWinston);
    return { secondsPerBlock: solutionsPerSecond > 0 ? 1 / solutionsPerSecond : Infinity, arPerDay: (winstonPerSecond * 86_400) / 1e12 };
  }

  /**
   * Average days until a pool member's earnings, after the pool's fee, reach the pool's
   * payout threshold. With PPLNS (pay per last N shares) this is the long-run average; the
   * pool pays only when it finds a block, so real payouts come in lumps around it.
   */
  static daysToPayout({ memberArPerDay, feeFraction, thresholdAr }) {
    const keptPerDay = memberArPerDay * (1 - feeFraction);
    return keptPerDay > 0 ? thresholdAr / keptPerDay : Infinity;
  }
}
