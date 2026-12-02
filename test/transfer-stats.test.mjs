// test/transfer-stats.test.mjs — a remote store's rates: bytes over busy time (overlapping
// requests counted once, pauses not counted), the median request time, failures apart, and
// only the recent window. Time is a counter.
// Run: node test/transfer-stats.test.mjs
import { TransferStats } from '../src/storage/transfer-stats.js';
import { TestCase } from './test-case.mjs';

class TransferStatsTest extends TestCase {
  run() {
    let clock = 0;
    const stats = new TransferStats({ windowMs: 60_000, now: () => clock });
    const mebibyte = 2 ** 20;
    // Two reads at once (0–1000 ms), a long pause, then one more (5000–6000 ms): 3 MiB over 2 s busy.
    clock = 6000;
    stats.record({ direction: 'down', bytes: mebibyte, startedAt: 0, endedAt: 1000 });
    stats.record({ direction: 'down', bytes: mebibyte, startedAt: 200, endedAt: 900 });
    stats.record({ direction: 'down', bytes: mebibyte, startedAt: 5000, endedAt: 6000 });
    stats.record({ direction: 'down', startedAt: 5500, endedAt: 6000, failed: true });
    const down = stats.summary('down');
    this.report('the rate counts busy time once, and not the pause', down.bytesPerSecond === 1.5 * mebibyte, `${down.bytesPerSecond / mebibyte} MiB/s`);
    this.report('a request takes its median time; failures are counted apart', down.msPerRequest === 1000 && down.requests === 4 && down.failures === 1);
    this.report('the other direction has none yet', stats.summary('up').bytesPerSecond === null && stats.summary('up').requests === 0);
    clock = 70_000;
    stats.record({ direction: 'up', bytes: mebibyte, startedAt: 69_500, endedAt: 70_000 });
    this.report('only the recent window counts', stats.summary('down').requests === 0 && stats.summary('up').bytesPerSecond === 2 * mebibyte);
    this.finish();
  }
}

new TransferStatsTest().run();
