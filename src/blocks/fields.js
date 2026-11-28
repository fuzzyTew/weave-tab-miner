// src/blocks/fields.js — the plain fields of the next block, computed from its parent: height,
// links to the parent, cumulative difficulty, the reward, and the pools and prices carried
// forward. Step 3 of docs/TODO.md "Turn a solution into a block". Empty blocks only (no transactions).
import { DifficultyRetarget, PriceAdjustment } from './adjustments.js';
import { BlockTransactions } from './block-transactions.js';
import { ConsensusConstants } from '../core/constants.js';

export class Inflation {
  /**
   * The new tokens a block mints (ar_inflation.erl calculate_base, from fork 2.5): a
   * halving every ~4 years written as e^(height·ln2 / blocks per year), with e^x computed
   * as a fraction to PRECISION terms of its series — exact integers, no floating point.
   */
  static LN2 = [6931471805599453n, 10000000000000000n];
  static PRECISION = 24;
  static GENESIS_TOKENS = 55000000n;
  static WINSTON_PER_AR = 1000000000000n;

  static blocksPerYear() {
    return BigInt(Math.floor((60 * 60 * 24 * 365) / ConsensusConstants.TARGET_BLOCK_TIME_SECONDS));
  }

  /** ar_fraction:natural_exponent: e^(dividend/divisor) as [dividend, divisor]. */
  static naturalExponent([dividend, divisor], precision) {
    if (dividend === 0n) return [1n, 1n];
    let total = 0n;
    let termIndex = 0n;
    let multiplier = 1n;
    for (let power = precision; power >= 0; power--) {
      total += dividend ** BigInt(power) * divisor ** termIndex * multiplier;
      termIndex++;
      multiplier *= BigInt(power);
    }
    let factorial = 1n;
    for (let index = 2n; index <= BigInt(precision); index++) factorial *= index;
    return [total, divisor ** BigInt(precision) * factorial];
  }

  static winston(height) {
    const [ln2Dividend, ln2Divisor] = Inflation.LN2;
    const blocksPerYear = Inflation.blocksPerYear();
    const [exponentDividend, exponentDivisor] = Inflation.naturalExponent([BigInt(height) * ln2Dividend, blocksPerYear * ln2Divisor], Inflation.PRECISION);
    return (Inflation.GENESIS_TOKENS * Inflation.WINSTON_PER_AR * exponentDivisor * 2n * ln2Dividend)
      / (10n * blocksPerYear * ln2Divisor * exponentDividend);
  }
}

export class NextBlockFields {
  /**
   * The fields a block takes from its parent and the time alone (reward, prices, the
   * endowment, debt and Kryder+ state, cumulative difficulty), as ar_block:compute_* and
   * ar_pricing do. Kryder+ is the multiplier that raises storage fees while the endowment
   * (the fund that pays for storage in future) is short; it is named for Kryder's law,
   * the observation that storage gets cheaper each year. Compared compared with the localnet's own blocks in test/block-fields.test.mjs.
   */
  static RESET_KRYDER_PLUS_LATCH_THRESHOLD = 10_000_000_000_000_000n; // 10,000 AR (ar_pricing.hrl)

  /**
   * The average block interval the reward is priced over (compute_block_interval): the
   * mean of the parent's latest ConsensusConstants.BLOCK_TIME_HISTORY_BLOCKS intervals, rounded down.
   */
  static blockInterval(parentBlockTimeHistory) {
    const latest = parentBlockTimeHistory.entries.slice(0, ConsensusConstants.BLOCK_TIME_HISTORY_BLOCKS);
    if (latest.length < ConsensusConstants.BLOCK_TIME_HISTORY_BLOCKS) return BigInt(ConsensusConstants.TARGET_BLOCK_TIME_SECONDS);
    return latest.reduce((total, entry) => total + entry.blockInterval, 0n) / BigInt(ConsensusConstants.BLOCK_TIME_HISTORY_BLOCKS);
  }

  /**
   * The miner's reward and the endowment pool, debt supply and Kryder+ multiplier after
   * it (ar_pricing:get_miner_reward_endowment_pool_debt_supply), with no transaction
   * fees. The reward is the inflation, topped up from the endowment pool when that falls
   * short of what storing the weave for this interval is expected to cost.
   */
  static reward({ height, weaveSize, pricePerGibMinute, blockInterval, endowmentPool: poolBefore, debtSupply, kryderLatch, kryderMultiplier, minerFeeShare = 0n, endowmentFeeShare = 0n }) {
    // Transaction fees: the miner's share joins the inflation reward, the rest the pool.
    const base = Inflation.winston(height) + minerFeeShare;
    const endowmentPool = poolBefore + endowmentFeeShare;
    const expected = ConsensusConstants.N_REPLICATIONS * weaveSize * pricePerGibMinute * blockInterval / (60n * ConsensusConstants.GIB);
    if (base >= expected) return { reward: base, endowmentPool, debtSupply, kryderLatch, kryderMultiplier };
    const take = expected - base;
    const poolShort = take > endowmentPool;
    const endowmentPoolAfter = poolShort ? 0n : endowmentPool - take;
    const debtSupplyAfter = poolShort ? debtSupply + take - endowmentPool : debtSupply;
    let latch = kryderLatch;
    let multiplier = kryderMultiplier;
    if (poolShort && kryderLatch === 0n) {
      latch = 1n;
      multiplier = kryderMultiplier * 2n;
    } else if (!poolShort && kryderLatch === 1n) {
      latch = endowmentPoolAfter > NextBlockFields.RESET_KRYDER_PLUS_LATCH_THRESHOLD ? 0n : 1n;
    }
    return { reward: base + take, endowmentPool: endowmentPoolAfter, debtSupply: debtSupplyAfter, kryderLatch: latch, kryderMultiplier: multiplier };
  }

  /**
   * Fields of a block on `parent` carrying `transactions` (their JSON, in block order;
   * none by default) (block JSON as nodes serve it), as strings and
   * numbers in the same JSON form. `timestamp` is the miner's clock, in seconds. The
   * parent's reward and block-time histories price storage at adjustment heights.
   * `difficultyRetargets` is false on a localnet, whose difficulty never changes.
   *
   * STUBS, which throw rather than guess: price adjustments before the 2.7.2 price
   * transition (long past), and redenomination.
   */
  static compute({ parent, parentBlockTimeHistory, parentRewardHistory, timestamp, difficultyRetargets = true, transactions = [] }) {
    const height = parent.height + 1;
    if (Number(parent.redenomination_height) > parent.height) throw new Error('a scheduled redenomination is not implemented yet');
    const { diff: newDiff, last_retarget } = DifficultyRetarget.fields({ height, parent, timestamp, difficultyRetargets });
    const prices = PriceAdjustment.fields({ height, parent, parentRewardHistory, parentBlockTimeHistory });

    const diff = BigInt(newDiff);
    const carried = BlockTransactions.fields(transactions, parent);
    const fees = BlockTransactions.feeShares(transactions, Number(parent.denomination), height);
    const rewardFields = NextBlockFields.reward({
      height,
      // The new weave size, the block's own data included (update_accounts passes B's).
      weaveSize: BigInt(carried.weave_size),
      minerFeeShare: fees.minerShare,
      endowmentFeeShare: fees.endowmentShare,
      pricePerGibMinute: BigInt(parent.price_per_gib_minute),
      blockInterval: NextBlockFields.blockInterval(parentBlockTimeHistory),
      endowmentPool: BigInt(parent.reward_pool),
      debtSupply: BigInt(parent.debt_supply),
      kryderLatch: BigInt(parent.kryder_plus_rate_multiplier_latch),
      kryderMultiplier: BigInt(parent.kryder_plus_rate_multiplier),
    });
    return {
      height,
      previous_block: parent.indep_hash,
      previous_solution_hash: parent.hash,
      timestamp,
      last_retarget,
      diff: newDiff,
      previous_cumulative_diff: parent.cumulative_diff,
      cumulative_diff: (BigInt(parent.cumulative_diff) + ConsensusConstants.MAX_DIFF / (ConsensusConstants.MAX_DIFF - diff)).toString(),
      reward: rewardFields.reward.toString(),
      reward_pool: rewardFields.endowmentPool.toString(),
      debt_supply: rewardFields.debtSupply.toString(),
      kryder_plus_rate_multiplier_latch: rewardFields.kryderLatch.toString(),
      kryder_plus_rate_multiplier: rewardFields.kryderMultiplier.toString(),
      denomination: parent.denomination,
      redenomination_height: parent.redenomination_height,
      price_per_gib_minute: prices.price_per_gib_minute,
      scheduled_price_per_gib_minute: prices.scheduled_price_per_gib_minute,
      usd_to_ar_rate: prices.usd_to_ar_rate,
      scheduled_usd_to_ar_rate: prices.scheduled_usd_to_ar_rate,
      weave_size: carried.weave_size,
      block_size: carried.block_size,
      tx_root: carried.tx_root,
      txs: carried.txs,
      merkle_rebase_support_threshold: parent.merkle_rebase_support_threshold,
    };
  }
}
