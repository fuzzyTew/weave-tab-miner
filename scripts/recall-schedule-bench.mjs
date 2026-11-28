// scripts/recall-schedule-bench.mjs — how much of an ideal miner's solutions each storage
// medium keeps, read by RecallScheduler or in arrival order (RecallSimulation), then a check
// at an artificially low difficulty that solutions actually found match the expected count.
// Run: node scripts/recall-schedule-bench.mjs [partitionCount=80] [heldPartitions=24] [minutes=10]
import { ConsensusConstants } from '../src/core/constants.js';
import { RecallSimulation } from '../src/mining/recall-simulation.js';
import { StorageMedium } from '../src/mining/storage-medium.js';

class RecallScheduleBench {
  /** Disc library readers to try: libraries hold many drives. */
  static LIBRARY_READER_COUNTS = [1, 8, 32];
  /** Solutions wanted per plan in the low-difficulty check: well under 1, as tryPlan stops at the first. */
  static EASED_SOLUTIONS_PER_PLAN = 0.05;

  constructor({ partitionCount, heldCount, minutes }) {
    this.partitionCount = partitionCount;
    // Held partitions spread evenly through the weave.
    this.heldPartitions = Array.from({ length: heldCount }, (_, index) => Math.floor(index * partitionCount / heldCount));
    this.stepCount = minutes * 60;
    this.media = StorageMedium.presets(Number(ConsensusConstants.PARTITION_SIZE) * partitionCount);
  }

  /** The command line's arguments: [partitionCount, heldPartitions, minutes]. */
  static async main([partitionCount = '80', heldCount = '24', minutes = '10']) {
    await new RecallScheduleBench({ partitionCount: Number(partitionCount), heldCount: Number(heldCount), minutes: Number(minutes) }).run();
  }

  simulate(options) {
    return new RecallSimulation({ partitionCount: this.partitionCount, heldPartitions: this.heldPartitions, stepCount: this.stepCount, ...options }).run();
  }

  async run() {
    const share = this.heldPartitions.length / this.partitionCount;
    console.log(`${this.heldPartitions.length} of ${this.partitionCount} partitions held (${(share * 100).toFixed(0)}% of the weave), ${this.stepCount / 60} simulated minutes, blocks every 2 minutes on average`);
    const ideal = await this.simulate({ medium: this.media.nvme, order: 'instant' });
    console.log('medium               readers  scheduled kept  arrival-order kept  reader busy');
    for (const [key, medium] of Object.entries(this.media)) {
      for (const readerCount of key === 'discLibrary' ? RecallScheduleBench.LIBRARY_READER_COUNTS : [1]) {
        const scheduled = await this.simulate({ medium, order: 'scheduled', readerCount });
        const arrival = await this.simulate({ medium, order: 'arrival', readerCount });
        const percent = (result) => `${(result.expected / ideal.expected * 100).toFixed(1)}%`.padStart(6);
        console.log(`${medium.name.padEnd(20)} ${String(readerCount).padStart(7)}  ${percent(scheduled).padStart(14)}  ${percent(arrival).padStart(18)}  ${(scheduled.readBusyShare * 100).toFixed(0).padStart(10)}%`);
      }
    }
    await this.lowDifficultyCheck(ideal);
  }

  /**
   * Hashes for real (Miner.tryPlan) at a difficulty eased so each plan expects
   * EASED_SOLUTIONS_PER_PLAN solutions, over a shorter run, on the ideal miner and on a USB
   * stick: the counts found should match the expected ones within Poisson spread (about
   * the square root of the count).
   */
  async lowDifficultyCheck(ideal) {
    const stepCount = 60;
    const ease = RecallScheduleBench.EASED_SOLUTIONS_PER_PLAN / (ideal.expected / ideal.plansRead);
    console.log(`\nlow-difficulty check: ${stepCount} steps, difficulty eased ${ease.toExponential(2)} times, about 40 ms of hashing a plan`);
    for (const [label, options] of [['ideal (instant)', { medium: this.media.nvme, order: 'instant' }], ['USB stick, scheduled', { medium: this.media.usbFlash, order: 'scheduled' }]]) {
      const result = await new RecallSimulation({ partitionCount: this.partitionCount, heldPartitions: this.heldPartitions, stepCount, difficultyEase: ease, ...options }).run();
      const expected = result.expected * ease;
      console.log(`${label.padEnd(22)} found ${String(result.found).padStart(4)}, expected ${expected.toFixed(1)} ± ${Math.sqrt(expected).toFixed(1)} (${result.plansRead} plans hashed)`);
    }
    console.log('(a plan stops at its first solution, so counts run a little under where plans expect more)');
  }
}

await RecallScheduleBench.main(process.argv.slice(2));
