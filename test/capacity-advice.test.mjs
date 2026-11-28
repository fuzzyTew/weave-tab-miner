// test/capacity-advice.test.mjs — CapacityAdvice's rule, and SolutionOdds.storageForWait
// agreeing with the wait it inverts. Run: node test/capacity-advice.test.mjs
import { readFileSync } from 'node:fs';
import { ConsensusConstants } from '../src/core/constants.js';
import { CapacityAdvice } from '../src/mining/capacity-advice.js';
import { SolutionOdds } from '../src/mining/odds.js';
import { VdfSession } from '../src/mining/vdf.js';
import { TestCase } from './test-case.mjs';

class CapacityAdviceTest extends TestCase {
  run() {
    const roomy = CapacityAdvice.assess({ allowanceLeftBytes: 1e12, msPerStep: 200, partitionsMined: 2, waitingRangeReads: 0 });
    this.report('room, time and reads to spare: add storage here', roomy.advice === 'storage' && roomy.partitionsThisDeviceCanMine === 10, JSON.stringify(roomy));
    this.report('no room left: add a device', CapacityAdvice.assess({ allowanceLeftBytes: 0, msPerStep: 200, partitionsMined: 2 }).advice === 'device');
    this.report('steps nearly fill the second: add a device', CapacityAdvice.assess({ allowanceLeftBytes: 1e12, msPerStep: 900, partitionsMined: 4 }).advice === 'device');
    this.report('reads behind: add a device', CapacityAdvice.assess({ allowanceLeftBytes: 1e12, msPerStep: 300, waitingRangeReads: 12 }).advice === 'device');
    this.report('before mining, unknown', CapacityAdvice.assess({ allowanceLeftBytes: 1e12 }).advice === 'unknown');

    const session = VdfSession.fromBlock(JSON.parse(readFileSync(new URL('../data/sample-block.json', import.meta.url), 'utf8')));
    const year = 365.25 * 86400;
    const { partitions } = SolutionOdds.storageForWait({ seconds: year, session });
    // Check by the forward formula with that many whole partitions held.
    const window = SolutionOdds.partitionWindow(session);
    const rates = SolutionOdds.rates({ storage: { bytesInPartition: () => 0, byteCount: 0 }, partitionNumbers: [], session });
    const perStep = SolutionOdds.solutionsPerStep({ ...rates, partitionsHeld: partitions, heldFractionOfWeave: partitions * window / Number(session.partitionUpperBound) });
    this.report('storageForWait inverts the expected wait', Math.abs(1 / perStep / year - 1) < 1e-9, `${partitions.toFixed(2)} partitions, ${(partitions * window / 1e12).toFixed(1)} TB for a year`);
    this.report('a partition is the expected size', window === Number(ConsensusConstants.PARTITION_SIZE));
    this.finish();
  }
}

new CapacityAdviceTest().run();
