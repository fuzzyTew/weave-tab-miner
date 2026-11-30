// test/earnings-estimate.test.mjs — EarningsEstimate on a made-up clock: expected value accrues
// at reward / seconds-per-solution only while mining, carries on from a saved count, and
// converts to storage at the price per byte.
// Run: node test/earnings-estimate.test.mjs
import { EarningsEstimate } from '../src/mining/earnings-estimate.js';
import { TestCase } from './test-case.mjs';

class EarningsEstimateTest extends TestCase {
  run() {
    let clock = 0;
    const estimate = new EarningsEstimate({ now: () => clock, earnedWinston: 500 });
    estimate.update({ expectedSecondsPerSolution: 1000, rewardWinston: 2_000_000n, mining: false });
    estimate.setPrice(10);
    clock += 60_000;
    this.report('nothing accrues while not mining', estimate.tick() === 500);
    estimate.update({ expectedSecondsPerSolution: 1000, rewardWinston: 2_000_000n, mining: true });
    clock += 60_000;
    this.report('mining, a minute accrues reward × 60 s / 1000 s, on top of the saved count', estimate.tick() === 500 + 120_000);
    this.report('which buys earned / price bytes of storage', estimate.storageBytes === (500 + 120_000) / 10);
    estimate.update({ expectedSecondsPerSolution: Infinity, rewardWinston: 2_000_000n, mining: true });
    clock += 60_000;
    this.report('with no solution expected, nothing accrues', estimate.tick() === 500 + 120_000);
    this.report('micro-AR: a million winston each', EarningsEstimate.microAr(3_000_000) === 3);
    this.finish();
  }
}

new EarningsEstimateTest().run();
