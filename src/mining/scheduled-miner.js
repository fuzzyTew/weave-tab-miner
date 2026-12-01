// src/mining/scheduled-miner.js — mining on the real clock through a RecallScheduler: each
// step's plans join those still waiting, and plans are read and tried in the scheduler's
// order until the next step is due.

import { Miner } from './miner.js';
import { RecallScheduler } from './recall-scheduler.js';
import { StorageMedium } from './storage-medium.js';
import { ReadBudget } from './read-budget.js';
import { ConsensusConstants } from '../core/constants.js';

export class ScheduledMiner {
  /**
   * Holds the waiting plans between steps; the Miner may be replaced each step (`miner`,
   * as settings change). With storage fast enough to read every plan each step, it tries
   * the same plans as Miner.mineStep would; slower storage reads what pays most first
   * (see RecallScheduler) and leaves the rest waiting, until a new block drops them.
   *
   * By default the medium is measured, not assumed: browser storage has no visible layout,
   * so it is positionless, with each range read costing what reads have recently cost here
   * (a moving average, `measureWeight` given to the newest). A `medium` given (a
   * StorageMedium preset, for files kept in weave order) is used as it is, with
   * `learnMedium` false. `stepBudgetSeconds` is how long to read before giving the next
   * step its turn. `readBudget` (a ReadBudget) caps the bytes read over time, for storage
   * that charges for reads; the most valuable plans are read first, so it gives up the
   * least. `clock()` gives seconds.
   */
  constructor({ miner, stepBudgetSeconds = 1, clock = () => performance.now() / 1000, medium = null, measureWeight = 0.2, readBudget = new ReadBudget() }) {
    const learnMedium = medium === null;
    Object.assign(this, { miner, stepBudgetSeconds, clock, learnMedium, measureWeight, readBudget, medium: medium ?? StorageMedium.measured({ secondsPerRead: 0.005 }) });
    this.scheduler = new RecallScheduler({ storage: miner.storage, medium: this.medium });
  }

  /**
   * Plans `stepNumber` in every partition, then reads and tries waiting plans (this
   * step's and earlier ones still worth trying) for up to the step budget, stopping at a
   * solution. Resolves a report as Miner.mineStep's (Miner.mergedReport), whose
   * `waitingPlans` says how many were left for later.
   */
  async mineStep(session, stepNumber, vdfOutput) {
    const startedAt = this.clock();
    this.scheduler.storage = this.miner.storage;
    const plans = await this.miner.planStep(session, stepNumber, vdfOutput);
    this.scheduler.dropStepsThrough(session.tipStepNumber);
    this.scheduler.add(plans, { networkDiff: session.networkDiff, nowSeconds: startedAt });
    this.scheduler.dropOlderThan(this.scheduler.blockIntervalSeconds * 5, startedAt);

    const reports = [];
    while (this.clock() - startedAt < this.stepBudgetSeconds && this.readBudget.allows()) {
      const taken = this.scheduler.next(this.clock());
      if (!taken) break;
      if (!taken.completedPlan) continue;
      const entry = taken.completedPlan;
      const report = await this.miner.tryPlan(entry.plan, session);
      this.readBudget.spend(report.timings.chunksRead * ConsensusConstants.DATA_CHUNK_SIZE);
      this.measure(report, entry.needsRange2 ? 2 : 1);
      reports.push(report);
      if (report.solution) break;
    }
    // A step whose plans hold nothing still reports its H0 and ranges, for the page.
    if (!reports.length && plans.length) reports.push(Miner.emptyReport(plans[0]));
    return { ...Miner.mergedReport(reports, (this.clock() - startedAt) * 1000), waitingPlans: this.scheduler.waitingCount };
  }

  /** Moves the medium's cost per range read toward what this plan's reads took. */
  measure(report, rangeReads) {
    if (!this.learnMedium || !report.timings.chunksRead) return; // a named medium, or in memory already
    const secondsPerRead = report.timings.loadMs / 1000 / rangeReads;
    this.medium.seekBaseSeconds += this.measureWeight * (secondsPerRead - this.medium.seekBaseSeconds);
  }
}
