// test/scheduled-miner.test.mjs — ScheduledMiner with stand-in holdings and a stand-in clock:
// with time to spare it tries every partition's plan each step, as Miner.mineStep does;
// short of time it leaves plans waiting for later steps; a new block drops them; and a read
// budget (a bucket's free downloads) caps what it reads over time, the best plans first.
// Run: node test/scheduled-miner.test.mjs
import { ConsensusConstants } from '../src/core/constants.js';
import { Miner } from '../src/mining/miner.js';
import { StubH0Hasher } from '../src/mining/mining-math.js';
import { ReadBudget } from '../src/mining/read-budget.js';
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

    // A read budget: about one plan's chunks a second, over ten one-second steps of four plans each.
    const bucketMiner = new Miner({ identity: { addressBytes: new Uint8Array(32) }, partitionNumbers, storage: new SimulatedHoldings(partitionNumbers, { countReads: true }), h0Hasher: new StubH0Hasher() });
    const planBytes = (await bucketMiner.mineStep(ScheduledMinerTest.session(0), 99, output)).partitionReports[0].timings.chunksRead * ConsensusConstants.DATA_CHUNK_SIZE;
    let budgetNow = 0;
    const budget = new ReadBudget({ bytesPerSecond: planBytes, burstSeconds: 2, clock: () => budgetNow });
    const thrifty = new ScheduledMiner({ miner: bucketMiner, clock: () => budgetNow, readBudget: budget });
    let triedPlans = 0;
    for (let step = 1; step <= 10; step++) {
      triedPlans += (await thrifty.mineStep(ScheduledMinerTest.session(0), step, output)).partitionReports.length;
      budgetNow += 1;
    }
    this.report('a read budget of about one plan a second reads about one plan a second, not four', triedPlans >= 8 && triedPlans <= 13 && Math.abs(budget.readBytes - 10 * planBytes) <= 3 * planBytes, `${triedPlans} plans in 10 steps, ${(budget.readBytes / 2 ** 20).toFixed(1)} MiB`);
    this.report('B2\'s free downloads for a full partition come to about 80% of what mining it whole reads',
      Math.abs(ReadBudget.freeEgressRate(Number(ConsensusConstants.PARTITION_SIZE)) / (20 * ConsensusConstants.DATA_CHUNK_SIZE) - 0.795) < 0.01,
      `${(ReadBudget.freeEgressRate(Number(ConsensusConstants.PARTITION_SIZE)) / 2 ** 20).toFixed(2)} MiB/s free, against ${(20 * ConsensusConstants.DATA_CHUNK_SIZE / 2 ** 20).toFixed(0)} MiB a step`);
    const failure = (() => { try { ReadBudget.rateFor('lots', 0); } catch (error) { return error.message; } return null; })();
    this.report('a setting reads as free, unlimited or MiB a second, and anything else is refused by name', ReadBudget.rateFor('4', 0) === 4 * 2 ** 20 && ReadBudget.rateFor('unlimited', 0) === Infinity && ReadBudget.rateFor('free', 2_592_000) === 3 && /"lots"/.test(failure ?? ''));
    this.finish();
  }
}

await new ScheduledMinerTest().run();
