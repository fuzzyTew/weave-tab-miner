// src/storage/bucketed-chunk-store.js — what every store of packed chunks on the bucket grid
// shares: an index of which chunks are saved, kept as BucketSet pages, written after the
// chunks themselves so it never names a chunk that is not there.
import { BucketSet } from '../mining/bucket-set.js';
import { HeldStorage } from '../mining/held-storage.js';

export class BucketedChunkStore {
  /**
   * The interface of the browser's PackedChunkStore (save, loadOne, savedIndex, offsets),
   * for stores that keep chunks by bucket: FileChunkStore (sparse partition files, in
   * apps/node) and S3ChunkStore (an object per chunk). A subclass supplies:
   *   readIndexPages(address) → [[pageNumber, bytes]]
   *   writeIndexPages(address, [[pageNumber, bytes]])
   *   writeChunks(address, [[endOffset (BigInt), packedChunk]])
   *   readChunk(address, endOffset) → packedChunk or null
   * Only chunks above the strict data split threshold (on the bucket grid) are kept; below
   * it chunks have their own sizes and ends, which a bucket does not place.
   */
  constructor({ log = () => {} } = {}) {
    this.log = log;
    this.indexes = new Map(); // address -> BucketSet, once read
  }

  /** The address's saved-chunk index: { buckets: BucketSet, unalignedEnds: (none here) }. */
  async savedIndex(address) {
    if (!this.indexes.has(address)) this.indexes.set(address, BucketSet.fromPages(await this.readIndexPages(address)));
    return { buckets: this.indexes.get(address), unalignedEnds: new Set() };
  }

  /** Saves packed chunks ([[endOffset, packedChunk]]); resolves whether all were saved. */
  async save(address, entries) {
    const { buckets } = await this.savedIndex(address);
    const aligned = entries.map(([end, chunk]) => [BigInt(end), chunk]).filter(([end]) => HeldStorage.bucketNumber(end) !== null);
    if (aligned.length < entries.length) this.log(`${this.constructor.name}: skipped ${entries.length - aligned.length} chunk(s) below the strict data split threshold, which it does not keep`);
    await this.writeChunks(address, aligned);
    const touched = new Set();
    for (const [end] of aligned) {
      const bucketNumber = HeldStorage.bucketNumber(end);
      buckets.add(bucketNumber);
      touched.add(BucketSet.locate(bucketNumber).page);
    }
    await this.writeIndexPages(address, [...touched].map((page) => [page, buckets.pages.get(page)]));
    return aligned.length === entries.length;
  }

  /** The packed chunk ending at `end`, or null when it is not saved. */
  async loadOne(address, end) {
    const { buckets } = await this.savedIndex(address);
    const bucketNumber = HeldStorage.bucketNumber(BigInt(end));
    if (bucketNumber === null || !buckets.has(bucketNumber)) return null;
    return this.readChunk(address, BigInt(end));
  }

  /** The end offsets saved for an address: [BigInt], ascending. */
  async offsets(address) {
    const { buckets } = await this.savedIndex(address);
    return [...buckets.ascending()].map((bucketNumber) => HeldStorage.bucketEnd(bucketNumber));
  }
}
