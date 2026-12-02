// src/blocks/adjustments.js — the block fields the protocol re-estimates now and then: the
// mining difficulty every 10 blocks (ar_retarget) and the storage price every 50
// (ar_pricing:recalculate_price_per_gib_minute). Rules for new blocks only: every fork
// so far is past, so the special cases at fork heights are left out.
import { Denomination } from '../core/denomination.js';
import { ConsensusConstants } from '../core/constants.js';

export class DifficultyRetarget {
  /**
   * Every RETARGET_BLOCKS heights the difficulty scales so those blocks would have taken
   * the target block time (ConsensusConstants.TARGET_BLOCK_TIME_SECONDS) each, unless they already took within one block time of it
   * (ar_retarget:calculate_difficulty/4). The retarget block's last_retarget is its own
   * timestamp. A localnet keeps the difficulty but still moves last_retarget.
   */
  static RETARGET_BLOCKS = 10;
  /** arweave_lib_constants:get_max_timestamp_deviation (formerly ar_block): JOIN_CLOCK_TOLERANCE · 2 + CLOCK_DRIFT_MAX, seconds. */
  static MAX_TIMESTAMP_DEVIATION = 35n;
  /** ar_difficulty:min_difficulty from fork 2.6: switch_to_linear_diff(2). */
  static MIN_DIFF = ConsensusConstants.MAX_DIFF - (1n << 254n);

  static isRetargetHeight(height) {
    return height % DifficultyRetarget.RETARGET_BLOCKS === 0 && height !== 0;
  }

  /**
   * ar_difficulty:scale_diff: the chance of beating the difficulty, MAX_DIFF − diff, scaled
   * by divisor/dividend, kept within [MIN_DIFF, MAX_DIFF − 1].
   */
  static scaleDiff(diff, dividend, divisor) {
    const scaled = ConsensusConstants.MAX_DIFF - (ConsensusConstants.MAX_DIFF - diff) * divisor / dividend;
    return scaled < DifficultyRetarget.MIN_DIFF ? DifficultyRetarget.MIN_DIFF : scaled > ConsensusConstants.MAX_DIFF - 1n ? ConsensusConstants.MAX_DIFF - 1n : scaled;
  }

  /** { diff, last_retarget } (strings and a number, as block JSON) of a block at `height`. */
  static fields({ height, parent, timestamp, difficultyRetargets = true }) {
    if (!DifficultyRetarget.isRetargetHeight(height)) return { diff: parent.diff, last_retarget: parent.last_retarget };
    if (!difficultyRetargets) return { diff: parent.diff, last_retarget: timestamp };
    const targetTime = BigInt(DifficultyRetarget.RETARGET_BLOCKS) * BigInt(ConsensusConstants.TARGET_BLOCK_TIME_SECONDS);
    const elapsed = BigInt(timestamp) - BigInt(parent.last_retarget);
    const actualTime = elapsed > DifficultyRetarget.MAX_TIMESTAMP_DEVIATION ? elapsed : DifficultyRetarget.MAX_TIMESTAMP_DEVIATION;
    const withinTolerance = actualTime < targetTime + BigInt(ConsensusConstants.TARGET_BLOCK_TIME_SECONDS) && actualTime > targetTime - BigInt(ConsensusConstants.TARGET_BLOCK_TIME_SECONDS);
    const diff = withinTolerance ? BigInt(parent.diff) : DifficultyRetarget.scaleDiff(BigInt(parent.diff), targetTime, actualTime);
    return { diff: diff.toString(), last_retarget: timestamp };
  }
}

export class PriceAdjustment {
  /**
   * Every PRICE_ADJUSTMENT_FREQUENCY heights the scheduled storage price takes effect, and
   * a new one is scheduled: the network's estimated cost of storage
   * (`estimatedPricePerGibMinute`), averaged a tenth of the way in from the old scheduled
   * price and kept within half to twice it. The USD rate's scheduled value takes effect
   * likewise (it no longer changes after fork 2.6).
   */
  static PRICE_ADJUSTMENT_FREQUENCY = 50;
  /**
   * The 2.7.2 price transition (ar_pricing_transition): from TRANSITION_START (fork 2.6.8 at
   * 1,189,560 + 361,910) over 518,400 blocks (~24 months), the estimate is blended in
   * linearly from TRANSITION_START_PRICE; from TRANSITION_END on it is used as it is.
   */
  static TRANSITION_START = 1_551_470;
  static TRANSITION_END = 2_069_870;
  static TRANSITION_START_PRICE = 340n; // ?PRICE_2_7_2_PER_GIB_MINUTE_UPPER_BOUND
  static REWARD_HISTORY_BLOCKS = 3 * 30 * 24 * 30 + 50; // ar_rewards:reward_history_length, with the consensus window
  static LEGACY_RECALL_RANGE_SIZE = 104_857_600n; // get_recall_range_size(0): what the estimate uses

  static isAdjustmentHeight(height) {
    return height % PriceAdjustment.PRICE_ADJUSTMENT_FREQUENCY === 0;
  }

  /**
   * ar_pricing:get_v2_price_per_gib_minute_two_difficulty: what storing a GiB for a minute
   * costs the network, estimated from its hash rate and rewards over the reward history
   * and its pace over the block-time history (the parent's, each including the parent).
   * The share of two-chunk solutions estimates how much of the weave miners hold.
   */
  static estimatedPricePerGibMinute({ parent, parentRewardHistory, parentBlockTimeHistory }) {
    let hashRateTotal = 0n;
    let rewardTotal = 0n;
    for (const entry of parentRewardHistory.entries.slice(0, PriceAdjustment.REWARD_HISTORY_BLOCKS)) {
      hashRateTotal += entry.hashRate;
      rewardTotal += Denomination.redenominate(entry.reward, entry.denomination, Number(parent.denomination));
    }
    let intervalTotal = 0n;
    let vdfIntervalTotal = 0n;
    let oneChunkCount = 0n;
    let twoChunkCount = 0n;
    for (const entry of parentBlockTimeHistory.entries.slice(0, ConsensusConstants.BLOCK_TIME_HISTORY_BLOCKS)) {
      intervalTotal += entry.blockInterval;
      vdfIntervalTotal += entry.vdfInterval;
      if (entry.chunkCount === 1n) oneChunkCount++;
      else twoChunkCount++;
    }

    const poa1Mult = ConsensusConstants.POA1_DIFF_MULTIPLIER;
    const rangeSize = PriceAdjustment.LEGACY_RECALL_RANGE_SIZE;
    const chunkSize = BigInt(ConsensusConstants.DATA_CHUNK_SIZE);
    const maxSolutionsPerPartition = (poa1Mult + 1n) * rangeSize / (chunkSize * poa1Mult);
    let solutionsPerPartitionPerStep = maxSolutionsPerPartition;
    if (oneChunkCount !== 0n) {
      const estimated = (oneChunkCount + twoChunkCount) * rangeSize / (chunkSize * oneChunkCount * poa1Mult);
      if (estimated < solutionsPerPartitionPerStep) solutionsPerPartitionPerStep = estimated;
    }
    const atLeastOne = (value) => (value > 1n ? value : 1n);
    return solutionsPerPartitionPerStep * vdfIntervalTotal * atLeastOne(rewardTotal) * ConsensusConstants.GIB * 60n
      / (intervalTotal * atLeastOne(hashRateTotal) * ConsensusConstants.PARTITION_SIZE);
  }

  /** ar_pricing:get_price_per_gib_minute: the estimate, blended in during the transition. */
  static targetPricePerGibMinute(height, estimate) {
    if (height >= PriceAdjustment.TRANSITION_END) return estimate;
    if (height < PriceAdjustment.TRANSITION_START) throw new Error(`height ${height} is before the 2.7.2 price transition, which is not implemented`);
    const elapsed = BigInt(height - PriceAdjustment.TRANSITION_START);
    const remaining = BigInt(PriceAdjustment.TRANSITION_END - height);
    return (PriceAdjustment.TRANSITION_START_PRICE * remaining + estimate * elapsed) / (elapsed + remaining);
  }

  /** The price and rate fields (strings and rate pairs, as block JSON) of a block at `height`. */
  static fields({ height, parent, parentRewardHistory, parentBlockTimeHistory }) {
    const carried = {
      price_per_gib_minute: parent.price_per_gib_minute, scheduled_price_per_gib_minute: parent.scheduled_price_per_gib_minute,
      usd_to_ar_rate: parent.usd_to_ar_rate, scheduled_usd_to_ar_rate: parent.scheduled_usd_to_ar_rate,
    };
    if (!PriceAdjustment.isAdjustmentHeight(height)) return carried;
    const scheduled = BigInt(parent.scheduled_price_per_gib_minute);
    const target = PriceAdjustment.targetPricePerGibMinute(height, PriceAdjustment.estimatedPricePerGibMinute({ parent, parentRewardHistory, parentBlockTimeHistory }));
    const average = (9n * scheduled + target) / 10n;
    const upper = scheduled * 2n;
    const lower = scheduled / 2n;
    const capped = average > upper ? upper : average < lower ? lower : average;
    return {
      price_per_gib_minute: scheduled.toString(), scheduled_price_per_gib_minute: capped.toString(),
      usd_to_ar_rate: parent.scheduled_usd_to_ar_rate, scheduled_usd_to_ar_rate: parent.scheduled_usd_to_ar_rate,
    };
  }
}
