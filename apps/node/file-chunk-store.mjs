// apps/node/file-chunk-store.mjs — packed chunks in files, for the node program: one sparse
// file per partition with each chunk at its own place, so a drive holds them in weave order
// (what RecallScheduler's position model assumes), plus a saved-chunk index beside them.
// Node only (it uses the file system), so it lives with the node program, not the library.
import { mkdir, open, readFile, rename, writeFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { ConsensusConstants } from '../../src/core/constants.js';
import { BucketSet } from '../../src/mining/bucket-set.js';
import { HeldStorage } from '../../src/mining/held-storage.js';

export class FileChunkStore {
  /**
   * The same interface as the browser's PackedChunkStore (save, loadOne, savedIndex,
   * offsets), in `directory`:
   *
   *   <address>/partition-<n>.chunks   a sparse file of one partition's chunks: the chunk
   *                                    in bucket slot k (counted from the partition's
   *                                    start) at byte k × 256 KiB; unwritten slots take no
   *                                    disk space
   *   <address>/index/page-<n>.bits    BucketSet pages saying which chunks are saved
   *
   * Chunks are written before the index, so the index never names a chunk that is not
   * there. The partition files need a file system with sparse files (ext4, btrfs, XFS,
   * NTFS, APFS): FAT32 caps files at 4 GiB and exFAT allocates the whole length, so a drive
   * formatted for cameras and phones needs reformatting first. Only chunks above the strict data split threshold (on the bucket grid) are
   * kept; below it chunks have their own sizes and ends, which these files do not place.
   */
  static CHUNK_BYTES = ConsensusConstants.DATA_CHUNK_SIZE;

  constructor({ directory, log = () => {} }) {
    this.directory = directory;
    this.log = log;
    this.indexes = new Map(); // address -> BucketSet, once read
  }

  addressDirectory(address) {
    return path.join(this.directory, address);
  }

  /** Which partition file and byte a chunk ending at `end` goes to. */
  static place(end) {
    const partitionNumber = Number((end - 1n) / ConsensusConstants.PARTITION_SIZE);
    const partitionStart = BigInt(partitionNumber) * ConsensusConstants.PARTITION_SIZE;
    const slot = (end - 1n - partitionStart) / BigInt(FileChunkStore.CHUNK_BYTES);
    return { partitionNumber, byte: Number(slot) * FileChunkStore.CHUNK_BYTES };
  }

  /** The address's saved-chunk index: { buckets: BucketSet, unalignedEnds: (none here) }. */
  async savedIndex(address) {
    if (!this.indexes.has(address)) this.indexes.set(address, await this.readIndex(address));
    return { buckets: this.indexes.get(address), unalignedEnds: new Set() };
  }

  async readIndex(address) {
    const indexDirectory = path.join(this.addressDirectory(address), 'index');
    const names = await readdir(indexDirectory).catch(() => []);
    const pages = [];
    for (const name of names) {
      const match = /^page-(\d+)\.bits$/.exec(name);
      if (match) pages.push([Number(match[1]), new Uint8Array(await readFile(path.join(indexDirectory, name)))]);
    }
    return BucketSet.fromPages(pages);
  }

  /**
   * Saves packed chunks ([[endOffset, packedChunk]]); resolves whether all were saved.
   * Chunks below the threshold are skipped, with a log line.
   */
  async save(address, entries) {
    const { buckets } = await this.savedIndex(address);
    const aligned = entries.filter(([end]) => HeldStorage.bucketNumber(BigInt(end)) !== null);
    if (aligned.length < entries.length) this.log(`file store: skipped ${entries.length - aligned.length} chunk(s) below the strict data split threshold, which it does not keep`);
    await mkdir(path.join(this.addressDirectory(address), 'index'), { recursive: true });

    // Chunks first, each partition's file opened once.
    const byPartition = new Map();
    for (const [end, chunk] of aligned) {
      const { partitionNumber, byte } = FileChunkStore.place(BigInt(end));
      if (!byPartition.has(partitionNumber)) byPartition.set(partitionNumber, []);
      byPartition.get(partitionNumber).push({ byte, chunk });
    }
    for (const [partitionNumber, writes] of byPartition) {
      const filePath = path.join(this.addressDirectory(address), `partition-${partitionNumber}.chunks`);
      // Made if missing ('a' writes nothing), then opened to write at chosen places.
      await writeFile(filePath, '', { flag: 'a' });
      const file = await open(filePath, 'r+');
      try {
        for (const { byte, chunk } of writes) await file.write(chunk, 0, chunk.length, byte);
        await file.sync();
      } finally {
        await file.close();
      }
    }

    // Then the index pages they touched, each written whole and renamed into place.
    const touched = new Set();
    for (const [end] of aligned) {
      const bucketNumber = HeldStorage.bucketNumber(BigInt(end));
      buckets.add(bucketNumber);
      touched.add(BucketSet.locate(bucketNumber).page);
    }
    for (const page of touched) {
      const target = path.join(this.addressDirectory(address), 'index', `page-${page}.bits`);
      await writeFile(`${target}.partial`, buckets.pages.get(page));
      await rename(`${target}.partial`, target);
    }
    return aligned.length === entries.length;
  }

  /** The packed chunk ending at `end`, or null when it is not saved. */
  async loadOne(address, end) {
    const { buckets } = await this.savedIndex(address);
    const bucketNumber = HeldStorage.bucketNumber(BigInt(end));
    if (bucketNumber === null || !buckets.has(bucketNumber)) return null;
    const { partitionNumber, byte } = FileChunkStore.place(BigInt(end));
    const file = await open(path.join(this.addressDirectory(address), `partition-${partitionNumber}.chunks`), 'r');
    try {
      const chunk = new Uint8Array(FileChunkStore.CHUNK_BYTES);
      const { bytesRead } = await file.read(chunk, 0, chunk.length, byte);
      return bytesRead === chunk.length ? chunk : null;
    } finally {
      await file.close();
    }
  }

  /** The end offsets saved for an address: [BigInt], ascending. */
  async offsets(address) {
    const { buckets } = await this.savedIndex(address);
    return [...buckets.ascending()].map((bucketNumber) => HeldStorage.bucketEnd(bucketNumber));
  }
}
