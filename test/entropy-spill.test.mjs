// test/entropy-spill.test.mjs — EntropyCache with a disk tier (DiskEntropyStore): what memory
// pushes out is written to disk and read back rather than computed again; the disk keeps at
// most its limit, least recently used out first; a file that cannot be read is computed
// again; the limit comes from the disk's free space. Entropies are 64 bytes here, not 8 MiB.
// Run: node test/entropy-spill.test.mjs
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DiskEntropyStore } from '../apps/node/disk-entropy-store.mjs';
import { EntropyCache } from '../src/mining/entropy-cache.js';
import { TestCase } from './test-case.mjs';

class EntropySpillTest extends TestCase {
  /** A stand-in source: key [n] gives 64 bytes of n, and counts what it computes. */
  static source() {
    const source = { computedKeys: [] };
    source.entropy = async (key) => {
      source.computedKeys.push(key[0]);
      return new Uint8Array(64).fill(key[0]);
    };
    return source;
  }

  /** Lets pending spill writes (started on eviction, not awaited) finish: the entropy settles first, then the store's write. */
  static async settle(spill) {
    await new Promise((resolve) => setImmediate(resolve));
    await spill.flushed();
  }

  async run() {
    const directory = await mkdtemp(join(tmpdir(), 'entropy-spill-'));
    try {
      const spill = await DiskEntropyStore.open({ directory, maxEntries: 4 });
      const source = EntropySpillTest.source();
      const cache = new EntropyCache({ source, maxEntries: 2, spill });
      for (const key of [1, 2, 3, 4, 5]) await cache.entropy(new Uint8Array([key]));
      await EntropySpillTest.settle(spill);
      this.report('entropies pushed out of memory are written to disk', spill.writes === 3 && (await readdir(directory)).length === 3, `${spill.writes} written`);

      const again = await cache.entropy(new Uint8Array([1]));
      this.report('and read back from there, not computed again', cache.readBack === 1 && source.computedKeys.length === 5 && again[0] === 1 && again.length === 64);
      this.report('it counts the different entropies asked for (the least any source could make)', cache.distinct === 5, `${cache.distinct}`);

      for (const key of [6, 7, 8, 9]) await cache.entropy(new Uint8Array([key]));
      await EntropySpillTest.settle(spill);
      const files = await readdir(directory);
      this.report('the disk keeps at most its limit, least recently used out first', files.sort().join(' ') === '04 05 06 07' && !files.some((name) => name.endsWith('.writing')), files.join(' '));

      // A file gone from under the store (another process, a full disk) is computed again, not an error.
      const victim = [...spill.held.keys()].at(-1);
      await rm(join(directory, victim));
      cache.entries.clear();
      const recomputed = await cache.entropy(new Uint8Array([Number.parseInt(victim, 16)]));
      this.report('an entropy whose file cannot be read is computed again', recomputed.length === 64 && source.computedKeys.length === 10, `computed ${source.computedKeys.join(' ')}`);

      const fits = await DiskEntropyStore.autoMaxEntries(directory, { reserveBytes: 0, mostEntries: 5 });
      const none = await DiskEntropyStore.autoMaxEntries(directory, { reserveBytes: 2 ** 60 });
      this.report('how many fit comes from the disk\'s free space, within the cap', fits === 5 && none === 0, `${fits}, ${none}`);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    this.finish();
  }
}

await new EntropySpillTest().run();
