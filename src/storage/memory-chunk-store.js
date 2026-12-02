// src/storage/memory-chunk-store.js — packed chunks kept in memory, on the bucket grid: for tests,
// and for a run that need not outlast itself.
import { BucketedChunkStore } from './bucketed-chunk-store.js';

export class MemoryChunkStore extends BucketedChunkStore {
  /** A BucketedChunkStore whose chunks and index pages live in Maps (address → key → bytes). */
  constructor({ log = () => {} } = {}) {
    super({ log });
    this.chunks = new Map(); // address -> Map(end text -> packed chunk)
    this.pages = new Map(); // address -> Map(page number -> bytes)
  }

  static entry(map, address) {
    if (!map.has(address)) map.set(address, new Map());
    return map.get(address);
  }

  async readIndexPages(address) {
    return [...(this.pages.get(address) ?? [])];
  }

  async writeIndexPages(address, pages) {
    const known = MemoryChunkStore.entry(this.pages, address);
    for (const [page, bytes] of pages) known.set(page, bytes.slice());
  }

  async writeChunks(address, chunks) {
    const known = MemoryChunkStore.entry(this.chunks, address);
    for (const [end, chunk] of chunks) known.set(String(end), chunk);
  }

  async readChunk(address, end) {
    return this.chunks.get(address)?.get(String(end)) ?? null;
  }

  async listAddresses() {
    return [...this.chunks.keys()];
  }

  async deleteEverything(address) {
    this.chunks.delete(address);
    this.pages.delete(address);
  }
}
