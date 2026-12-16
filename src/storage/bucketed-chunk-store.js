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
   *   listAddresses() → [address] with anything saved
   *   deleteEverything(address)
   * Only chunks above the strict data split threshold (on the bucket grid) are kept; below
   * it chunks have their own sizes and ends, which a bucket does not place.
   */
  constructor({ log = () => {} } = {}) {
    this.log = log;
    this.indexes = new Map(); // address -> BucketSet, once read
  }

  /** Chunks below the strict data split threshold are not kept (ChunkStoreSet sends them elsewhere). */
  get keepsUnalignedChunks() {
    return false;
  }

  /** The address's saved-chunk index: { buckets: BucketSet, unalignedEnds: (none here) }. */
  async savedIndex(address) {
    if (!this.indexes.has(address)) this.indexes.set(address, BucketSet.fromPages(await this.readIndexPages(address)));
    return { buckets: this.indexes.get(address), unalignedEnds: new Set() };
  }

  /** Saves packed chunks ([[endOffset, packedChunk]]); resolves whether all were saved. */
  async save(address, entries) {
    const aligned = entries.map(([end, chunk]) => [BigInt(end), chunk]).filter(([end]) => HeldStorage.bucketNumber(end) !== null);
    if (aligned.length < entries.length) this.log(`${this.constructor.name}: skipped ${entries.length - aligned.length} chunk(s) below the strict data split threshold, which it does not keep`);
    // writeChunks may answer buckets not readable yet (a pack still being uploaded in parts):
    // their index bits wait for markSaved, so a reader never sees a chunk it cannot read.
    const notYetReadable = new Set(await this.writeChunks(address, aligned) ?? []);
    await this.markSaved(address, aligned.map(([end]) => HeldStorage.bucketNumber(end)).filter((bucketNumber) => !notYetReadable.has(bucketNumber)));
    return aligned.length === entries.length;
  }

  /** Sets the index bits of `bucketNumbers` (saved and readable) and writes the pages they touch. */
  async markSaved(address, bucketNumbers) {
    if (!bucketNumbers.length) return;
    const { buckets } = await this.savedIndex(address);
    const touched = new Set();
    for (const bucketNumber of bucketNumbers) {
      buckets.add(bucketNumber);
      touched.add(BucketSet.locate(bucketNumber).page);
    }
    await this.writeIndexPages(address, [...touched].map((page) => [page, buckets.pages.get(page)]));
  }

  /** Finishes writes still under way (none here; S3ChunkStore's multipart packs); resolves when all are readable. */
  async flush() {
  }

  /** The packed chunk ending at `end`, or null when it is not saved. */
  async loadOne(address, end) {
    const { buckets } = await this.savedIndex(address);
    const bucketNumber = HeldStorage.bucketNumber(BigInt(end));
    if (bucketNumber === null || !buckets.has(bucketNumber)) return null;
    return this.readChunk(address, BigInt(end));
  }

  /** Some of an address's chunks: [[endOffset, packedChunk]] for those saved, read `concurrency` at a time. */
  async loadSome(address, offsets) {
    const found = [];
    const queue = [...offsets];
    const worker = async () => {
      for (let offset = queue.shift(); offset !== undefined; offset = queue.shift()) {
        const chunk = await this.loadOne(address, offset);
        if (chunk) found.push([BigInt(offset), chunk]);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(this.concurrency ?? 8, queue.length)) }, worker));
    return found.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  }

  /** Every address with saved chunks, and how many: [{ address, chunkCount }], by address. */
  async addresses() {
    const counted = [];
    for (const address of await this.listAddresses()) {
      const { buckets } = await this.savedIndex(address);
      if (buckets.size > 0) counted.push({ address, chunkCount: buckets.size });
    }
    return counted.sort((left, right) => (left.address < right.address ? -1 : 1));
  }

  /** Removes every chunk saved for an address, and its index. Resolves true. */
  async deleteAddress(address) {
    await this.deleteEverything(address);
    this.indexes.delete(address);
    return true;
  }

  /** The end offsets saved for an address: [BigInt], ascending. */
  async offsets(address) {
    const { buckets } = await this.savedIndex(address);
    return [...buckets.ascending()].map((bucketNumber) => HeldStorage.bucketEnd(bucketNumber));
  }
}
