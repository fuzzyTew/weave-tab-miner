// test/run-collector.test.mjs — packed chunks arrive a position at a time across sectors (as the
// filler packs them); the collector releases each run once whole, passes chunks off the grid
// through, lets the longest-waiting runs go when over its memory, and flushes the rest.
// Run: node test/run-collector.test.mjs
import { HeldStorage } from '../src/mining/held-storage.js';
import { ConsensusConstants } from '../src/core/constants.js';
import { RunCollector } from '../src/storage/run-collector.js';
import { TestCase } from './test-case.mjs';
import { DiskChunkShelf } from '../apps/node/disk-chunk-shelf.mjs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

class RunCollectorTest extends TestCase {
  /** The same checks with chunks waiting in memory, then parked on disk (`shelf`). */
  async checks(label, shelfFor) {
    const runBuckets = 4;
    const sectors = [1000, 2000, 3000]; // first bucket of each sector (each a run's first)
    const entry = (bucket) => [HeldStorage.bucketEnd(bucket), new Uint8Array([bucket % 256, 7, 7])];
    const collector = new RunCollector({ runBuckets, maxHeldChunks: 100, shelf: await shelfFor() });
    const released = [];
    let lastReady = [];
    // Positions 0, 1, 2, 3: each one chunk in every sector, as the filler walks sectors before buckets.
    for (let position = 0; position < runBuckets; position++) {
      lastReady = await collector.add(sectors.map((first) => entry(first + position)));
      released.push(lastReady.length);
    }
    this.report(`${label}: nothing is released until a run is whole, then every sector's run at once`, released.join() === '0,0,0,12', released.join());
    const intact = lastReady.every(([endOffset, bytes]) => bytes.length === 3 && bytes[0] === HeldStorage.bucketNumber(endOffset) % 256 && bytes[2] === 7);
    this.report(`${label}: each chunk comes back as it went in`, intact);
    const below = [ConsensusConstants.STRICT_DATA_SPLIT_THRESHOLD - 7n, new Uint8Array(1)];
    this.report(`${label}: a chunk off the bucket grid passes straight through`, (await collector.add([below])).length === 1);

    const tight = new RunCollector({ runBuckets, maxHeldChunks: 5, shelf: await shelfFor() });
    const early = await tight.add(sectors.map((first) => entry(first)));
    const pushed = await tight.add(sectors.map((first) => entry(first + 1)));
    this.report(`${label}: over its room, the longest-waiting runs go as they are`, early.length === 0 && pushed.length >= 1 && tight.heldCount <= 5, `${pushed.length} released, ${tight.heldCount} held`);
    this.report(`${label}: flush gives back everything still waiting`, (await tight.flush()).length + pushed.length === 6 && tight.heldCount === 0);
    return tight.shelf;
  }

  async run() {
    await this.checks('in memory', async () => null);
    const directory = join(tmpdir(), `run-collector-${process.pid}`);
    const shelf = await this.checks('on disk', () => DiskChunkShelf.open({ directory, slotBytes: 16 }));
    this.report('on disk: slots are reused, so the file holds only the most parked at once', shelf.parked === 0 && shelf.nextSlot <= 6, `${shelf.nextSlot} slots for ${shelf.mostParked} at most`);
    await shelf.close();
    await rm(directory, { recursive: true, force: true });
    this.finish();
  }
}

new RunCollectorTest().run();
