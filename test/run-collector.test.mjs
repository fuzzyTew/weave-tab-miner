// test/run-collector.test.mjs — packed chunks arrive a position at a time across sectors (as the
// filler packs them); the collector releases each run once whole, passes chunks off the grid
// through, lets the longest-waiting runs go when over its memory, and flushes the rest.
// Run: node test/run-collector.test.mjs
import { HeldStorage } from '../src/mining/held-storage.js';
import { ConsensusConstants } from '../src/core/constants.js';
import { RunCollector } from '../src/storage/run-collector.js';
import { TestCase } from './test-case.mjs';

class RunCollectorTest extends TestCase {
  run() {
    const runBuckets = 4;
    const sectors = [1000, 2000, 3000]; // first bucket of each sector (each a run's first)
    const entry = (bucket) => [HeldStorage.bucketEnd(bucket), new Uint8Array([bucket % 256])];
    const collector = new RunCollector({ runBuckets, maxHeldChunks: 100 });
    const released = [];
    // Positions 0, 1, 2, 3: each one chunk in every sector, as the filler walks sectors before buckets.
    for (let position = 0; position < runBuckets; position++) {
      const ready = collector.add(sectors.map((first) => entry(first + position)));
      released.push(ready.length);
    }
    this.report('nothing is released until a run is whole, then every sector\'s run at once', released.join() === '0,0,0,12', released.join());
    const below = [ConsensusConstants.STRICT_DATA_SPLIT_THRESHOLD - 7n, new Uint8Array(1)];
    this.report('a chunk off the bucket grid passes straight through', collector.add([below]).length === 1);

    const tight = new RunCollector({ runBuckets, maxHeldChunks: 5 });
    const early = tight.add(sectors.map((first) => entry(first)));
    const pushed = tight.add(sectors.map((first) => entry(first + 1)));
    this.report('over its memory, the longest-waiting runs go as they are', early.length === 0 && pushed.length >= 1 && tight.heldCount <= 5, `${pushed.length} released, ${tight.heldCount} held`);
    this.report('flush gives back everything still waiting', tight.flush().length + pushed.length === 6 && tight.heldCount === 0);
    this.finish();
  }
}

new RunCollectorTest().run();
