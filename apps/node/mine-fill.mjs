// apps/node/mine-fill.mjs — MineFill: a mining run's fill phase, several partitions at once, one
// FillLauncher each, from one ranking of the offers, under one money cap and one RunWatch.
import { FillJob } from '../../src/storage/fill-job.js';
import { FillLauncher, FillPlan } from './fill-launch.mjs';
import { RunWatch } from './run-watch.mjs';

export class MineFill {
  /**
   * Fills `partitions` (numbers) with `machinesPerPartition` machines each, every machine
   * filling `chunksPerMachine` chunks, within `maxDollars` and `maxHours` in all. `hosts` (a
   * VastHosts) ranks the offers once for every machine (offer), then gives each partition's
   * launcher its share of them (child), sharing the spare offers for replacements and the
   * hosts already used. One RunWatch, planned at `plan` ({ chunksPerSecond, dollars }), judges
   * every machine: a stop verdict stops every launcher, and each replaces its own slow
   * machines. `scriptFor(fillPlan, job)` is the machine script for a partition; `jobIdFor`
   * names its job. `launcherOptions` go to every FillLauncher (clocks, poll times, print).
   */
  constructor({ hosts, bucket, prefix, partitions, machinesPerPartition, chunksPerMachine, maxDollars, maxHours, plan, scriptFor, jobIdFor = (partition) => `mine-p${partition}-${Date.now().toString(36)}`, launcherOptions = {}, log = console.log }) {
    Object.assign(this, { hosts, bucket, prefix, partitions, machinesPerPartition, chunksPerMachine, maxDollars, maxHours, plan, scriptFor, jobIdFor, launcherOptions, log });
    this.watch = new RunWatch({ plan, now: launcherOptions.now ?? Date.now });
  }

  /** What renting every machine would take: { lines, dollarsPerHour, dollarsCap }, for the person to approve. */
  async offer() {
    const whole = new FillPlan({ machines: this.partitions.length * this.machinesPerPartition, chunksPerMachine: this.chunksPerMachine, partition: this.partitions[0] });
    this.offered = await this.hosts.offer(whole, this.maxHours, { maxDollars: this.maxDollars });
    return this.offered;
  }

  /** One launcher per partition, each renting its share of the chosen offers. */
  launchers() {
    const machines = this.machinesPerPartition;
    return this.partitions.map((partition, index) => {
      const chosen = this.hosts.chosen.slice(index * machines, (index + 1) * machines);
      const plan = new FillPlan({ machines, chunksPerMachine: this.chunksPerMachine, partition });
      const job = new FillJob({ prefix: this.prefix, jobId: this.jobIdFor(partition) });
      const share = this.maxDollars * chosen.reduce((sum, offer) => sum + offer.dph_total, 0) / this.offered.dollarsPerHour;
      const launcher = new FillLauncher({ hosts: this.hosts.child(chosen), bucket: this.bucket, job, plan, script: this.scriptFor(plan, job), maxDollars: share, maxHours: this.maxHours, watch: this.watch, watchName: `p${partition}/`, ...this.launcherOptions });
      const dollarsPerHour = chosen.reduce((sum, offer) => sum + offer.dph_total, 0);
      return { partition, launcher, offered: { dollarsPerHour, dollarsCap: dollarsPerHour * this.maxHours } };
    });
  }

  /** Runs every partition's fill at once; answers { partition: slices reported } and the watch's stop reason, if any. */
  async run() {
    if (!this.offered) await this.offer();
    const running = this.launchers();
    await Promise.all(running.map(({ launcher, offered }) => launcher.run(offered)));
    const reported = Object.fromEntries(running.map(({ partition, launcher }) => [partition, launcher.reports.size]));
    this.log(`fill phase ended: ${running.map(({ partition, launcher }) => `partition ${partition} ${launcher.reports.size} of ${launcher.plan.machines} slices`).join(', ')}${this.watch.stopReason ? `; stopped: ${this.watch.stopReason}` : ''}`);
    return { reported, stop: this.watch.stopReason };
  }
}
