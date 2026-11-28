// test/file-chunk-store.test.mjs — FileChunkStore in a temporary folder: chunks saved land at
// their own places in sparse partition files, read back whole, survive a new store (as a
// restart), and fill a HeldStorage through the saved index. Run: node test/file-chunk-store.test.mjs
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ConsensusConstants } from '../src/core/constants.js';
import { HeldStorage } from '../src/mining/held-storage.js';
import { FileChunkStore } from '../apps/node/file-chunk-store.mjs';
import { TestCase } from './test-case.mjs';

class FileChunkStoreTest extends TestCase {
  async run() {
    const directory = await mkdtemp(path.join(tmpdir(), 'file-chunk-store-'));
    try {
      const address = 'wYnRY0GUYWkoisS45Djguy5DZ5Xt3z1bE0KDPnq66c4';
      const chunk = BigInt(ConsensusConstants.DATA_CHUNK_SIZE);
      // Three bucket ends in partition 30, one apart and one far, each chunk filled with its own byte.
      const first = HeldStorage.bucketEnd(HeldStorage.bucketNumber(30n * ConsensusConstants.PARTITION_SIZE + chunk * 1000n));
      const ends = [first, first + chunk, first + chunk * 100_000n];
      const entries = ends.map((end, index) => [end, new Uint8Array(Number(chunk)).fill(index + 1)]);
      const below = [ConsensusConstants.STRICT_DATA_SPLIT_THRESHOLD - 5n, new Uint8Array(Number(chunk))];
      const logs = [];
      const store = new FileChunkStore({ directory, log: (line) => logs.push(line) });
      this.report('saving chunks on the bucket grid works; one below the threshold is skipped and said', !(await store.save(address, [...entries, below])) && logs.length === 1);

      const restarted = new FileChunkStore({ directory });
      const read = await Promise.all(ends.map((end) => restarted.loadOne(address, end)));
      this.report('a new store reads each chunk back whole from its place', read.every((bytes, index) => bytes?.length === Number(chunk) && bytes.every((byte) => byte === index + 1)));
      this.report('an unsaved chunk reads as null', (await restarted.loadOne(address, first + chunk * 2n)) === null);
      this.report('offsets lists the saved ends in order', (await restarted.offsets(address)).join() === ends.join());

      const file = await stat(path.join(directory, address, 'partition-30.chunks'), { bigint: true });
      this.report('the partition file is sparse: far more long than used', file.size > 100_000n * chunk && file.blocks * 512n < 8n * chunk, `${file.size} bytes long, ${file.blocks * 512n} used`);

      const storage = new HeldStorage({ loadChunk: (end) => restarted.loadOne(address, end), residentLimit: 2 });
      storage.addSavedIndex(await restarted.savedIndex(address));
      const loaded = await storage.ensureLoaded([ends[2] - 1n]);
      this.report('a HeldStorage restored from the index reads chunks from the files', storage.chunkCount === 3 && loaded === 1 && storage.chunkForByte(ends[2] - 1n)?.[0] === 3);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    this.finish();
  }
}

await new FileChunkStoreTest().run();
