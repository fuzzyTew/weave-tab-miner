// apps/node/mine-plan.mjs — MinePlan: what a mining run would hold, rent and cost, from live network
// figures and the offers listed now, with the thresholds its RunWatch will hold it to.
import { ConsensusConstants } from '../../src/core/constants.js';
import { BlockPriceEstimate } from '../../src/mining/block-price.js';
import { FillCostPlan } from './fill-cost-plan.mjs';
import { RunWatch } from './run-watch.mjs';

export class MinePlan {
  /**
   * The cheapest mining run at `confidence` (0.95: a block within the window 95% of the
   * time) with the fill taking `fillDays`. For each whole number of partitions it asks
   * FillCostPlan what filling that much by the deadline costs on `offers` (each machine
   * once, at measured rates; `pessimistic` uses its unmeasured-give-half total), feeds that
   * price per TB to BlockPriceEstimate, and keeps the cheapest total. `network`: { diff,
   * weaveSize, blockSeconds } from live blocks (MinePlan.networkFrom).
   */
  constructor({ network, offers, model, confidence = 0.95, fillDays = 3, pessimistic = false, holders = 37, minerDollarsPerHour = 0.05 }) {
    Object.assign(this, { network, offers, model, confidence, fillDays, pessimistic, holders, minerDollarsPerHour });
  }

  /** { diff, weaveSize, blockSeconds, height } from the current block and the one `span` blocks before it (`gateway.request(path)` answers JSON). */
  static async networkFrom(gateway, { span = 20 } = {}) {
    const tip = await gateway.request('/block/current');
    const earlier = await gateway.request(`/block/height/${Number(tip.height) - span}`);
    return { diff: BigInt(tip.diff), weaveSize: Number(tip.weave_size), blockSeconds: (Number(tip.timestamp) - Number(earlier.timestamp)) / span, height: Number(tip.height) };
  }

  /** The plan for `partitions` whole partitions: its fill plan and block estimate. */
  forPartitions(partitions) {
    const heldBytes = Math.min(partitions * Number(ConsensusConstants.PARTITION_SIZE), this.network.weaveSize);
    const fill = new FillCostPlan({ model: this.model, targetBytes: heldBytes, deadlineHours: this.fillDays * 24, holders: this.holders }).plan(this.offers);
    const chosenFill = this.pessimistic ? fill.ifUnmeasuredDeliver : fill.expected;
    const estimate = new BlockPriceEstimate({ diff: this.network.diff, weaveSize: this.network.weaveSize, fillDollarsPerTb: chosenFill.dollarsPerTb, fillDays: Math.min(this.fillDays, chosenFill.fillHours / 24), confidence: this.confidence, minerDollarsPerHour: this.minerDollarsPerHour }).forHeld(heldBytes);
    return { partitions, fill: chosenFill, estimate };
  }

  /** The cheapest plan among 1 … `mostPartitions` partitions whose fill meets its deadline. */
  cheapest({ mostPartitions = 60 } = {}) {
    let best = null;
    for (let partitions = 1; partitions <= mostPartitions; partitions++) {
      const plan = this.forPartitions(partitions);
      if (!plan.fill.meetsDeadline) break; // more partitions only need more machines than there are
      if (!best || plan.estimate.total < best.estimate.total) best = plan;
    }
    return best;
  }

  /** The RunWatch plan for `plan`: all fill machines together, in chunks a second, and the total dollars. */
  static watchPlan(plan) {
    return { chunksPerSecond: Math.round(plan.fill.mebibytesPerSecond * 2 ** 20 / ConsensusConstants.DATA_CHUNK_SIZE), dollars: plan.estimate.total };
  }

  /** The approval sheet: what would be held, rented and spent, and what would stop it. */
  sheet(plan = this.cheapest()) {
    if (!plan) return ['no number of partitions can be filled by the deadline on the offers listed now'];
    const { estimate, fill } = plan;
    const watch = MinePlan.watchPlan(plan);
    const checks = RunWatch.CHECKS;
    const minutes = (milliseconds) => `${milliseconds / RunWatch.MINUTE} min`;
    const line = (name, dollars) => `  ${name.padEnd(24)} $${dollars.toFixed(2)}`;
    return [
      `network at height ${this.network.height ?? '?'}: weave ${(this.network.weaveSize / 1e12).toFixed(0)} TB, a block every ${this.network.blockSeconds?.toFixed(0) ?? '?'} s`,
      `hold ${plan.partitions} partitions (${estimate.heldTb.toFixed(0)} TB) until a block, ${(this.confidence * 100).toFixed(0)}% likely within ${estimate.windowDays.toFixed(1)} days (expected wait ${estimate.expectedDays.toFixed(1)} days)`,
      `fill with ${fill.machines} machines at about ${fill.mebibytesPerSecond.toFixed(0)} MiB/s together (${watch.chunksPerSecond} chunks/s) in ${(fill.fillHours / 24).toFixed(1)} days; ${(fill.measuredShare * 100).toFixed(0)}% of that rate measured; ${fill.perHolderMebibytesPerSecond?.toFixed(1)} MiB/s from each of ${this.holders} holders`,
      `mining reads ${estimate.readMiBPerSecond.toFixed(0)} MiB/s, ${estimate.readsPerStoredMonth.toFixed(2)}× stored a month`,
      'cost:',
      ...Object.entries(estimate.lines).map(([name, dollars]) => line(name, dollars)),
      line('total', estimate.total),
      'stops (RunWatch):',
      `  replace a machine under ${checks.machineSteadyFloor} chunks/s ${minutes(checks.machineGraceMs)} after its first batch, or silent ${minutes(checks.silentMs)}`,
      `  stop if all machines stay under ${watch.chunksPerSecond * checks.slowTogetherShare} chunks/s for ${minutes(checks.slowTogetherMs)}`,
      `  stop if chunk asks fail over ${checks.asksFailingShare * 100}% for ${minutes(checks.asksFailingMs)}, or bucket 503s pass ${checks.bucketSlowDownShare * 100}% for ${minutes(checks.bucketSlowDownMs)}, or a pack is dropped`,
      `  stop if spending passes $${(watch.dollars * checks.overspendShare).toFixed(2)}, or VDF steps stay under ${checks.stepsFloor}/s for ${minutes(checks.stepsBehindMs)}`,
    ];
  }
}
