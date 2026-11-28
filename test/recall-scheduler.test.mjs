// test/recall-scheduler.test.mjs — RecallScheduler's rules on stand-in holdings: what a plan
// offers, that plans with range 2 held come first, that a reader takes nearby ranges before
// far ones, that stale steps are dropped, and (simulated) that on a slow medium it keeps far
// more than reading in arrival order, while fast media keep everything.
// Run: node test/recall-scheduler.test.mjs
import { ConsensusConstants } from '../src/core/constants.js';
import { RecallScheduler } from '../src/mining/recall-scheduler.js';
import { RecallSimulation, SimulatedHoldings } from '../src/mining/recall-simulation.js';
import { StorageMedium } from '../src/mining/storage-medium.js';
import { TestCase } from './test-case.mjs';

class RecallSchedulerTest extends TestCase {
  static PARTITION = ConsensusConstants.PARTITION_SIZE;

  /** A plan for `stepNumber` with ranges starting `offset1` into partition `p1` and `offset2` into `p2`. */
  static plan(stepNumber, p1, offset1, p2, offset2) {
    const partition = RecallSchedulerTest.PARTITION;
    return { stepNumber, partitionNumber: p1, range1Start: BigInt(p1) * partition + BigInt(offset1), range2Start: BigInt(p2) * partition + BigInt(offset2) };
  }

  async run() {
    const holdings = new SimulatedHoldings([0, 1]);
    const diff = RecallSimulation.MAINNET_LIKE_DIFF;
    const tries = ConsensusConstants.noncesPerRecallRange;

    const paired = RecallScheduler.assess(RecallSchedulerTest.plan(1, 0, 0, 1, 0), holdings, diff);
    const alone = RecallScheduler.assess(RecallSchedulerTest.plan(1, 0, 0, 5, 0), holdings, diff);
    this.report('range 2 held: every nonce gets both tries, read as one run each', paired.oneChunkTries === tries && paired.twoChunkTries === tries && paired.range1Runs.length === 1 && paired.range2Runs.length === 1);
    this.report('range 2 not held: one-chunk tries only', alone.oneChunkTries === tries && alone.twoChunkTries === 0 && alone.range2Runs.length === 0);
    this.report('two-chunk tries are worth about 100 one-chunk ones', Math.abs(paired.twoChunkValue / paired.oneChunkValue - 100) < 1, (paired.twoChunkValue / paired.oneChunkValue).toFixed(2));

    // A positionless medium: range reads cost the same, so value decides.
    const flat = new RecallScheduler({ storage: holdings, medium: new StorageMedium({ name: 'flat', seekBaseSeconds: 0.01, bytesPerSecond: 1e9 }) });
    flat.add([RecallSchedulerTest.plan(1, 0, 0, 5, 0), RecallSchedulerTest.plan(1, 1, 0, 0, 0), RecallSchedulerTest.plan(1, 0, 3e9, 9, 0)], { networkDiff: diff, nowSeconds: 0 });
    flat.add([RecallSchedulerTest.plan(2, 0, 7e9, 7, 0)], { networkDiff: diff, nowSeconds: 1 });
    const firstTwo = [flat.next(1), flat.next(1)];
    this.report('a plan whose range 2 is held is read first, both its ranges', firstTwo.every((taken) => taken.read.entry.plan.partitionNumber === 1) && firstTwo[1].completedPlan !== null);
    flat.dropStepsThrough(1);
    this.report('a new block drops the plans of its step and before', flat.waitingCount === 1 && flat.next(1).read.entry.plan.stepNumber === 2);

    // A hard drive with the head at 2 GB into partition 0: the nearest range comes first.
    const drive = new RecallScheduler({ storage: holdings, medium: StorageMedium.presets(Number(RecallSchedulerTest.PARTITION) * 2).hardDrive });
    drive.add([3e12, 2.5e9, 1e12].map((offset) => RecallSchedulerTest.plan(1, 0, offset, 5, 0)), { networkDiff: diff, nowSeconds: 0 });
    drive.reader.position = 2_000_000_000n;
    const order = [drive.next(0), drive.next(0), drive.next(0)].map((taken) => Number(taken.read.entry.plan.range1Start / 1_000_000_000n));
    this.report('equal plans are read nearest first, as an elevator would', order.join() === '2,1000,3000', order.join());

    // Simulated: 12 of 40 partitions held, 4 simulated minutes; a USB stick cannot read it all.
    const partitionCount = 40;
    const heldPartitions = [0, 3, 6, 9, 12, 15, 18, 21, 24, 27, 30, 33];
    const media = StorageMedium.presets(Number(RecallSchedulerTest.PARTITION) * partitionCount);
    const simulate = (medium, order) => new RecallSimulation({ medium, partitionCount, heldPartitions, stepCount: 240, order }).run();
    const ideal = await simulate(media.nvme, 'instant');
    const kept = async (medium, order) => (await simulate(medium, order)).expected / ideal.expected;
    const nvmeKept = await kept(media.nvme, 'scheduled');
    this.report('an NVMe drive keeps everything', nvmeKept > 0.999, `${(nvmeKept * 100).toFixed(1)}%`);
    const [flashScheduled, flashArrival] = [await kept(media.usbFlash, 'scheduled'), await kept(media.usbFlash, 'arrival')];
    this.report('a USB stick too slow to read everything keeps nearly all of it scheduled, far less in arrival order',
      flashScheduled > 0.95 && flashArrival < 0.85, `${(flashScheduled * 100).toFixed(1)}% against ${(flashArrival * 100).toFixed(1)}%`);
    this.finish();
  }
}

await new RecallSchedulerTest().run();
