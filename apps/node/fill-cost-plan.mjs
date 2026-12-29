// apps/node/fill-cost-plan.mjs — What filling a given amount by a deadline would cost on the offers there now.
import { FillThroughputModel } from './fill-throughput.mjs';

export class FillCostPlan {
  /**
   * Plans a fill of `targetBytes` within `deadlineHours` on the offers listed now, each
   * machine rented at most once (Vast.ai lists one offer per machine; a machine listed twice
   * counts once). Machines are taken cheapest per TB first, at the rate `model` (a
   * FillThroughputModel) expects of them, until together they fill in time; all run until
   * the fill is done, plus `model.startupSeconds`.
   *
   * Two totals: `expected`, at the model's rates (measured hosts and countries move it from
   * the advertised guess), and `ifUnmeasuredDeliver` (a share, 0.5 by default), with every
   * machine nothing has measured delivering only that share of its guess, because hosts may
   * overstate their links (Dec 23: Korean hosts advertising 700 Mbps gave 11 MiB/s). The
   * share of the rate resting on measurements says how far to trust each.
   *
   * `holders` (nodes holding the partition, ~37 on Dec 22) gives each holder's share of the
   * load. Nodes may serve less as demand grows, which no plan here can see: this is the
   * machines' side only.
   */
  constructor({ model, targetBytes, deadlineHours, holders = 37, ifUnmeasuredDeliver = 0.5 }) {
    Object.assign(this, { model, targetBytes, deadlineHours, holders, ifUnmeasuredDeliver });
  }

  static CHUNK_BYTES = FillThroughputModel.CHUNK_BYTES;

  /** Each offer once (by machine_id where given), with its expected rate in bytes a second and whether any fill measured it. */
  machinesFrom(offers) {
    const seen = new Set();
    const machines = [];
    for (const offer of offers) {
      const machineKey = offer.machine_id ?? `offer:${offer.id}`;
      if (seen.has(machineKey)) continue;
      seen.add(machineKey);
      const estimate = this.model.estimateFor(offer);
      machines.push({ offer, bytesPerSecond: estimate.expected * FillCostPlan.CHUNK_BYTES, measured: estimate.seen > 0 });
    }
    return machines;
  }

  /** The plan at the machines' rates, discounted where unmeasured by `unmeasuredShare` (1: as expected). */
  planWith(machines, unmeasuredShare) {
    const rated = machines.map((machine) => ({ ...machine, bytesPerSecond: machine.bytesPerSecond * (machine.measured ? 1 : unmeasuredShare) }))
      .filter((machine) => machine.bytesPerSecond > 0)
      .map((machine) => ({ ...machine, dollarsPerTb: machine.offer.dph_total / (machine.bytesPerSecond * 3600 / 1e12) }))
      .sort((left, right) => left.dollarsPerTb - right.dollarsPerTb);
    const neededBytesPerSecond = this.targetBytes / (this.deadlineHours * 3600);
    const chosen = [];
    let bytesPerSecond = 0;
    for (const machine of rated) {
      if (bytesPerSecond >= neededBytesPerSecond) break;
      chosen.push(machine);
      bytesPerSecond += machine.bytesPerSecond;
    }
    const fillHours = bytesPerSecond > 0 ? this.targetBytes / bytesPerSecond / 3600 : Infinity;
    const runHours = fillHours + this.model.startupSeconds / 3600;
    const dollars = chosen.reduce((sum, machine) => sum + machine.offer.dph_total * runHours, 0);
    const measuredBytesPerSecond = chosen.filter((machine) => machine.measured).reduce((sum, machine) => sum + machine.bytesPerSecond, 0);
    return {
      machines: chosen.length,
      offersThere: rated.length,
      meetsDeadline: bytesPerSecond >= neededBytesPerSecond,
      mebibytesPerSecond: bytesPerSecond / 2 ** 20,
      fillHours,
      dollars,
      dollarsPerTb: dollars / (this.targetBytes / 1e12),
      dearestDollarsPerTb: chosen.at(-1)?.dollarsPerTb ?? null,
      measuredShare: bytesPerSecond > 0 ? measuredBytesPerSecond / bytesPerSecond : 0,
      perHolderMebibytesPerSecond: this.holders ? bytesPerSecond / this.holders / 2 ** 20 : null,
    };
  }

  /** { expected, ifUnmeasuredDeliver } plans for `offers`. */
  plan(offers) {
    const machines = this.machinesFrom(offers);
    return { expected: this.planWith(machines, 1), ifUnmeasuredDeliver: this.planWith(machines, this.ifUnmeasuredDeliver) };
  }

  /** Lines for a person: one per plan, what it takes and what it rests on. */
  describe(offers) {
    const { expected, ifUnmeasuredDeliver } = this.plan(offers);
    const line = (name, plan) => `${name}: ${plan.machines} of ${plan.offersThere} machines, ${plan.mebibytesPerSecond.toFixed(0)} MiB/s together, ${plan.fillHours.toFixed(1)} h${plan.meetsDeadline ? '' : ' (every machine there cannot meet the deadline)'}, $${plan.dollars.toFixed(2)} ($${plan.dollarsPerTb.toFixed(2)}/TB; the dearest machine taken $${plan.dearestDollarsPerTb?.toFixed(2)}/TB); ${(plan.measuredShare * 100).toFixed(0)}% of the rate measured; ${plan.perHolderMebibytesPerSecond?.toFixed(1)} MiB/s from each of ${this.holders} holders`;
    return [
      `filling ${(this.targetBytes / 1e12).toFixed(1)} TB within ${(this.deadlineHours / 24).toFixed(1)} days:`,
      `  ${line('expected', expected)}`,
      `  ${line(`if unmeasured machines give ${this.ifUnmeasuredDeliver * 100}%`, ifUnmeasuredDeliver)}`,
    ];
  }
}
