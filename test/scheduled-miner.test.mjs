// test/scheduled-miner.test.mjs — ScheduledMiner with stand-in holdings and a stand-in clock:
// with time to spare it tries every partition's plan each step, as Miner.mineStep does;
// short of time it leaves plans waiting for later steps; a new block drops them.
// Run: node test/scheduled-miner.test.mjs
import { ConsensusConstants } from '../src/core/constants.js';
import { Miner } from '../src/mining/miner.js';
import { StubH0Hasher } from '../src/mining/mining-math.js';
import { ScheduledMiner } from '../src/mining/scheduled-miner.js';
import { SimulatedHoldings } from '../src/mining/recall-simulation.js';
import { TestCase } from './test-case.mjs';

class ScheduledMinerTest extends TestCase {
  static session(tipStepNumber) {
    return { seed: new Uint8Array(48), partitionUpperBound: 4n * ConsensusConstants.PARTITION_SIZE, networkDiff: (1n << 256n) - 1n, tipStepNumber };
  }

  async run() {
    const partitionNumbers = [0, 1, 2, 3]; // few: each plan hashes 640 times (about 40 ms)
    const miner = new Miner({ identity: { addressBytes: new Uint8Array(32) }, partitionNumbers, storage: new SimulatedHoldings(partitionNumbers), h0Hasher: new StubH0Hasher() });
    const output = new Uint8Array(32).fill(3);

    // Time to spare: the clock stands still.
    const roomy = new ScheduledMiner({ miner, clock: () => 0 });
    const report = await roomy.mineStep(ScheduledMinerTest.session(0), 1, output);
    const direct = await miner.mineStep(ScheduledMinerTest.session(0), 1, output);
    this.report('with time to spare, every partition is tried, as Miner.mineStep does', report.partitionReports.length === 4 && report.noncesTried === direct.noncesTried && report.h2Tried === direct.h2Tried && report.waitingPlans === 0,
      `${report.partitionReports.length} plans, ${report.noncesTried} nonces`);

    // Short of time: each range read takes 0.3 s of a 1 s budget.
    let now = 0;
    const hurried = new ScheduledMiner({ miner, clock: () => now });
    hurried.scheduler.readCost = () => ({ seconds: 0, endPosition: null });
    const originalNext = hurried.scheduler.next.bind(hurried.scheduler);
    hurried.scheduler.next = (seconds, reader) => {
      now += 0.3;
      return originalNext(seconds, reader);
    };
    const first = await hurried.mineStep(ScheduledMinerTest.session(0), 1, output);
    this.report('short of time, some plans are tried and the rest wait', first.partitionReports.length > 0 && first.partitionReports.length < 4 && first.waitingPlans > 0,
      `${first.partitionReports.length} tried, ${first.waitingPlans} range reads waiting`);
    const second = await hurried.mineStep(ScheduledMinerTest.session(0), 2, output);
    this.report('waiting plans are still tried at later steps', second.partitionReports.some((partitionReport) => partitionReport.stepNumber === 1));
    await hurried.mineStep(ScheduledMinerTest.session(2), 3, output);
    this.report('a new block at step 2 drops the waiting plans of steps 1 and 2', hurried.scheduler.waiting.every((read) => read.entry.plan.stepNumber === 3));
    this.finish();
  }
}

await new ScheduledMinerTest().run();
