// apps/node/file-chunk-store.mjs — packed chunks in files, for the node program: one sparse
// file per partition with each chunk at its own place, so a drive holds them in weave order
// (what RecallScheduler's position model assumes), plus a saved-chunk index beside them.
// Node only (it uses the file system), so it lives with the node program, not the library.
import { mkdir, open, readFile, rename, writeFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { ConsensusConstants } from '../../src/core/constants.js';
import { BucketedChunkStore } from '../../src/storage/bucketed-chunk-store.js';

export class FileChunkStore extends BucketedChunkStore {
  /**
   * A BucketedChunkStore (the browser's PackedChunkStore interface) in `directory`:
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
   * formatted for cameras and phones needs reformatting first.
   */
  static CHUNK_BYTES = ConsensusConstants.DATA_CHUNK_SIZE;

  constructor({ directory, log = () => {} }) {
    super({ log });
    this.directory = directory;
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

  async readIndexPages(address) {
    const indexDirectory = path.join(this.addressDirectory(address), 'index');
    const pages = [];
    for (const name of await readdir(indexDirectory).catch(() => [])) {
      const match = /^page-(\d+)\.bits$/.exec(name);
      if (match) pages.push([Number(match[1]), new Uint8Array(await readFile(path.join(indexDirectory, name)))]);
    }
    return pages;
  }

  /** Each page written whole and renamed into place, so a crash leaves the old page or the new. */
  async writeIndexPages(address, pages) {
    await mkdir(path.join(this.addressDirectory(address), 'index'), { recursive: true });
    for (const [page, bytes] of pages) {
      const target = path.join(this.addressDirectory(address), 'index', `page-${page}.bits`);
      await writeFile(`${target}.partial`, bytes);
      await rename(`${target}.partial`, target);
    }
  }

  /** Chunks at their places in their partitions' files, each file opened once. */
  async writeChunks(address, chunks) {
    await mkdir(this.addressDirectory(address), { recursive: true });
    const byPartition = new Map();
    for (const [end, chunk] of chunks) {
      const { partitionNumber, byte } = FileChunkStore.place(end);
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
  }

  async readChunk(address, end) {
    const { partitionNumber, byte } = FileChunkStore.place(end);
    const file = await open(path.join(this.addressDirectory(address), `partition-${partitionNumber}.chunks`), 'r');
    try {
      const chunk = new Uint8Array(FileChunkStore.CHUNK_BYTES);
      const { bytesRead } = await file.read(chunk, 0, chunk.length, byte);
      return bytesRead === chunk.length ? chunk : null;
    } finally {
      await file.close();
    }
  }

  async listAddresses() {
    const entries = await readdir(this.directory, { withFileTypes: true }).catch(() => []);
    return entries.filter((entry) => entry.isDirectory() && /^[A-Za-z0-9_-]{43}$/.test(entry.name)).map((entry) => entry.name);
  }

  /** The index first here: one folder holds both, and a removed index names nothing. */
  async deleteEverything(address) {
    await rm(path.join(this.addressDirectory(address), 'index'), { recursive: true, force: true });
    await rm(this.addressDirectory(address), { recursive: true, force: true });
  }
}
