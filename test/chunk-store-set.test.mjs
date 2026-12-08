// test/chunk-store-set.test.mjs — several storage places used as one store: saves fill the first
// place to its target and spill into the next, chunks below the strict data split threshold go
// only where they are kept, reads find each chunk where it is, the read rate keeps within every
// place's budget, and settings like "s3://b/f?target=2TiB&read=free" parse.
// Run: node test/chunk-store-set.test.mjs
import { ConsensusConstants } from '../src/core/constants.js';
import { HeldStorage } from '../src/mining/held-storage.js';
import { ChunkStoreSet } from '../src/storage/chunk-store-set.js';
import { MemoryChunkStore } from '../src/storage/memory-chunk-store.js';
import { SavedChunkIndex } from '../src/storage/saved-chunk-index.js';
import { StoragePlace } from '../src/storage/storage-place.js';
import { TestCase } from './test-case.mjs';

class UnalignedMemoryStore extends MemoryChunkStore {
  /** A store that also keeps chunks below the threshold, as the browser's PackedChunkStore does. */
  get keepsUnalignedChunks() {
    return true;
  }

  async savedIndex(address) {
    const entry = await super.savedIndex(address);
    this.unaligned ??= new Map();
    return { buckets: entry.buckets, unalignedEnds: this.unaligned.get(address) ?? new Set() };
  }

  async save(address, entries) {
    const aligned = entries.filter(([end]) => HeldStorage.bucketNumber(BigInt(end)) !== null);
    this.unaligned ??= new Map();
    for (const [end, chunk] of entries.filter((entry) => !aligned.includes(entry))) {
      if (!this.unaligned.has(address)) this.unaligned.set(address, new Set());
      this.unaligned.get(address).add(String(end));
      await this.writeChunks(`${address}:unaligned`, [[end, chunk]]);
    }
    return aligned.length ? super.save(address, aligned) : true;
  }

  async offsets(address) {
    const unaligned = [...(this.unaligned?.get(address) ?? [])].map(BigInt);
    return [...unaligned, ...await super.offsets(address)];
  }

  async addresses() {
    return (await super.addresses()).map(({ address, chunkCount }) => ({ address, chunkCount: chunkCount + (this.unaligned?.get(address)?.size ?? 0) }));
  }

  async loadOne(address, end) {
    return HeldStorage.bucketNumber(BigInt(end)) === null ? this.readChunk(`${address}:unaligned`, end) : super.loadOne(address, end);
  }
}

class ChunkStoreSetTest extends TestCase {
  static ADDRESS = 'A'.repeat(43);
  static CHUNK = ConsensusConstants.DATA_CHUNK_SIZE;

  /** `count` aligned chunks from bucket `first`, each filled with its bucket number. */
  static chunks(first, count) {
    return Array.from({ length: count }, (_, index) => [HeldStorage.bucketEnd(first + index), new Uint8Array(8).fill((first + index) % 256)]);
  }

  async run() {
    const { ADDRESS, CHUNK } = ChunkStoreSetTest;
    const browser = new StoragePlace({ name: 'browser', kind: 'browser', store: new UnalignedMemoryStore(), targetBytes: 3 * CHUNK });
    const bucket = new StoragePlace({ name: 'bucket', kind: 's3', store: new MemoryChunkStore(), targetBytes: 4 * CHUNK, readBudget: 'free' });
    const set = new ChunkStoreSet({ places: [browser, bucket] });
    await set.countHeld();
    this.report('room is every place\'s target together', set.roomBytes === 7 * CHUNK);

    const unalignedEnd = ConsensusConstants.STRICT_DATA_SPLIT_THRESHOLD - 5n;
    const saved = await set.save(ADDRESS, [...ChunkStoreSetTest.chunks(10, 5), [unalignedEnd, new Uint8Array(8).fill(7)]]);
    this.report('a save fills the first place to its target, then the next', saved && browser.heldBytes === 3 * CHUNK && bucket.heldBytes === 3 * CHUNK, `${browser.heldBytes / CHUNK} + ${bucket.heldBytes / CHUNK}`);
    this.report('a chunk below the threshold goes to a place that keeps it', (await browser.store.savedIndex(ADDRESS)).unalignedEnds.has(String(unalignedEnd)));
    this.report('nothing past the targets is saved, and the save says so', !(await set.save(ADDRESS, ChunkStoreSetTest.chunks(20, 3))) && set.roomBytes === 0 && set.heldBytes === 7 * CHUNK, `${set.heldBytes / CHUNK} held`);

    const index = await set.savedIndex(ADDRESS);
    this.report('the index covers every place', index.buckets.size === 6 && index.unalignedEnds.size === 1, `${index.buckets.size} + ${index.unalignedEnds.size}`);
    const read = await set.loadOne(ADDRESS, HeldStorage.bucketEnd(14));
    this.report('a read finds a chunk in the place holding it', read?.[0] === 14);
    const some = await set.loadSome(ADDRESS, [HeldStorage.bucketEnd(14), HeldStorage.bucketEnd(10), HeldStorage.bucketEnd(99)]);
    this.report('loadSome gathers from every place, ascending, skipping what none holds', some.map(([end]) => HeldStorage.bucketNumber(end)).join() === '10,14');
    this.report('offsets and addresses count over every place', (await set.offsets(ADDRESS)).length === 7 && (await set.addresses())[0].chunkCount === 7);
    const restored = new HeldStorage({ loadChunk: (end) => set.loadOne(ADDRESS, end) });
    restored.addSavedIndex(index);
    this.report('a HeldStorage restored from the set holds every chunk', restored.chunkCount === 7);

    // The bucket holds 4 of 7; reading R in all reads 4R/7 from it, so R may be 7/4 of its rate.
    const bucketRate = bucket.readBytesPerSecond;
    this.report('the read rate keeps within the bucket\'s budget, scaled by its share', Math.abs(set.readBytesPerSecond - bucketRate * 7 / 4) < 1e-9, `${set.readBytesPerSecond} vs ${bucketRate}`);
    browser.readBudget = '0.0000001';
    this.report('and within the tighter place, whichever it is', Math.abs(set.readBytesPerSecond - 2 ** 20 * 0.0000001 * 7 / 3) < 1e-9);

    const spare = new StoragePlace({ name: 'spare', kind: 's3', store: new MemoryChunkStore() });
    const progress = [];
    const copy = await set.copyChunks({ from: browser, to: spare, address: ADDRESS, batchSize: 2, onProgress: (copied, total) => progress.push(`${copied}/${total}`) });
    this.report('copying a place\'s chunks into another takes the aligned ones it can keep, in batches', copy.copied === 2 && progress.join() === '2/2' && (await spare.store.offsets(ADDRESS)).length === 2, `${JSON.stringify(copy)} ${progress}`);
    this.report('and copying again copies nothing already there', (await set.copyChunks({ from: browser, to: spare, address: ADDRESS })).copied === 0);
    this.report('deleting an address deletes it everywhere', (await set.deleteAddress(ADDRESS)) && set.heldBytes === 0 && (await set.addresses()).length === 0);

    const parsed = StoragePlace.parse('s3://bucket/folder?target=2TiB&read=free');
    this.report('a place parses with its target and read budget', parsed.location === 's3://bucket/folder' && parsed.targetBytes === 2 * 2 ** 40 && parsed.readBudget === 'free');
    const plain = StoragePlace.parse('/data/weave');
    this.report('without options there is no limit, and the budget is left to the kind', plain.location === '/data/weave' && plain.targetBytes === Infinity && plain.readBudget === null);
    this.report('decimal units are decimal', StoragePlace.parseBytes('500 GB') === 500e9);
    let refused = '';
    try {
      StoragePlace.parse('/x?size=1');
    } catch (error) {
      refused = error.message;
    }
    this.report('an unknown option is refused, naming what it takes', /takes \?target=, &read=, &endpoint=, &region=, &writer=/.test(refused), refused);
    this.report('SavedChunkIndex entries are what the set merges', SavedChunkIndex.emptyEntry().buckets.size === 0);
    // A provider's cap refusing a save is kept, for a fill that must stop rather than hold chunks it cannot keep.
    const capped = new MemoryChunkStore();
    capped.save = async () => { throw Object.assign(new Error('S3 PUT x: 403 Cannot upload files, storage cap exceeded.'), { capExceeded: true }); };
    const cappedSet = new ChunkStoreSet({ places: [new StoragePlace({ name: 'full bucket', kind: 's3', store: capped, targetBytes: 10 * CHUNK })], log: () => {} });
    await cappedSet.countHeld();
    const cappedSave = await cappedSet.save(ADDRESS, ChunkStoreSetTest.chunks(50, 2));
    this.report('a save refused by the provider\'s cap fails and keeps the reason', cappedSave === false && /storage cap/.test(cappedSet.capError?.message ?? ''));
    this.finish();
  }
}

await new ChunkStoreSetTest().run();
