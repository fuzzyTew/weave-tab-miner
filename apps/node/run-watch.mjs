// apps/node/run-watch.mjs — RunWatch: the mining run's stop checks (docs/MINING-RUN.md), judged from what
// its machines report, so a run that goes wrong is replaced or stopped instead of left spending.

export class SustainedCondition {
  /**
   * Whether something has held without a break for `forMs`: true once it has been true at
   * every observation for that long, reset the moment it is false. Checks that act on a
   * moment's dip would replace machines for one slow minute; checks that wait too long
   * spend money on a run already wrong.
   */
  constructor(forMs) {
    this.forMs = forMs;
    this.since = null; // when it last became true
  }

  /** Notes whether it holds at `at` (ms); answers whether it has held for forMs. */
  observe(holds, at) {
    if (!holds) {
      this.since = null;
      return false;
    }
    this.since ??= at;
    return at - this.since >= this.forMs;
  }
}

export class RunWatch {
  /**
   * Judges a run against its plan. Feed it each machine's progress (observeMachine, the
   * .progress.json a fill machine saves every minute: chunks held, the time, and its ask
   * and bucket counts), the money spent (observeSpend), and mining's figures
   * (observeMining); ask verdict() for what to do: machines to replace, or a reason to stop
   * the whole run. Times are milliseconds from `now()`, injected so tests run in scaled time.
   *
   * `plan`: { chunksPerSecond: all fill machines together, dollars: the plan's total }.
   * `checks`: thresholds, defaulting to docs/MINING-RUN.md's (RunWatch.CHECKS).
   */
  constructor({ plan, checks = {}, now = Date.now }) {
    Object.assign(this, { plan, checks: { ...RunWatch.CHECKS, ...checks }, now });
    this.machines = new Map(); // id -> { firstAt, firstHeldAt, firstHeldChunks, last, slow: SustainedCondition }
    this.dollars = 0;
    this.dollarsBySpender = new Map(); // spend reported by each launcher sharing this watch, summed as `dollars`
    this.pendingReplacements = []; // named but not yet taken by their launcher (takeReplacements)
    this.slowTogether = new SustainedCondition(this.checks.slowTogetherMs);
    this.asksFailing = new SustainedCondition(this.checks.asksFailingMs);
    this.bucketSlowDowns = new SustainedCondition(this.checks.bucketSlowDownMs);
    this.stepsBehind = new SustainedCondition(this.checks.stepsBehindMs);
    this.readsLate = new SustainedCondition(this.checks.readsLateMs);
    this.stopReason = null;
    this.replaced = new Set(); // machines already named for replacement
  }

  static MINUTE = 60_000;

  static CHECKS = {
    machineSteadyFloor: 30, // chunks/s a machine must reach …
    machineGraceMs: 10 * RunWatch.MINUTE, // … this long after its first batch held
    silentMs: 10 * RunWatch.MINUTE, // a machine reporting nothing for this long is replaced
    slowTogetherShare: 0.5, // all machines under this share of the plan's rate …
    slowTogetherMs: 30 * RunWatch.MINUTE, // … for this long: stop
    asksFailingShare: 0.3, // chunk asks failing over this share …
    asksFailingMs: 15 * RunWatch.MINUTE, // … for this long: stop (holders refusing or overloaded)
    bucketSlowDownShare: 0.1, // bucket requests answered 503 over this share …
    bucketSlowDownMs: 10 * RunWatch.MINUTE, // … for this long: stop
    overspendShare: 1.25, // spend past the plan's total by this: stop
    stepsFloor: 0.8, // VDF steps a second mining needs …
    stepsBehindMs: 10 * RunWatch.MINUTE, // … held this long: stop
    lateReadShare: 0.05, // recall ranges read after their step's deadline …
    readsLateMs: 10 * RunWatch.MINUTE, // … this long: add a reader, then stop
  };

  /**
   * One machine's progress: { chunks, at, asks?: { served, failed }, bucket?: { requests, slowDowns, droppedPacks } }.
   * Counts are totals so far; rates come from the change since the previous report.
   */
  observeMachine(id, progress) {
    const at = progress.at ?? this.now();
    const machine = this.machines.get(id) ?? { firstAt: at, firstHeldAt: null, firstHeldChunks: 0, last: null, previous: null };
    if (machine.firstHeldAt === null && progress.chunks > 0) {
      machine.firstHeldAt = at;
      machine.firstHeldChunks = progress.chunks;
    }
    machine.previous = machine.last;
    machine.last = { ...progress, at };
    this.machines.set(id, machine);
    if (progress.bucket?.droppedPacks > 0) this.stopReason ??= `machine ${id} dropped ${progress.bucket.droppedPacks} pack(s)`;
  }

  /** Forgets machine `id` (its slice now has a new machine), so the next reports for it start afresh. */
  forget(id) {
    this.machines.delete(id);
    this.replaced.delete(id);
  }

  /** The money spent so far by `spender` (a launcher's name; several may share one watch): the total is their sum. */
  observeSpend(dollars, spender = '') {
    this.dollarsBySpender.set(spender, dollars);
    this.dollars = [...this.dollarsBySpender.values()].reduce((sum, each) => sum + each, 0);
  }

  /** The replacements named so far whose id starts with `prefix`, each given out once. */
  takeReplacements(prefix = '') {
    const mine = this.pendingReplacements.filter(({ id }) => String(id).startsWith(prefix));
    this.pendingReplacements = this.pendingReplacements.filter((entry) => !mine.includes(entry));
    return mine;
  }

  /** Mining's figures: { stepsPerSecond, lateReadShare } over the last minute or so. */
  observeMining({ stepsPerSecond, lateReadShare }) {
    const at = this.now();
    if (this.stepsBehind.observe(stepsPerSecond < this.checks.stepsFloor, at)) this.stopReason ??= `VDF steps at ${stepsPerSecond.toFixed(2)} a second, under ${this.checks.stepsFloor}, for ${this.checks.stepsBehindMs / RunWatch.MINUTE} min: mining would be behind the network`;
    this.lateReads = this.readsLate.observe(lateReadShare > this.checks.lateReadShare, at);
  }

  /** A machine's steady rate: chunks held since its first batch over the time since, or null before a second report. */
  static steadyChunksPerSecond(machine) {
    if (machine.firstHeldAt === null || machine.last.at <= machine.firstHeldAt) return null;
    return (machine.last.chunks - machine.firstHeldChunks) / ((machine.last.at - machine.firstHeldAt) / 1000);
  }

  /** The share of `field`'s `bad` among all, from the change between a machine's last two reports, summed over machines. */
  shareSinceLast(field, bad, all) {
    let badCount = 0;
    let allCount = 0;
    for (const machine of this.machines.values()) {
      const last = machine.last?.[field];
      const previous = machine.previous?.[field];
      if (!last || !previous) continue;
      badCount += last[bad] - previous[bad];
      allCount += all(last) - all(previous);
    }
    return allCount > 0 ? badCount / allCount : 0;
  }

  /**
   * What to do now: { stop: reason or null, replace: [{ id, reason }], addReader: bool,
   * togetherChunksPerSecond }. A machine is named for replacement once.
   */
  verdict() {
    const at = this.now();
    const replace = [];
    let together = 0;
    for (const [id, machine] of this.machines) {
      const steady = RunWatch.steadyChunksPerSecond(machine);
      together += steady ?? 0; // a machine named for replacement still fills until it is replaced (forget)
      if (this.replaced.has(id)) continue;
      let reason = null;
      if (at - machine.last.at >= this.checks.silentMs) reason = `no report for ${Math.round((at - machine.last.at) / RunWatch.MINUTE)} min`;
      else if (machine.firstHeldAt !== null && at - machine.firstHeldAt >= this.checks.machineGraceMs && steady !== null && steady < this.checks.machineSteadyFloor) reason = `steady ${steady.toFixed(0)} chunks/s, under ${this.checks.machineSteadyFloor}, ${this.checks.machineGraceMs / RunWatch.MINUTE} min after its first batch`;
      if (reason) {
        this.replaced.add(id);
        replace.push({ id, reason });
        this.pendingReplacements.push({ id, reason });
      }
    }

    // Together under half the plan, only once machines have had their grace to start.
    const started = [...this.machines.values()].some((machine) => machine.firstHeldAt !== null && at - machine.firstHeldAt >= this.checks.machineGraceMs);
    if (started && this.slowTogether.observe(together < this.checks.slowTogetherShare * this.plan.chunksPerSecond, at)) this.stopReason ??= `all machines together at ${together.toFixed(0)} chunks/s, under ${this.checks.slowTogetherShare * 100}% of the plan's ${this.plan.chunksPerSecond}, for ${this.checks.slowTogetherMs / RunWatch.MINUTE} min`;
    const failing = this.shareSinceLast('asks', 'failed', (counts) => counts.served + counts.failed);
    if (this.asksFailing.observe(failing > this.checks.asksFailingShare, at)) this.stopReason ??= `${(failing * 100).toFixed(0)}% of chunk asks failing for ${this.checks.asksFailingMs / RunWatch.MINUTE} min: holders refusing or overloaded`;
    const slowDowns = this.shareSinceLast('bucket', 'slowDowns', (counts) => counts.requests);
    if (this.bucketSlowDowns.observe(slowDowns > this.checks.bucketSlowDownShare, at)) this.stopReason ??= `${(slowDowns * 100).toFixed(0)}% of bucket requests answered 503 for ${this.checks.bucketSlowDownMs / RunWatch.MINUTE} min`;
    if (this.dollars > this.checks.overspendShare * this.plan.dollars) this.stopReason ??= `spent $${this.dollars.toFixed(2)}, past ${this.checks.overspendShare * 100}% of the plan's $${this.plan.dollars.toFixed(2)}`;
    return { stop: this.stopReason, replace, addReader: Boolean(this.lateReads), togetherChunksPerSecond: together };
  }
}
